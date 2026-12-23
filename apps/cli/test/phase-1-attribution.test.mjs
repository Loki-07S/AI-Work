import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createCheckpoint, createTask, ensureProject, openSqlite } from "@aiwork/db";
import { snapshotWorkingTree } from "@aiwork/git";
import { changesCmd, computeCachedAttribution } from "../dist/stage-cmds.js";
import { statusCmd } from "../dist/commands.js";

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  }).trim();
}

test("Phase 1 CLI: aiwork changes, status summary, SQLite attribution cache hit & invalidation", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "aiwork-cli-p1-"));
  try {
    git(repo, ["init"]);
    git(repo, ["config", "user.email", "dev@example.com"]);
    git(repo, ["config", "user.name", "Dev"]);
    fs.writeFileSync(path.join(repo, "file.txt"), "a\nb\nc\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "init"]);

    const client = openSqlite(repo);
    let taskId;
    try {
      const proj = ensureProject(client, repo);
      taskId = createTask(client, proj.id, "Feature X", "manual");
      const now = Date.now() - 10_000;

      client.sqlite
        .prepare(
          `INSERT INTO events (id, project_id, task_id, agent_run_id, type, ts, agent, summary, payload_json, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run("ev1", proj.id, taskId, "run1", "USER_PROMPT", now, "cursor", "edit file", JSON.stringify({ prompt: "edit file" }), now);
      const s0 = snapshotWorkingTree(repo, { projectId: proj.id, taskId, trigger: "turn_start" });
      createCheckpoint(client, {
        projectId: proj.id,
        taskId,
        agentRunId: "run1",
        gitCommit: s0.commit,
        kind: "turn_start",
        snapshotRef: s0.ref,
        treeHash: s0.tree,
        dirty: false,
      });

      fs.writeFileSync(path.join(repo, "file.txt"), "a\nb edited\nc\n");
      const s1 = snapshotWorkingTree(repo, { projectId: proj.id, taskId, trigger: "turn_end" });
      createCheckpoint(client, {
        projectId: proj.id,
        taskId,
        agentRunId: "run1",
        gitCommit: s1.commit,
        kind: "turn_end",
        snapshotRef: s1.ref,
        treeHash: s1.tree,
        dirty: true,
      });
      client.sqlite
        .prepare(
          `INSERT INTO events (id, project_id, task_id, agent_run_id, type, ts, agent, summary, payload_json, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run("ev2", proj.id, taskId, "run1", "TASK_COMPLETED", Date.now() + 1000, "cursor", "done", JSON.stringify({ status: "completed" }), Date.now());

      // First call computes & caches
      const first = computeCachedAttribution(client, proj.id, repo);
      assert.equal(first.result.fromCache, false);
      assert.equal(first.result.byTask[taskId].addedLines, 1);

      // Second call hits SQLite cache
      const second = computeCachedAttribution(client, proj.id, repo);
      assert.equal(second.result.fromCache, true);
      assert.equal(second.result.byTask[taskId].addedLines, 1);

      // Modifying working tree invalidates cache
      fs.writeFileSync(path.join(repo, "file.txt"), "a\nb edited\nc manual\n");
      const third = computeCachedAttribution(client, proj.id, repo);
      assert.equal(third.result.fromCache, false);
      assert.equal(third.result.outsideAgent.addedLines, 1);

      // Same-size edit with restored mtime must STILL invalidate cache (content hash in key)
      const filePath = path.join(repo, "file.txt");
      const statBefore = fs.statSync(filePath);
      const prevContent = fs.readFileSync(filePath, "utf8");
      const sameSizeContent = prevContent.replace("c manual", "c MANUA!");
      assert.equal(Buffer.byteLength(sameSizeContent, "utf8"), Buffer.byteLength(prevContent, "utf8"));
      fs.writeFileSync(filePath, sameSizeContent);
      fs.utimesSync(filePath, statBefore.atime, statBefore.mtime);
      const fourth = computeCachedAttribution(client, proj.id, repo);
      assert.equal(fourth.result.fromCache, false);
      assert.match(fourth.result.files[0].patchText, /\+c MANUA!/);

      // Large file (> 5 MB) with same size and restored mtime must also invalidate cache via streaming SHA-256
      const bigPath = path.join(repo, "big.bin");
      const bigSize = 5 * 1024 * 1024 + 1024;
      const bigBuf = Buffer.alloc(bigSize, 0x41);
      bigBuf[bigSize - 1] = 0; // mark binary cleanly
      fs.writeFileSync(bigPath, bigBuf);
      const bigFirst = computeCachedAttribution(client, proj.id, repo);
      assert.equal(bigFirst.result.fromCache, false);
      const bigCached = computeCachedAttribution(client, proj.id, repo);
      assert.equal(bigCached.result.fromCache, true);

      const bigStat = fs.statSync(bigPath);
      bigBuf[12345] = 0x42; // mutate 1 byte, same size
      fs.writeFileSync(bigPath, bigBuf);
      fs.utimesSync(bigPath, bigStat.atime, bigStat.mtime);
      const bigAfter = computeCachedAttribution(client, proj.id, repo);
      assert.equal(bigAfter.result.fromCache, false);
      assert.notEqual(bigAfter.result.cacheKey, bigCached.result.cacheKey);
    } finally {
      client.sqlite.close();
    }

    // Capture CLI outputs for changesCmd and statusCmd
    const logs = [];
    const origLog = console.log;
    console.log = (...a) => logs.push(a.join(" "));
    try {
      changesCmd(repo, { task: taskId.slice(0, 8), diff: true });
      statusCmd(repo);
    } finally {
      console.log = origLog;
    }
    const out = logs.join("\n");
    assert.match(out, /\+b edited/);
    assert.match(out, /Uncommitted changes:/);
    assert.equal(fs.existsSync(path.join(repo, ".git", "index.lock")), false);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
