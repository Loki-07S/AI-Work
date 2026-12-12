import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openSqlite, ensureProject, createTask, createCheckpoint } from "@aiwork/db";
import { saveCredentials, clearCredentials, loadCredentials } from "@aiwork/sync";
import {
  handleInitSharing,
  taskContinueCmd,
  taskPrivateCmd,
  taskReleaseCmd,
  syncPauseResumeCmd,
} from "../dist/team-cli.js";
import { restoreCmd, statusCmd, tasksCmd } from "../dist/commands.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function makeTempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiwork-cli-b-"));
  execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@acme.com"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Tester"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["remote", "add", "origin", "https://github.com/acme/demo.git"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "README.md"), "hello\n");
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  return dir;
}

test("init consent flows: interactive no/yes, --no-prompt, --share, and --yes never consents", async () => {
  const dir = makeTempGitRepo();
  const credDir = fs.mkdtempSync(path.join(os.tmpdir(), "aiwork-cred-"));
  process.env.AIWORK_CREDENTIALS_PATH = path.join(credDir, "credentials.json");
  process.env.AIWORK_CONFIG_PATH = path.join(credDir, "config.json");

  saveCredentials({
    apiBaseUrl: "http://localhost:3000",
    accessToken: "tok_test",
    orgId: "org_1",
    orgName: "Acme",
    deviceName: "laptop",
  });

  const mockFetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    return {
      ok: true,
      status: 200,
      json: async () => ({
        created: Boolean(body.createIfMissing),
        project: body.createIfMissing
          ? { id: "cloud_p1", name: "demo", sync_level: "metadata_only" }
          : null,
      }),
    };
  };

  try {
    // 1. --yes MUST NOT approve sharing
    const rYes = await handleInitSharing(dir, [dir], { yes: true, fetchFn: mockFetch });
    assert.equal(rYes.shared, false);
    assert.equal(rYes.syncLevel, "local_only");

    // 2. --no-prompt stays local
    const rNoPrompt = await handleInitSharing(dir, [dir], { noPrompt: true, fetchFn: mockFetch });
    assert.equal(rNoPrompt.shared, false);

    // 3. interactive 'n' stays local
    const rNo = await handleInitSharing(dir, [dir], { promptFn: async () => "n", fetchFn: mockFetch });
    assert.equal(rNo.shared, false);

    // 4. interactive 'y' shares
    const rConfirm = await handleInitSharing(dir, [dir], { promptFn: async () => "y", fetchFn: mockFetch });
    assert.equal(rConfirm.shared, true);
    assert.equal(rConfirm.syncLevel, "metadata_only");
    assert.equal(rConfirm.remoteProjectId, "cloud_p1");

    // 5. --share consents directly
    const rShare = await handleInitSharing(dir, [dir], { share: true, fetchFn: mockFetch });
    assert.equal(rShare.shared, true);
  } finally {
    clearCredentials();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(credDir, { recursive: true, force: true });
  }
});

test("CLI status, tasks filters, continue/release, private/pause, and restore missing commit", async () => {
  const dir = makeTempGitRepo();
  const credDir = fs.mkdtempSync(path.join(os.tmpdir(), "aiwork-cred2-"));
  process.env.AIWORK_CREDENTIALS_PATH = path.join(credDir, "credentials.json");
  process.env.AIWORK_CONFIG_PATH = path.join(credDir, "config.json");

  saveCredentials({
    apiBaseUrl: "http://localhost:3000",
    accessToken: "tok_test",
    orgId: "org_1",
    orgName: "Acme",
    userId: "u_a",
    deviceName: "dev-win",
  });

  try {
    const client = openSqlite(dir);
    const proj = ensureProject(client, dir, "demo", "github.com/acme/demo");
    const tLocal = createTask(client, proj.id, "Local Task", "manual");
    client.sqlite
      .prepare(
        `INSERT INTO tasks (id, project_id, title, status, source, is_remote, author_user_id, author_name, created_at, updated_at)
         VALUES ('t_remote_1', ?, 'Remote Task', 'open', 'auto', 1, 'u_b', 'Bob', 100, 200)`
      )
      .run(proj.id);
    const cpId = createCheckpoint(client, {
      projectId: proj.id,
      taskId: tLocal,
      gitCommit: "0000000000000000000000000000000000000000",
      gitBranch: "main",
      dirty: false,
      label: "missing-commit",
    });
    client.sqlite.close();

    // statusCmd & tasksCmd run without error
    statusCmd(dir);
    tasksCmd(dir, { member: "Bob" });

    // continue & release
    await taskContinueCmd(dir, "t_remote_1");
    const c2 = openSqlite(dir);
    const pinned = c2.sqlite.prepare(`SELECT value FROM project_meta WHERE key = 'pinned_remote_task_id'`).get();
    assert.equal(pinned.value, "t_remote_1");
    c2.sqlite.close();

    taskReleaseCmd(dir);
    const c3 = openSqlite(dir);
    const unpinned = c3.sqlite.prepare(`SELECT value FROM project_meta WHERE key = 'pinned_remote_task_id'`).get();
    assert.equal(unpinned, undefined);
    c3.sqlite.close();

    // private & sync pause
    await taskPrivateCmd(dir, tLocal, { purgeCloud: false });
    syncPauseResumeCmd(dir, true);
    const c4 = openSqlite(dir);
    const tRow = c4.sqlite.prepare(`SELECT is_private FROM tasks WHERE id = ?`).get(tLocal);
    const sRow = c4.sqlite.prepare(`SELECT paused FROM sync_state WHERE project_id = ?`).get(proj.id);
    assert.equal(tRow.is_private, 1);
    assert.equal(sRow.paused, 1);
    c4.sqlite.close();

    // restore missing commit fails closed with exact message
    process.exitCode = 0;
    let errText = "";
    const origErr = console.error;
    console.error = (...args) => {
      errText += args.join(" ");
    };
    try {
      restoreCmd(dir, cpId.slice(0, 10));
    } finally {
      console.error = origErr;
    }
    assert.match(errText, /Commit not found locally\. Run: git fetch/);
    assert.equal(process.exitCode, 1);
    process.exitCode = 0;
    assert.ok(loadCredentials());
  } finally {
    clearCredentials();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(credDir, { recursive: true, force: true });
  }
});
