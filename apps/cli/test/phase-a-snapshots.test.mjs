import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createCheckpoint,
  createTask,
  ensureProject,
  listCheckpoints,
  openSqlite,
  setActiveTaskId,
} from "@aiwork/db";
import { buildPushPayload } from "@aiwork/sync";

const BIN_JS = fileURLToPath(new URL("../dist/bin.js", import.meta.url));

function g(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function runCli(cwd, args, allowFail = false) {
  try {
    const out = execFileSync(process.execPath, [BIN_JS, ...args], {
      cwd,
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { code: 0, stdout: out, stderr: "" };
  } catch (err) {
    const e = err;
    if (!allowFail) throw err;
    return {
      code: e.status ?? 1,
      stdout: String(e.stdout ?? ""),
      stderr: String(e.stderr ?? ""),
    };
  }
}

function makeCliRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiwork-cli-snap-"));
  g(dir, ["init"]);
  g(dir, ["config", "user.email", "dev@example.com"]);
  g(dir, ["config", "user.name", "Dev"]);
  fs.writeFileSync(path.join(dir, "app.ts"), "export const x = 1;\n");
  fs.writeFileSync(path.join(dir, "keep.ts"), "export const k = 1;\n");
  g(dir, ["add", "."]);
  g(dir, ["commit", "-m", "init"]);

  const client = openSqlite(dir);
  const proj = ensureProject(client, dir, "snap-proj");
  const taskId = createTask(client, proj.id, "Snapshot test task");
  setActiveTaskId(client, taskId);
  client.sqlite.close();
  return { dir, projId: proj.id, taskId };
}

test("CLI snapshot, checkpoints, diff, non-TTY restore refusal, restore --yes, and --undo", () => {
  const { dir, taskId } = makeCliRepo();
  try {
    fs.writeFileSync(path.join(dir, "app.ts"), "export const x = 2;\n");
    fs.writeFileSync(path.join(dir, "added.ts"), "export const a = 1;\n");
    const statusBefore = g(dir, ["status", "--porcelain"]);

    const snapOut = runCli(dir, ["snapshot", "before"]);
    assert.match(snapOut.stdout, /Snapshot /);
    assert.equal(g(dir, ["status", "--porcelain"]), statusBefore);

    const listOut = runCli(dir, ["checkpoints"]);
    assert.match(listOut.stdout, /manual/);
    assert.match(listOut.stdout, /before/);

    const client = openSqlite(dir);
    const cp = listCheckpoints(client, taskId)[0];
    client.sqlite.close();
    assert.ok(cp);

    // Modify further before restore
    fs.writeFileSync(path.join(dir, "app.ts"), "export const x = 999;\n");
    const diffOut = runCli(dir, ["checkpoint", "diff", cp.id, "--stat"]);
    assert.match(diffOut.stdout, /app\.ts/);

    // Non-TTY without --yes must refuse
    const refused = runCli(dir, ["restore", cp.id, "--all"], true);
    assert.notEqual(refused.code, 0);
    assert.match(refused.stderr, /--yes/);

    // Dry-run succeeds without modifying files
    const dry = runCli(dir, ["restore", cp.id, "--dry-run"]);
    assert.match(dry.stdout, /Restore preview/);
    assert.equal(fs.readFileSync(path.join(dir, "app.ts"), "utf8"), "export const x = 999;\n");

    // Apply restore --yes
    const applied = runCli(dir, ["restore", cp.id, "--yes"]);
    assert.match(applied.stdout, /Restored/);
    assert.equal(fs.readFileSync(path.join(dir, "app.ts"), "utf8").replace(/\r\n/g, "\n"), "export const x = 2;\n");

    // Undo restores back to x = 999
    const undone = runCli(dir, ["restore", "--undo", "--yes"]);
    assert.match(undone.stdout, /Restored/);
    assert.equal(fs.readFileSync(path.join(dir, "app.ts"), "utf8").replace(/\r\n/g, "\n"), "export const x = 999;\n");

    // Doctor & snapshots status & prune
    const doc = runCli(dir, ["doctor"]);
    assert.match(doc.stdout, /Git version:/);
    assert.match(doc.stdout, /Refs:/);
    const prune = runCli(dir, ["snapshots", "prune", "--dry-run"]);
    assert.match(prune.stdout, /Would delete/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("missing snapshot object gives teammate message and synced payload has paths/counts without contents", () => {
  const { dir, projId, taskId } = makeCliRepo();
  try {
    const client = openSqlite(dir);
    const remoteCpId = createCheckpoint(client, {
      projectId: projId,
      taskId,
      gitCommit: "0000000000000000000000000000000000000000",
      gitBranch: "main",
      dirty: true,
      label: "teammate snap",
      kind: "manual",
      snapshotRef: "refs/aiwork/snapshots/p/t/1",
      statsJson: JSON.stringify({ added: ["src/a.ts"], modified: [], deleted: [], totalChanged: 1 }),
    });
    const legacyCpId = createCheckpoint(client, {
      projectId: projId,
      taskId,
      gitCommit: "1111111111111111111111111111111111111111",
      gitBranch: "main",
      dirty: false,
      label: "legacy commit",
      kind: "commit",
    });

    const payload = buildPushPayload(client, projId, null);
    client.sqlite.close();

    assert.equal(payload.checkpoints.length, 2);
    const syncedRemote = payload.checkpoints.find((c) => c.id === remoteCpId);
    assert.ok(syncedRemote);
    assert.equal("snapshot_ref" in syncedRemote, false);
    assert.match(String(syncedRemote.stats_json), /src\/a\.ts/);

    const r1 = runCli(dir, ["restore", remoteCpId, "--yes"], true);
    assert.notEqual(r1.code, 0);
    assert.match(r1.stderr, /Snapshot exists only on/);

    const r2 = runCli(dir, ["restore", legacyCpId, "--yes"], true);
    assert.notEqual(r2.code, 0);
    assert.match(r2.stderr, /Commit not found locally\. Run: git fetch/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
