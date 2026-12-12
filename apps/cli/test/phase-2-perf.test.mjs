import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeCursorHook } from "@aiwork/core";
import {
  continueTask,
  createTask,
  ensureProject,
  listEventsForTask,
  openSqlite,
} from "@aiwork/db";
import { resolveGitDir, snapshotWorkingTree } from "@aiwork/git";
import { drainSpoolOnce } from "../dist/ingestor.js";
import { initProject } from "../dist/init.js";
import { writeSpoolEvent } from "../dist/spool.js";

const HOOK_JS = fileURLToPath(new URL("../dist/hook.js", import.meta.url));

function g(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

test("spool writes atomically, preserves order, deduplicates by id, and replays when ingestor is down", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aiwork-spool-"));
  const spoolDir = path.join(tmp, "spool");
  const lockFile = path.join(tmp, "ingestor.lock");
  const projDir = path.join(tmp, "proj");
  fs.mkdirSync(projDir, { recursive: true });

  try {
    // Hold lock so hook never spawns background ingestor
    fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, heartbeatAt: Date.now() }));

    // Fire 2 hooks while ingestor is "down" (lock held by stub)
    for (const ev of [
      { hook_event_name: "beforeSubmitPrompt", prompt: "First prompt", conversation_id: "c1" },
      { hook_event_name: "afterAgentResponse", text: "Done sk-ant-api03-TESTSECRET1234567890", conversation_id: "c1" },
    ]) {
      const r = spawnSync(process.execPath, [HOOK_JS, "--agent", "cursor"], {
        cwd: projDir,
        input: JSON.stringify({ ...ev, workspace_roots: [projDir] }),
        env: { ...process.env, AIWORK_SPOOL_DIR: spoolDir, AIWORK_INGESTOR_LOCK: lockFile },
        encoding: "utf8",
        windowsHide: true,
      });
      assert.equal(r.status, 0);
    }

    const spooled = fs.readdirSync(spoolDir).filter((f) => f.endsWith(".json")).sort();
    assert.equal(spooled.length, 2);
    // Light redaction already scrubbed secret in spool file
    const secondRaw = fs.readFileSync(path.join(spoolDir, spooled[1]), "utf8");
    assert.ok(!secondRaw.includes("TESTSECRET1234567890"));

    // Duplicate the first spool file under a second name to test id dedup
    fs.copyFileSync(
      path.join(spoolDir, spooled[0]),
      path.join(spoolDir, "999999999999999-000001-dup.json")
    );

    const drained = drainSpoolOnce({ spoolDir, skipBackground: true });
    assert.equal(drained.processed, 2);
    assert.equal(drained.skippedDuplicates, 1);
    assert.equal(fs.readdirSync(spoolDir).length, 0);

    const client = openSqlite(projDir);
    const proj = ensureProject(client, projDir);
    const evs = client.sqlite
      .prepare(`SELECT type, summary FROM events WHERE project_id = ? ORDER BY ts ASC`)
      .all(proj.id);
    client.sqlite.close();
    assert.equal(evs.length, 2);
    assert.equal(evs[0].type, "USER_PROMPT");
    assert.equal(evs[1].type, "AGENT_RESPONSE");
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

test("continue_task MCP re-attach works on postToolUse alone without preToolUse, and Read derives FILE_READ", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiwork-p2hooks-"));
  const spoolDir = path.join(dir, "spool");
  try {
    const client = openSqlite(dir);
    const proj = ensureProject(client, dir, "p2");
    const targetTaskId = createTask(client, proj.id, "Target task");
    client.sqlite.close();

    // 1. User sends prompt in a new chat (creates auto source task)
    writeSpoolEvent("cursor", dir, {
      hook_event_name: "beforeSubmitPrompt",
      prompt: "Continue target",
      conversation_id: "conv_post_only",
      workspace_roots: [dir],
    }, spoolDir);
    drainSpoolOnce({ spoolDir, skipBackground: true });

    // 2. Agent calls MCP continue_task, then postToolUse fires (no preToolUse!)
    const clientMid = openSqlite(dir);
    continueTask(clientMid, proj.id, targetTaskId, {
      reason: "resume",
      canContribute: true,
      conversationId: "conv_post_only",
    });
    clientMid.sqlite.close();

    writeSpoolEvent("cursor", dir, {
      hook_event_name: "postToolUse",
      tool_name: "mcp__aiwork__continue_task",
      tool_use_id: "tu_123",
      tool_input: { task_id: targetTaskId },
      tool_output: "Resumed",
      conversation_id: "conv_post_only",
      workspace_roots: [dir],
    }, spoolDir);
    writeSpoolEvent("cursor", dir, {
      hook_event_name: "postToolUse",
      tool_name: "Read",
      tool_use_id: "tu_read_1",
      tool_input: { path: "src/app.ts" },
      tool_output: "export const x = 1;",
      conversation_id: "conv_post_only",
      workspace_roots: [dir],
    }, spoolDir);

    drainSpoolOnce({ spoolDir, skipBackground: true });

    const client2 = openSqlite(dir);
    const evs = listEventsForTask(client2, targetTaskId, 50);
    client2.sqlite.close();
    assert.ok(evs.some((e) => e.type === "TASK_ATTACHED"), "Expected TASK_ATTACHED on postToolUse alone");
    assert.ok(evs.some((e) => e.type === "FILE_READ" && e.summary.includes("src/app.ts")), "Expected derived FILE_READ");

    // Verify normalizeCursorHook derives FILE_READ directly
    const norm = normalizeCursorHook({
      hook_event_name: "postToolUse",
      tool_name: "Read",
      tool_input: { path: "foo.ts" },
      conversation_id: "c",
    });
    assert.ok(norm.some((e) => e.type === "FILE_READ"));
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

test("initProject trims afterAgentThought, preToolUse, and beforeReadFile (opt-in)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiwork-init-trim-"));
  try {
    initProject(dir, { agent: "both" });
    const cursorHooks = JSON.parse(fs.readFileSync(path.join(dir, ".cursor", "hooks.json"), "utf8")).hooks;
    assert.equal(cursorHooks.afterAgentThought, undefined);
    assert.equal(cursorHooks.preToolUse, undefined);
    assert.equal(cursorHooks.beforeReadFile, undefined);
    assert.ok(Array.isArray(cursorHooks.postToolUse));

    const claudeHooks = JSON.parse(fs.readFileSync(path.join(dir, ".claude", "settings.json"), "utf8")).hooks;
    assert.equal(claudeHooks.PreToolUse, undefined);
    assert.ok(Array.isArray(claudeHooks.PostToolUse));

    // Opt-in beforeReadFile
    initProject(dir, { agent: "cursor", includeReadHook: true });
    const cursorOptIn = JSON.parse(fs.readFileSync(path.join(dir, ".cursor", "hooks.json"), "utf8")).hooks;
    assert.ok(Array.isArray(cursorOptIn.beforeReadFile));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("snapshot reuses private index when HEAD unchanged and re-seeds when HEAD changes", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiwork-idx-reuse-"));
  try {
    g(dir, ["init"]);
    g(dir, ["config", "user.email", "dev@example.com"]);
    g(dir, ["config", "user.name", "Dev"]);
    fs.writeFileSync(path.join(dir, "a.txt"), "1\n");
    g(dir, ["add", "."]);
    g(dir, ["commit", "-m", "c1"]);

    const s1 = snapshotWorkingTree(dir, { projectId: "p", taskId: "t", trigger: "manual" });
    assert.ok(s1);
    const gitDir = resolveGitDir(dir);
    const baseHeadFile = path.join(gitDir, "aiwork", "base_head");
    assert.equal(fs.readFileSync(baseHeadFile, "utf8").trim(), s1.baseHead);

    // Warm snapshot with same HEAD reuses private index
    const s2 = snapshotWorkingTree(dir, {
      projectId: "p",
      taskId: "t",
      trigger: "manual",
      prevTree: s1.tree,
    });
    assert.equal(s2, null);

    // New commit changes HEAD -> base_head updates on next snapshot
    fs.writeFileSync(path.join(dir, "b.txt"), "2\n");
    g(dir, ["add", "b.txt"]);
    g(dir, ["commit", "-m", "c2"]);
    const newHead = g(dir, ["rev-parse", "HEAD"]);
    const s3 = snapshotWorkingTree(dir, { projectId: "p", taskId: "t", trigger: "manual" });
    assert.ok(s3);
    assert.equal(fs.readFileSync(baseHeadFile, "utf8").trim(), newHead);
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});
