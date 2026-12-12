import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildTurnGroups } from "@aiwork/core";
import {
  createTask,
  ensureProject,
  listCheckpoints,
  listEventsForTask,
  openSqlite,
  setActiveTaskId,
} from "@aiwork/db";
import { writeSnapshotStatus } from "@aiwork/git";

const BIN_JS = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const HOOK_JS = fileURLToPath(new URL("../dist/hook.js", import.meta.url));

function g(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function runTrigger(cwd, args) {
  execFileSync(process.execPath, [BIN_JS, ...args], {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function makePhaseBRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiwork-pB-"));
  g(dir, ["init"]);
  g(dir, ["config", "user.email", "dev@example.com"]);
  g(dir, ["config", "user.name", "Dev"]);
  fs.writeFileSync(path.join(dir, "a.ts"), "export const a = 1;\n");
  g(dir, ["add", "."]);
  g(dir, ["commit", "-m", "init"]);

  const client = openSqlite(dir);
  const proj = ensureProject(client, dir, "phaseB-proj");
  const taskId = createTask(client, proj.id, "Phase B test task");
  setActiveTaskId(client, taskId);
  client.sqlite.close();
  return { dir, projId: proj.id, taskId };
}

test("hook spawns sleeping background stub and returns immediately without blocking", () => {
  const { dir } = makePhaseBRepo();
  const stubPath = path.join(dir, "sleep-stub.cjs");
  fs.writeFileSync(stubPath, "setTimeout(() => process.exit(0), 5000);\n");
  try {
    const start = Date.now();
    const res = spawnSync(process.execPath, [HOOK_JS, "--agent", "cursor"], {
      cwd: dir,
      input: JSON.stringify({
        hook_event_name: "beforeSubmitPrompt",
        conversation_id: "conv_1",
        prompt: "Test fast hook return",
        workspace_roots: [dir],
      }),
      env: { ...process.env, AIWORK_BIN_JS: stubPath },
      encoding: "utf8",
      windowsHide: true,
    });
    const elapsed = Date.now() - start;
    assert.equal(res.status, 0);
    assert.ok(elapsed < 2500, `Hook took ${elapsed}ms instead of returning immediately`);
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* detached stub may hold dir briefly on Windows */
    }
  }
});

test("turn_start, turn_end, reverted edit chip, and between-turn Changes outside the agent", () => {
  const { dir, projId, taskId } = makePhaseBRepo();
  try {
    // Turn 1: start -> agent edits a.ts -> developer undoes a.ts -> turn_end
    runTrigger(dir, ["snapshot-trigger", "--trigger", "turn_start", "--root", dir]);
    fs.writeFileSync(path.join(dir, "a.ts"), "export const a = 2;\n");

    const client1 = openSqlite(dir);
    const tsEdit = Date.now();
    client1.sqlite
      .prepare(
        `INSERT INTO events (id, project_id, task_id, agent_run_id, type, ts, agent, summary, payload_json, updated_at)
         VALUES ('ev_edit_reverted', ?, ?, 'run_1', 'FILE_EDIT', ?, 'cursor', 'Edited a.ts', ?, ?)`
      )
      .run(projId, taskId, tsEdit, JSON.stringify({ path: "a.ts" }), tsEdit);
    client1.sqlite.close();

    // Developer undoes a.ts back to v1 before turn_end!
    fs.writeFileSync(path.join(dir, "a.ts"), "export const a = 1;\n");
    runTrigger(dir, ["snapshot-trigger", "--trigger", "turn_end", "--root", dir]);

    const client2 = openSqlite(dir);
    const evAfterEnd = listEventsForTask(client2, taskId, 100);
    const editEv = evAfterEnd.find((e) => e.id === "ev_edit_reverted");
    assert.ok(editEv);
    assert.equal(JSON.parse(editEv.payloadJson).reverted, true);

    const turnGroups = buildTurnGroups(
      evAfterEnd.map((e) => ({
        id: e.id,
        task_id: e.taskId,
        type: e.type,
        ts: e.ts,
        agent: e.agent,
        summary: e.summary,
        payload_json: e.payloadJson,
      })),
      { syncLevel: "full" }
    );
    const editRow = turnGroups[0]?.rows.find((r) => r.id === "ev_edit_reverted");
    assert.equal(editRow?.reverted, true);
    client2.sqlite.close();

    // Between turns: manual edit to outside.ts -> next turn_start emits "Changes outside the agent"
    fs.writeFileSync(path.join(dir, "outside.ts"), "export const out = true;\n");
    runTrigger(dir, ["snapshot-trigger", "--trigger", "turn_start", "--root", dir]);

    const client3 = openSqlite(dir);
    const evs = listEventsForTask(client3, taskId, 100);
    const outsideEv = evs.find((e) => e.summary === "Changes outside the agent");
    assert.ok(outsideEv, "Expected Changes outside the agent event");
    assert.ok(JSON.parse(outsideEv.payloadJson).paths.includes("outside.ts"));
    client3.sqlite.close();
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* detached stub may hold dir briefly on Windows */
    }
  }
});

test("tests_passed snapshot appears on fail-then-pass and degraded mode skips turn_start", () => {
  const { dir, taskId } = makePhaseBRepo();
  try {
    fs.writeFileSync(path.join(dir, "a.ts"), "export const a = 10;\n");
    runTrigger(dir, ["snapshot-trigger", "--trigger", "tests_passed", "--label", "Tests passing", "--root", dir]);

    const client = openSqlite(dir);
    const cps = listCheckpoints(client, taskId, { includeTurn: true });
    assert.ok(cps.some((c) => c.kind === "tests_passed" && c.label === "Tests passing"));
    client.sqlite.close();

    // Degraded mode skips turn_start
    writeSnapshotStatus(dir, { mode: "degraded", degradedReason: "synthetic >50k files" });
    fs.writeFileSync(path.join(dir, "a.ts"), "export const a = 11;\n");
    runTrigger(dir, ["snapshot-trigger", "--trigger", "turn_start", "--root", dir]);
    const client2 = openSqlite(dir);
    const cps2 = listCheckpoints(client2, taskId, { includeTurn: true });
    assert.equal(cps2.filter((c) => c.kind === "turn_start").length, 0);
    client2.sqlite.close();
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* detached stub may hold dir briefly on Windows */
    }
  }
});
