import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createCheckpoint, createTask, ensureProject, openSqlite } from "@aiwork/db";
import { snapshotWorkingTree } from "@aiwork/git";
import { stageCmd } from "../dist/stage-cmds.js";

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  }).trim();
}

function sha256File(p) {
  return createHash("sha256").update(fs.readFileSync(p)).digest("hex");
}

function initRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiwork-p3-"));
  git(dir, ["init"]);
  git(dir, ["config", "user.email", "dev@example.com"]);
  git(dir, ["config", "user.name", "Dev"]);
  const lines = Array.from({ length: 16 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
  fs.writeFileSync(path.join(dir, "app.txt"), lines);
  git(dir, ["add", "."]);
  git(dir, ["commit", "-m", "initial"]);
  return dir;
}

function addTurn(client, projectId, repo, taskId, runId, editFn) {
  const startTs = Date.now();
  client.sqlite
    .prepare(
      `INSERT INTO events (id, project_id, task_id, agent_run_id, type, ts, agent, summary, payload_json, updated_at)
       VALUES (?, ?, ?, ?, 'USER_PROMPT', ?, 'cursor', 'prompt', '{}', ?)`
    )
    .run(`p_${taskId}_${startTs}`, projectId, taskId, runId, startTs, startTs);
  const s0 = snapshotWorkingTree(repo, { projectId, taskId, runId, trigger: "turn_start" });
  createCheckpoint(client, {
    projectId,
    taskId,
    agentRunId: runId,
    gitCommit: s0.commit,
    kind: "turn_start",
    snapshotRef: s0.ref,
    treeHash: s0.tree,
    dirty: false,
  });
  editFn();
  const s1 = snapshotWorkingTree(repo, { projectId, taskId, runId, trigger: "turn_end" });
  createCheckpoint(client, {
    projectId,
    taskId,
    agentRunId: runId,
    gitCommit: s1.commit,
    kind: "turn_end",
    snapshotRef: s1.ref,
    treeHash: s1.tree,
    dirty: true,
  });
  const endTs = Date.now() + 1;
  client.sqlite
    .prepare(
      `INSERT INTO events (id, project_id, task_id, agent_run_id, type, ts, agent, summary, payload_json, updated_at)
       VALUES (?, ?, ?, ?, 'TASK_COMPLETED', ?, 'cursor', 'done', '{"status":"completed"}', ?)`
    )
    .run(`c_${taskId}_${endTs}`, projectId, taskId, runId, endTs, endTs);
}

test("Phase 3: --check passes (--dry-run vs staging), --check fails, timeout, large output, missing dep & missing .git", async () => {
  const repo = initRepo();
  try {
    const client = openSqlite(repo);
    let tA;
    let tB;
    try {
      const proj = ensureProject(client, repo);
      tA = createTask(client, proj.id, "Task A Check", "manual");
      tB = createTask(client, proj.id, "Task B Check", "manual");

      addTurn(client, proj.id, repo, tA, "rA", () => {
        const l = fs.readFileSync(path.join(repo, "app.txt"), "utf8").split("\n");
        l[1] = "line 2 by A";
        fs.writeFileSync(path.join(repo, "app.txt"), l.join("\n"));
      });
      await new Promise((r) => setTimeout(r, 10));
      addTurn(client, proj.id, repo, tB, "rB", () => {
        const l = fs.readFileSync(path.join(repo, "app.txt"), "utf8").split("\n");
        l[13] = "line 14 by B";
        fs.writeFileSync(path.join(repo, "app.txt"), l.join("\n"));
      });
    } finally {
      client.sqlite.close();
    }

    const indexPath = path.join(repo, ".git", "index");
    const origIdxSha = sha256File(indexPath);
    const nodeBin = `"${process.execPath.replace(/\\/g, "/")}"`;

    // 1. --check --dry-run passes without staging; isolated dir has Task A's line and NOT Task B's line
    const verifyCmd = `${nodeBin} -e "const fs=require('fs');const s=fs.readFileSync('app.txt','utf8');if(!s.includes('line 2 by A')||s.includes('line 14 by B'))process.exit(2);console.log('ISOLATED_OK')"`;
    await stageCmd(repo, tA, { dryRun: true, check: verifyCmd });
    assert.equal(sha256File(indexPath), origIdxSha);

    // 2. --check failing never stages even with --yes
    process.exitCode = 0;
    await stageCmd(repo, tA, { yes: true, check: `${nodeBin} -e "console.error('CHECK_BOOM');process.exit(3)"` });
    assert.equal(process.exitCode, 1);
    process.exitCode = 0;
    assert.equal(sha256File(indexPath), origIdxSha);

    // 3. --check timeout kills process and cleans up without staging
    await stageCmd(repo, tA, {
      yes: true,
      checkTimeout: 250,
      check: `${nodeBin} -e "setTimeout(()=>{}, 10000)"`,
    });
    assert.equal(process.exitCode, 1);
    process.exitCode = 0;
    assert.equal(sha256File(indexPath), origIdxSha);

    // 4. --check large output (> 512 KB) bounded cleanly + missing dependency diagnostic
    await stageCmd(repo, tA, {
      yes: true,
      check: `${nodeBin} -e "for(let i=0;i<6000;i++)console.log('line-'+i+'-padding-1234567890123456789012345678901234567890');require('nonexistent_pkg_xyz')"`,
    });
    assert.equal(process.exitCode, 1);
    process.exitCode = 0;
    assert.equal(sha256File(indexPath), origIdxSha);

    // 5. --check command requiring .git metadata fails cleanly without staging
    await stageCmd(repo, tA, {
      yes: true,
      check: "git rev-parse HEAD",
    });
    assert.equal(process.exitCode, 1);
    process.exitCode = 0;
    assert.equal(sha256File(indexPath), origIdxSha);

    // 6. --check passing WITH --yes proceeds to stage Task A cleanly
    await stageCmd(repo, tA, { yes: true, check: verifyCmd });
    assert.match(git(repo, ["diff", "--cached", "--", "app.txt"]), /\+line 2 by A/);
    assert.doesNotMatch(git(repo, ["diff", "--cached", "--", "app.txt"]), /line 14 by B/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("Phase 3: --interactive partial hunk selection, quit, concurrent change guard, and incompatible flags", async () => {
  const repo = initRepo();
  try {
    const client = openSqlite(repo);
    let tA;
    try {
      const proj = ensureProject(client, repo);
      tA = createTask(client, proj.id, "Task Interactive", "manual");
      addTurn(client, proj.id, repo, tA, "r1", () => {
        const l = fs.readFileSync(path.join(repo, "app.txt"), "utf8").split("\n");
        l[1] = "hunk 1 by A";
        l[13] = "hunk 2 by A";
        fs.writeFileSync(path.join(repo, "app.txt"), l.join("\n"));
      });
    } finally {
      client.sqlite.close();
    }

    const indexPath = path.join(repo, ".git", "index");
    const origIdxSha = sha256File(indexPath);

    // 1. Incompatible flags: --undo with --interactive or --check refused
    await stageCmd(repo, undefined, { undo: true, interactive: true });
    assert.equal(process.exitCode, 1);
    process.exitCode = 0;
    await stageCmd(repo, undefined, { undo: true, check: "echo hi" });
    assert.equal(process.exitCode, 1);
    process.exitCode = 0;

    // 2. Quit ('q') in interactive picker leaves index untouched
    await stageCmd(repo, tA, {
      interactive: true,
      interactivePrompt: async () => "q",
    });
    assert.equal(sha256File(indexPath), origIdxSha);

    // 3. Concurrent working-tree modification during interactive selection aborts safely
    let count = 0;
    await stageCmd(repo, tA, {
      interactive: true,
      interactivePrompt: async () => {
        count++;
        if (count === 1) {
          // Mutate working tree while user is picking
          const l = fs.readFileSync(path.join(repo, "app.txt"), "utf8").split("\n");
          l[1] = "hunk 1 mutated mid-pick";
          fs.writeFileSync(path.join(repo, "app.txt"), l.join("\n"));
          return "y";
        }
        return "n";
      },
    });
    assert.equal(process.exitCode, 1);
    process.exitCode = 0;
    assert.equal(sha256File(indexPath), origIdxSha);

    // Restore file to Task A's state before clean interactive test
    const lReset = fs.readFileSync(path.join(repo, "app.txt"), "utf8").split("\n");
    lReset[1] = "hunk 1 by A";
    fs.writeFileSync(path.join(repo, "app.txt"), lReset.join("\n"));

    // 4. Interactive pick hunk 1 ('y'), skip hunk 2 ('n') -> only hunk 1 is staged
    let idx = 0;
    await stageCmd(repo, tA, {
      interactive: true,
      interactivePrompt: async () => (idx++ === 0 ? "y" : "n"),
    });
    const cached = git(repo, ["diff", "--cached", "--", "app.txt"]);
    assert.match(cached, /\+hunk 1 by A/);
    assert.doesNotMatch(cached, /hunk 2 by A/);
    assert.match(git(repo, ["diff", "--", "app.txt"]), /\+hunk 2 by A/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
