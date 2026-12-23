import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createCheckpoint,
  createTask,
  ensureProject,
  getLatestStagingSession,
  openSqlite,
} from "@aiwork/db";
import { snapshotWorkingTree, previewStage, applyStage } from "@aiwork/git";
import { stageCmd, commitMsgCmd, computeCachedAttribution } from "../dist/stage-cmds.js";
import { snapshotTriggerCmd } from "../dist/snapshot-cmds.js";
import { statusCmd } from "../dist/commands.js";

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

function captureWorktreeAndRefs(repo) {
  const head = git(repo, ["rev-parse", "HEAD"]);
  const refs = git(repo, ["for-each-ref", "--format=%(refname) %(objectname)"]);
  const stash = git(repo, ["stash", "list"]);
  const worktree = {};
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === ".git" || e.name === ".aiwork") continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isSymbolicLink()) worktree[path.relative(repo, full).replace(/\\/g, "/")] = `SYMLINK:${fs.readlinkSync(full)}`;
      else worktree[path.relative(repo, full).replace(/\\/g, "/")] = sha256File(full);
    }
  };
  walk(repo);
  return { head, refs, stash, worktree };
}

function initRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiwork-p2-"));
  git(dir, ["init"]);
  git(dir, ["config", "user.email", "dev@example.com"]);
  git(dir, ["config", "user.name", "Dev"]);
  const lines = Array.from({ length: 16 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
  fs.writeFileSync(path.join(dir, "app.txt"), lines);
  fs.writeFileSync(path.join(dir, "unrelated.txt"), "u1\n");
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

test("Phase 2: two tasks edit same file, unrelated staged preserved, commit link, and second task staged", async () => {
  const repo = initRepo();
  try {
    const client = openSqlite(repo);
    const proj = ensureProject(client, repo);
    const tA = createTask(client, proj.id, "Task A feature", "manual");
    const tB = createTask(client, proj.id, "Task B feature", "manual");
    addTurn(
      client,
      proj.id,
      repo,
      tA,
      "rA",
      () => {
        const l = fs.readFileSync(path.join(repo, "app.txt"), "utf8").split("\n");
        l[1] = "line 2 by A";
        fs.writeFileSync(path.join(repo, "app.txt"), l.join("\n"));
        fs.writeFileSync(path.join(repo, "new-by-a.txt"), "hello from A\n");
      }
    );
    await new Promise((r) => setTimeout(r, 10));

    addTurn(
      client,
      proj.id,
      repo,
      tB,
      "rB",
      () => {
        const l = fs.readFileSync(path.join(repo, "app.txt"), "utf8").split("\n");
        l[13] = "line 14 by B";
        fs.writeFileSync(path.join(repo, "app.txt"), l.join("\n"));
      }
    );
    client.sqlite.close();

    // Pre-stage an unrelated file
    fs.writeFileSync(path.join(repo, "unrelated.txt"), "u1 staged\n");
    git(repo, ["add", "unrelated.txt"]);
    const unrelatedStagedOid = git(repo, ["ls-files", "--stage", "unrelated.txt"]).split(" ")[1];

    const before = captureWorktreeAndRefs(repo);
    await stageCmd(repo, tA, { yes: true });
    const after = captureWorktreeAndRefs(repo);

    // Hard rule: working tree, HEAD, refs, stash unchanged
    assert.deepEqual(after, before);

    // Verify staged diff contains ONLY A's lines + unrelated.txt, and B remains unstaged
    const cachedApp = git(repo, ["diff", "--cached", "--", "app.txt"]);
    assert.match(cachedApp, /\+line 2 by A/);
    assert.doesNotMatch(cachedApp, /line 14 by B/);
    assert.equal(git(repo, ["ls-files", "--stage", "unrelated.txt"]).split(" ")[1], unrelatedStagedOid);

    const unstagedApp = git(repo, ["diff", "--", "app.txt"]);
    assert.match(unstagedApp, /\+line 14 by B/);

    // Commit and trigger post-commit link
    git(repo, ["commit", "-m", "feat: task A"]);
    await snapshotTriggerCmd(repo, { trigger: "commit", label: "auto-commit" });

    const c2 = openSqlite(repo);
    try {
      const linkEv = c2.sqlite
        .prepare(`SELECT summary FROM events WHERE task_id = ? AND type = 'CHECKPOINT' AND summary LIKE 'Committed %'`)
        .get(tA);
      assert.ok(linkEv, "expected commit link CHECKPOINT event on Task A");
    } finally {
      c2.sqlite.close();
    }

    // Stage Task B against new HEAD
    await stageCmd(repo, tB, { yes: true });
    assert.match(git(repo, ["diff", "--cached", "--", "app.txt"]), /\+line 14 by B/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("Phase 2: pre-existing staged refused without --force-index, replaced with --force-index, idempotent undo & manual-add refusal", async () => {
  const repo = initRepo();
  try {
    const client = openSqlite(repo);
    const proj = ensureProject(client, repo);
    const tA = createTask(client, proj.id, "Task Force", "manual");
    addTurn(
      client,
      proj.id,
      repo,
      tA,
      "r1",
      () => {
        const l = fs.readFileSync(path.join(repo, "app.txt"), "utf8").split("\n");
        l[2] = "line 3 by A";
        fs.writeFileSync(path.join(repo, "app.txt"), l.join("\n"));
      }
    );
    client.sqlite.close();

    // Partially staged conflict on app.txt
    const l = fs.readFileSync(path.join(repo, "app.txt"), "utf8").split("\n");
    l[2] = "line 3 pre-staged";
    fs.writeFileSync(path.join(repo, "app.txt"), l.join("\n"));
    git(repo, ["add", "app.txt"]);
    l[2] = "line 3 by A";
    fs.writeFileSync(path.join(repo, "app.txt"), l.join("\n"));

    const preIndexSha = sha256File(path.join(repo, ".git", "index"));

    // Without --force-index -> refused cleanly
    process.exitCode = 0;
    await stageCmd(repo, tA, { yes: true });
    assert.equal(process.exitCode, 1);
    process.exitCode = 0;
    assert.equal(sha256File(path.join(repo, ".git", "index")), preIndexSha);

    // With --force-index -> replaces staged app.txt
    await stageCmd(repo, tA, { yes: true, forceIndex: true });
    assert.match(git(repo, ["diff", "--cached", "--", "app.txt"]), /\+line 3 by A/);

    // Undo restores exact original index
    await stageCmd(repo, undefined, { undo: true });
    assert.equal(sha256File(path.join(repo, ".git", "index")), preIndexSha);

    // Re-stage, then user manually stages unrelated.txt -> --undo must REFUSE
    await stageCmd(repo, tA, { yes: true, forceIndex: true });
    fs.writeFileSync(path.join(repo, "unrelated.txt"), "manual change\n");
    git(repo, ["add", "unrelated.txt"]);
    const postManualSha = sha256File(path.join(repo, ".git", "index"));

    await stageCmd(repo, undefined, { undo: true });
    assert.equal(process.exitCode, 1);
    process.exitCode = 0;
    assert.equal(sha256File(path.join(repo, ".git", "index")), postManualSha);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("Phase 2: failure injection, crash recovery (prepared reconciliation), idempotent undo crash, and index.lock refusal", async () => {
  const repo = initRepo();
  try {
    const client = openSqlite(repo);
    const proj = ensureProject(client, repo);
    const tA = createTask(client, proj.id, "Task Crash", "manual");
    addTurn(
      client,
      proj.id,
      repo,
      tA,
      "r1",
      () => {
        const l = fs.readFileSync(path.join(repo, "app.txt"), "utf8").split("\n");
        l[4] = "line 5 by A";
        fs.writeFileSync(path.join(repo, "app.txt"), l.join("\n"));
      }
    );
    client.sqlite.close();

    const origSha = sha256File(path.join(repo, ".git", "index"));

    // 1. Failure after blob write -> index untouched
    await stageCmd(repo, tA, {
      yes: true,
      testHooks: {
        onAfterBlobWrite: () => {
          throw new Error("injected blob-write crash");
        },
      },
    });
    assert.equal(process.exitCode, 1);
    process.exitCode = 0;
    assert.equal(sha256File(path.join(repo, ".git", "index")), origSha);

    // 2. Verification failure -> index untouched
    await stageCmd(repo, tA, {
      yes: true,
      testHooks: { injectVerificationMismatch: true },
    });
    assert.equal(process.exitCode, 1);
    process.exitCode = 0;
    assert.equal(sha256File(path.join(repo, ".git", "index")), origSha);

    // 3. Crash after swap BEFORE SQLite markCommitted -> 'prepared' state left in DB while index IS updated
    await stageCmd(repo, tA, {
      yes: true,
      testHooks: {
        onAfterSwapBeforeCommit: () => {
          throw new Error("simulated crash before sqlite commit");
        },
      },
    });
    assert.equal(process.exitCode, 1);
    process.exitCode = 0;

    const cCheck = openSqlite(repo);
    assert.equal(getLatestStagingSession(cCheck, proj.id)?.state, "prepared");
    cCheck.sqlite.close();

    // statusCmd reports pending recovery read-only without mutating DB
    const statusLogs = [];
    const origLog = console.log;
    console.log = (...a) => statusLogs.push(a.join(" "));
    try {
      statusCmd(repo);
    } finally {
      console.log = origLog;
    }
    assert.match(statusLogs.join("\n"), /Pending stage recovery:/);

    // Simulate crash during undo AFTER swap BEFORE SQLite markUndone -> next --undo is idempotent!
    await stageCmd(repo, undefined, {
      undo: true,
      testHooks: {
        onUndoAfterSwapBeforeMark: () => {
          throw new Error("simulated crash after undo swap");
        },
      },
    });
    assert.equal(process.exitCode, 1);
    process.exitCode = 0;
    assert.equal(sha256File(path.join(repo, ".git", "index")), origSha);

    // Re-running --undo reconciles idempotently without modifying index
    await stageCmd(repo, undefined, { undo: true });
    assert.equal(sha256File(path.join(repo, ".git", "index")), origSha);
    const cAfterUndo = openSqlite(repo);
    assert.equal(getLatestStagingSession(cAfterUndo, proj.id)?.state, "undone");
    cAfterUndo.sqlite.close();

    // 4. Existing index.lock -> refuses without removing lock
    const lockPath = path.join(repo, ".git", "index.lock");
    fs.writeFileSync(lockPath, "external-lock");
    await stageCmd(repo, tA, { yes: true });
    assert.equal(process.exitCode, 1);
    process.exitCode = 0;
    assert.equal(fs.existsSync(lockPath), true);
    fs.unlinkSync(lockPath);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("Phase 2: clean filters (non-deterministic refused) and linked worktree staging", async () => {
  const repo = initRepo();
  const wtDir = fs.mkdtempSync(path.join(os.tmpdir(), "aiwork-p2-wt-"));
  try {
    // Non-deterministic / failing clean filter test
    fs.writeFileSync(path.join(repo, ".gitattributes"), "filtered.txt filter=randclean\n");
    fs.writeFileSync(path.join(repo, "filtered.txt"), "base\n");
    git(repo, ["add", ".gitattributes", "filtered.txt"]);
    git(repo, ["commit", "-m", "add filter attr"]);

    let previewFilter;
    const client = openSqlite(repo);
    let proj;
    let tF;
    try {
      proj = ensureProject(client, repo);
      tF = createTask(client, proj.id, "Task Filter", "manual");
      addTurn(
        client,
        proj.id,
        repo,
        tF,
        "rF",
        () => {
          fs.writeFileSync(path.join(repo, "filtered.txt"), "changed\n");
        }
      );
      const { result } = computeCachedAttribution(client, proj.id, repo);
      previewFilter = previewStage(result, { taskId: tF });
    } finally {
      client.sqlite.close();
    }

    const nodeBin = process.execPath.replace(/\\/g, "/");
    git(repo, [
      "config",
      "filter.randclean.clean",
      `"${nodeBin}" -e "process.stdin.resume();process.stdout.write(String(Math.random()))"`,
    ]);
    git(repo, ["config", "filter.randclean.required", "true"]);

    const idxBefore = sha256File(path.join(repo, ".git", "index"));
    assert.throws(
      () =>
        applyStage(previewFilter, {
          sessionId: "sess_filter_fail",
          backupDir: path.join(repo, ".aiwork", "index-backups"),
          persistPrepared: () => {},
          markCommitted: () => {},
          markFailed: () => {},
        }),
      /Clean filter|Non-deterministic clean filter/
    );
    assert.equal(sha256File(path.join(repo, ".git", "index")), idxBefore);
    git(repo, ["config", "--unset", "filter.randclean.required"]);

    // Linked worktree staging test
    git(repo, ["worktree", "add", wtDir, "-b", "wt-branch"]);
    const cWt = openSqlite(wtDir);
    const pWt = ensureProject(cWt, wtDir);
    const tWt = createTask(cWt, pWt.id, "Task WT", "manual");
    addTurn(
      cWt,
      pWt.id,
      wtDir,
      tWt,
      "rWt",
      () => {
        const l = fs.readFileSync(path.join(wtDir, "app.txt"), "utf8").split("\n");
        l[0] = "line 1 in worktree";
        fs.writeFileSync(path.join(wtDir, "app.txt"), l.join("\n"));
      }
    );
    cWt.sqlite.close();

    await stageCmd(wtDir, tWt, { yes: true });
    assert.match(git(wtDir, ["diff", "--cached", "--", "app.txt"]), /\+line 1 in worktree/);

    // commit-msg command smoke test
    const logs = [];
    const origLog = console.log;
    console.log = (...a) => logs.push(a.join(" "));
    try {
      commitMsgCmd(wtDir, tWt);
    } finally {
      console.log = origLog;
    }
    assert.match(logs.join("\n"), new RegExp(`AIWork-Task: ${tWt}`));
  } finally {
    try {
      git(repo, ["worktree", "remove", "--force", wtDir]);
    } catch {
      /* ignore */
    }
    fs.rmSync(wtDir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
