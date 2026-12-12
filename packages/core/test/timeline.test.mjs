import test from "node:test";
import assert from "node:assert/strict";
import { buildTaskGlance, buildTurnGroups, eventSignal } from "../dist/index.js";

test("eventSignal table classifies high, medium, and low signals accurately", () => {
  const cases = [
    [{ id: "1", type: "USER_PROMPT", ts: 1, agent: "cursor", summary: "hi", payload_json: "{}" }, {}, "high"],
    [{ id: "2", type: "FILE_EDIT", ts: 2, agent: "cursor", summary: "edit", payload_json: "{}" }, {}, "high"],
    [{ id: "3", type: "TEST", ts: 3, agent: "cursor", summary: "fail", payload_json: '{"passed":false,"exitCode":1}' }, {}, "high"],
    [{ id: "4", type: "TEST", ts: 4, agent: "cursor", summary: "pass", payload_json: '{"passed":true,"exitCode":0}' }, { hadFailureBefore: true }, "high"],
    [{ id: "5", type: "TEST", ts: 5, agent: "cursor", summary: "pass", payload_json: '{"passed":true,"exitCode":0}' }, { hadFailureBefore: false }, "medium"],
    [{ id: "6", type: "ERROR", ts: 6, agent: "cursor", summary: "err", payload_json: "{}" }, {}, "high"],
    [{ id: "7", type: "CHECKPOINT", ts: 7, agent: "cursor", summary: "cp", payload_json: "{}" }, {}, "high"],
    [{ id: "8", type: "RESTORE", ts: 8, agent: "cursor", summary: "restore", payload_json: "{}" }, {}, "high"],
    [{ id: "9", type: "DECISION", ts: 9, agent: "cursor", summary: "dec", payload_json: "{}" }, {}, "high"],
    [{ id: "10", type: "TASK_MERGED", ts: 10, agent: "cursor", summary: "m", payload_json: "{}" }, {}, "high"],
    [{ id: "11", type: "TASK_ATTACHED", ts: 11, agent: "cursor", summary: "a", payload_json: "{}" }, {}, "high"],
    [{ id: "12", type: "TASK_DONE", ts: 12, agent: "cursor", summary: "d", payload_json: "{}" }, {}, "high"],
    [{ id: "13", type: "COMMAND", ts: 13, agent: "cursor", summary: "ls", payload_json: '{"exitCode":0}' }, {}, "medium"],
    [{ id: "14", type: "AGENT_RESPONSE", ts: 14, agent: "cursor", summary: "Done", payload_json: '{"text":"Done"}' }, {}, "medium"],
    [{ id: "15", type: "TOOL_CALL", ts: 15, agent: "cursor", summary: "MCP:get_task", payload_json: '{"tool":"MCP:get_task"}' }, {}, "medium"],
    [{ id: "16", type: "TOOL_CALL", ts: 16, agent: "cursor", summary: "Grep fail", payload_json: '{"tool":"Grep","phase":"failure"}' }, {}, "high"],
    [{ id: "17", type: "FILE_READ", ts: 17, agent: "cursor", summary: "read", payload_json: "{}" }, {}, "low"],
    [{ id: "18", type: "TOOL_CALL", ts: 18, agent: "cursor", summary: "Grep", payload_json: '{"tool":"Grep"}' }, {}, "low"],
    [{ id: "19", type: "AGENT_RESPONSE", ts: 19, agent: "cursor", summary: "[thought] hmm", payload_json: '{"kind":"thought"}' }, {}, "low"],
    [{ id: "20", type: "RUN_STARTED", ts: 20, agent: "cursor", summary: "start", payload_json: "{}" }, {}, "low"],
  ];

  for (const [ev, ctx, expected] of cases) {
    assert.equal(eventSignal(ev, ctx), expected, `Expected ${ev.type} (${ev.summary}) -> ${expected}`);
  }
});

test("grouping merges COMMAND+TEST, consecutive 60s edits, collapses low-signal, promotes failed tools", () => {
  const base = 1_700_000_000_000;
  const events = [
    { id: "p1", type: "USER_PROMPT", ts: base, agent: "cursor", summary: "Fix auth", payload_json: "{}" },
    { id: "r1", type: "FILE_READ", ts: base + 100, agent: "cursor", summary: "read a.ts", payload_json: '{"path":"a.ts"}' },
    { id: "r2", type: "FILE_READ", ts: base + 200, agent: "cursor", summary: "read b.ts", payload_json: '{"path":"b.ts"}' },
    { id: "tf", type: "TOOL_CALL", ts: base + 300, agent: "cursor", summary: "Grep failed", payload_json: '{"tool":"Grep","phase":"failure"}' },
    { id: "e1", type: "FILE_EDIT", ts: base + 1000, agent: "cursor", summary: "edit", payload_json: '{"path":"src/callback.ts"}' },
    { id: "e2", type: "FILE_EDIT", ts: base + 2000, agent: "cursor", summary: "edit", payload_json: '{"path":"src/callback.ts"}' },
    { id: "e3", type: "FILE_EDIT", ts: base + 3000, agent: "cursor", summary: "edit", payload_json: '{"path":"src/callback.ts"}' },
    { id: "c1", type: "COMMAND", ts: base + 4000, agent: "cursor", summary: "npm test", payload_json: '{"command":"npm test","exitCode":1}' },
    { id: "t1", type: "TEST", ts: base + 4500, agent: "cursor", summary: "test", payload_json: '{"passed":false,"exitCode":1}' },
    { id: "c2", type: "COMMAND", ts: base + 6000, agent: "cursor", summary: "npm test", payload_json: '{"command":"npm test","exitCode":0}' },
    { id: "t2", type: "TEST", ts: base + 6500, agent: "cursor", summary: "test", payload_json: '{"passed":true,"exitCode":0}' },
  ];

  const turns = buildTurnGroups(events, { syncLevel: "full", showAll: false });
  assert.equal(turns.length, 1);
  assert.match(turns[0].outcome, /3 edits in 1 file; tests failed, then passed/);
  // Rows: Read 2 files (collapsed), failed TOOL_CALL (promoted), Edited callback.ts x3, Command & Test (fail), Command & Test (pass)
  assert.equal(turns[0].rows.length, 5);
  assert.equal(turns[0].rows[0].displayLabel, "Read 2 files");
  assert.equal(turns[0].rows[1].id, "tf");
  assert.equal(turns[0].rows[2].summary, "Edited callback.ts x3");
  assert.equal(turns[0].rows[3].testBadge, "failed");
  assert.equal(turns[0].rows[4].testBadge, "passed");

  const glance = buildTaskGlance(events, { syncLevel: "full" });
  assert.equal(glance.outcome, "Tests failed, then passed");
  assert.equal(glance.counts.edits, 3);
  assert.equal(glance.counts.files, 1);
  assert.equal(glance.counts.testRuns, 2);
});

test("metadata_only never leaks prompt text, arguments, or command strings", () => {
  const events = [
    { id: "p1", type: "USER_PROMPT", ts: 1000, agent: "cursor", summary: "SECRET_PROMPT_TEXT", payload_json: '{"text":"SECRET_PROMPT_TEXT"}' },
    { id: "c1", type: "COMMAND", ts: 2000, agent: "cursor", summary: "curl https://secret.internal", payload_json: '{"command":"curl https://secret.internal","exitCode":0}' },
    { id: "t1", type: "TEST", ts: 3000, agent: "cursor", summary: "test", payload_json: '{"passed":true,"exitCode":0}' },
  ];
  const turns = buildTurnGroups(events, { syncLevel: "metadata_only" });
  const serialized = JSON.stringify(turns);
  assert.ok(!serialized.includes("SECRET_PROMPT_TEXT"));
  assert.ok(!serialized.includes("https://secret.internal"));

  const glance = buildTaskGlance(events, { syncLevel: "metadata_only" });
  assert.ok(!JSON.stringify(glance).includes("SECRET_PROMPT_TEXT"));
});

test("buildTaskGlance sums active bursts and ignores multi-day idle gaps or TASK_ATTACHED", () => {
  const day1 = 1_700_000_000_000;
  const day3 = day1 + 70 * 60 * 60 * 1000;
  const events = [
    { id: "p1", agent_run_id: "r1", type: "USER_PROMPT", ts: day1, agent: "cursor", summary: "Fix", payload_json: "{}" },
    { id: "e1", agent_run_id: "r1", type: "FILE_EDIT", ts: day1 + 180_000, agent: "cursor", summary: "edit", payload_json: '{"path":"README.md"}' },
    // Same run_id reopened 70 hours later: should NOT count the 70h idle gap
    { id: "p2", agent_run_id: "r1", type: "USER_PROMPT", ts: day3, agent: "cursor", summary: "Follow up", payload_json: "{}" },
    { id: "e2", agent_run_id: "r1", type: "FILE_EDIT", ts: day3 + 60_000, agent: "cursor", summary: "edit 2", payload_json: '{"path":"README.md"}' },
    { id: "a1", agent_run_id: "r2", type: "TASK_ATTACHED", ts: day3 + 120_000, agent: "cursor", summary: "attached", payload_json: "{}" },
  ];
  const glanceWithStaleRunSpan = buildTaskGlance(events, {
    runs: [{ agent: "cursor", started_at: day1, ended_at: day3 + 60_000 }],
  });
  assert.equal(glanceWithStaleRunSpan.durationMs, 240_000);
});
