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

test("Enhanced At a Glance separates testRuns/commands/errors, never infers completed from build alone, and uses repo-relative paths", () => {
  const base = 1_700_000_000_000;
  // Case 1: 0 test runs + command/error failures + successful build must NOT show "0 tests (5 failed)" or "completed"
  const events1 = [
    { id: "p1", type: "USER_PROMPT", ts: base, agent: "cursor", summary: "Fix build", payload_json: '{"text":"Fix the auth callback"}' },
    { id: "e1", type: "FILE_EDIT", ts: base + 100, agent: "cursor", summary: "edit", payload_json: '{"path":"C:\\\\repo\\\\src\\\\auth.ts"}' },
    { id: "err1", type: "ERROR", ts: base + 200, agent: "cursor", summary: "Type error", payload_json: '{"message":"TS2322"}' },
    { id: "c1", type: "COMMAND", ts: base + 300, agent: "cursor", summary: "npm run build", payload_json: '{"command":"npm run build","exitCode":0,"outputTruncated":"PASS build"}' },
  ];
  const g1 = buildTaskGlance(events1, { repoRoot: "C:\\repo", syncLevel: "full" });
  assert.equal(g1.counts.testRuns, 0);
  assert.equal(g1.counts.commandsCount, 1);
  assert.equal(g1.counts.errorsCount, 1);
  assert.doesNotMatch(g1.countsSummary, /0 tests/i);
  assert.equal(g1.topFiles[0].path, "src/auth.ts");
  assert.equal(g1.objective.text, "Fix the auth callback");
  assert.equal(g1.objective.sourceEventId, "p1");
  assert.equal(g1.objective.isInferred, false);
  // Trailing error was not followed by a test pass, and build alone is NOT test completion
  assert.equal(g1.outcomeStatus, "blocked");
  assert.equal(g1.recordedFacts.unresolvedBlockers.length, 1);

  // Case 2: test run with parsed test cases
  const events2 = [
    { id: "p2", type: "USER_PROMPT", ts: base, agent: "cursor", summary: "Run tests", payload_json: "{}" },
    { id: "e2", type: "FILE_EDIT", ts: base + 100, agent: "cursor", summary: "edit", payload_json: '{"path":"src/app.ts"}' },
    { id: "t1", type: "TEST", ts: base + 200, agent: "cursor", summary: "node --test", payload_json: '{"passed":true,"exitCode":0,"outputTruncated":"# pass 11\\n# fail 0"}' },
  ];
  const g2 = buildTaskGlance(events2, {
    decisions: [
      { id: "d1", text: "Use signed cookie", kind: "decision", status: "confirmed", verdict: "supported", sourceEventIds: ["e2"] },
      { id: "d2", text: "Tried URL state", kind: "rejected_approach", status: "proposed", verdict: "supported", sourceEventIds: ["p2"] },
    ],
    cachedSummary: {
      summaryText: "Updated app.ts and all 11 tests passed.",
      citedEventIds: ["e2", "t1"],
      suggestedNextSteps: ["Open PR"],
      eventsHash: "abc123",
      promptVersion: "summary-v1",
      createdAt: base + 500,
    },
  });
  assert.equal(g2.outcomeStatus, "completed");
  assert.equal(g2.counts.testRuns, 1);
  assert.equal(g2.counts.testRunsPassed, 1);
  assert.equal(g2.counts.testCasesPassed, 11);
  assert.equal(g2.counts.testCasesFailed, 0);
  assert.equal(g2.evidenceKnowledge.confirmedDecisions.length, 1);
  assert.equal(g2.evidenceKnowledge.rejectedApproaches.length, 1);
  assert.equal(g2.aiInterpretations.promptVersion, "summary-v1");
  assert.deepEqual(g2.aiInterpretations.suggestedNextSteps, ["Open PR"]);

  // Case 3: Read-only exploration -> outcomeStatus = "unknown"
  const g3 = buildTaskGlance([
    { id: "p3", type: "USER_PROMPT", ts: base, agent: "cursor", summary: "Check", payload_json: "{}" },
    { id: "r1", type: "FILE_READ", ts: base + 100, agent: "cursor", summary: "read", payload_json: '{"path":"README.md"}' },
  ]);
  assert.equal(g3.outcomeStatus, "unknown");
});

test("Enhanced At a Glance outcome edge cases and unresolved blocker clearing", () => {
  const base = 1_700_000_000_000;

  // 1. Failed test followed by successful test -> completed, old failure NOT unresolved
  const gFailThenPass = buildTaskGlance([
    { id: "p1", type: "USER_PROMPT", ts: base, agent: "cursor", summary: "Fix test", payload_json: "{}" },
    { id: "t1", type: "TEST", ts: base + 100, agent: "cursor", summary: "npm test", payload_json: '{"passed":false,"exitCode":1}' },
    { id: "e1", type: "FILE_EDIT", ts: base + 200, agent: "cursor", summary: "edit", payload_json: '{"path":"a.ts"}' },
    { id: "t2", type: "TEST", ts: base + 300, agent: "cursor", summary: "npm test", payload_json: '{"passed":true,"exitCode":0}' },
  ]);
  assert.equal(gFailThenPass.outcomeStatus, "completed");
  assert.equal(gFailThenPass.recordedFacts.unresolvedBlockers.length, 0);
  assert.equal(gFailThenPass.recordedFacts.problems.length, 1);

  // 2. Failed command followed by successful retry -> blocker cleared
  const gCmdRetry = buildTaskGlance([
    { id: "p1", type: "USER_PROMPT", ts: base, agent: "cursor", summary: "Run lint", payload_json: "{}" },
    { id: "e1", type: "FILE_EDIT", ts: base + 100, agent: "cursor", summary: "edit", payload_json: '{"path":"a.ts"}' },
    { id: "c1", type: "COMMAND", ts: base + 200, agent: "cursor", summary: "eslint .", payload_json: '{"command":"eslint .","exitCode":1}' },
    { id: "c2", type: "COMMAND", ts: base + 300, agent: "cursor", summary: "eslint .", payload_json: '{"command":"eslint .","exitCode":0}' },
  ]);
  assert.equal(gCmdRetry.outcomeStatus, "partially_completed");
  assert.equal(gCmdRetry.recordedFacts.unresolvedBlockers.length, 0);
  assert.equal(gCmdRetry.recordedFacts.problems.length, 1);

  // 3. Successful tests without edits or task_done -> unknown (not falsely completed)
  const gTestsNoDone = buildTaskGlance(
    [
      { id: "p1", type: "USER_PROMPT", ts: base, agent: "cursor", summary: "Run suite", payload_json: "{}" },
      { id: "t1", type: "TEST", ts: base + 100, agent: "cursor", summary: "npm test", payload_json: '{"passed":true,"exitCode":0}' },
    ],
    { taskStatus: "open" }
  );
  assert.equal(gTestsNoDone.outcomeStatus, "unknown");

  // 4. Edits without tests -> partially_completed
  const gEditsOnly = buildTaskGlance([
    { id: "p1", type: "USER_PROMPT", ts: base, agent: "cursor", summary: "Edit", payload_json: "{}" },
    { id: "e1", type: "FILE_EDIT", ts: base + 100, agent: "cursor", summary: "edit", payload_json: '{"path":"a.ts"}' },
  ]);
  assert.equal(gEditsOnly.outcomeStatus, "partially_completed");

  // 5. Reverted edits -> recorded in problems, not unresolved blocker
  const gReverted = buildTaskGlance([
    { id: "p1", type: "USER_PROMPT", ts: base, agent: "cursor", summary: "Try", payload_json: "{}" },
    { id: "e1", type: "FILE_EDIT", ts: base + 100, agent: "cursor", summary: "edit", payload_json: '{"path":"a.ts","reverted":true}' },
  ]);
  assert.equal(gReverted.recordedFacts.problems.some((p) => p.kind === "reverted_edit"), true);
  assert.equal(gReverted.recordedFacts.unresolvedBlockers.length, 0);
});
