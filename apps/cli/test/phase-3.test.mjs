import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { newId } from "@aiwork/core";
import {
  buildResumeBrief,
  createDecisionRow,
  createTask,
  ensureProject,
  listDecisionsForTask,
  listEventsForTask,
  openSqlite,
  searchTasks,
  updateDecisionReview,
} from "@aiwork/db";
import {
  chunkEventsByTurn,
  extractAndVerifyDecisionsFromEvents,
  extractDecisionsForTask,
} from "@aiwork/collector";
import { applyPull, buildPushPayload } from "@aiwork/sync";
import { seedLongTask } from "../dist/seed-long-task.js";
import { scoreDataset, scoreSession } from "../../../eval/decisions/evaluate.mjs";

function makeTempProject() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiwork-p3-"));
  const client = openSqlite(dir);
  const proj = ensureProject(client, dir, "phase3-proj");
  return { dir, client, proj };
}

function makeTask(client, projectId, title, opts = {}) {
  const id = createTask(client, projectId, title);
  if (opts.isPrivate) {
    client.sqlite.prepare(`UPDATE tasks SET is_private = 1 WHERE id = ?`).run(id);
  }
  if (opts.isRemote) {
    client.sqlite.prepare(`UPDATE tasks SET is_remote = 1 WHERE id = ?`).run(id);
  }
  return id;
}

function insertEvent(client, { projectId, taskId, agentRunId, type, agent, summary, payloadJson }) {
  const ts = Date.now();
  client.sqlite
    .prepare(
      `INSERT INTO events (id, project_id, task_id, agent_run_id, type, ts, agent, summary, payload_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(newId(), projectId, taskId, agentRunId, type, ts, agent, summary, payloadJson ?? "{}", ts);
}

test("decision status transitions rank confirmed first without mutating events", () => {
  const { dir, client, proj } = makeTempProject();
  try {
    const taskId = makeTask(client, proj.id, "Auth refactor");
    insertEvent(client, {
      projectId: proj.id,
      taskId,
      agentRunId: "run_1",
      type: "USER_PROMPT",
      agent: "cursor",
      summary: "Refactor auth",
      payloadJson: "{}",
    });
    const d1 = createDecisionRow(client, {
      projectId: proj.id,
      taskId,
      text: "Use JWT cookies",
      confidence: 0.9,
      status: "proposed",
    });
    const d2 = createDecisionRow(client, {
      projectId: proj.id,
      taskId,
      text: "Use Postgres RLS",
      confidence: 0.7,
      status: "proposed",
    });
    const d3 = createDecisionRow(client, {
      projectId: proj.id,
      taskId,
      text: "Drop legacy table",
      confidence: 0.8,
      status: "proposed",
    });

    updateDecisionReview(client, d2.id, "confirm");
    updateDecisionReview(client, d1.id, "edit", "Use httpOnly JWT cookies");
    updateDecisionReview(client, d3.id, "reject");

    const active = listDecisionsForTask(client, taskId);
    assert.equal(active.length, 2);
    assert.equal(active[0].id, d2.id); // confirmed ranks first even with lower confidence
    assert.equal(active[0].status, "confirmed");
    assert.equal(active[1].id, d1.id);
    assert.equal(active[1].status, "edited");
    assert.equal(active[1].text, "Use httpOnly JWT cookies");

    // Events table remains untouched
    const evs = listEventsForTask(client, taskId);
    assert.equal(evs.length, 1);
  } finally {
    client.sqlite.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("verification drops unsupported decisions and marks partial as low confidence", async () => {
  const events = [
    { id: "e1", type: "USER_PROMPT", ts: 1000, agent: "cursor", summary: "Fix cache", payload_json: "{}" },
    { id: "e2", type: "FILE_EDIT", ts: 2000, agent: "cursor", summary: "Use LRU cache", payload_json: '{"path":"cache.ts"}' },
    { id: "e3", type: "TEST", ts: 3000, agent: "cursor", summary: "cache test passed", payload_json: '{"passed":true}' },
  ];

  const caller = async (req) => {
    if (req.role === "extract") {
      return {
        tokensUsed: 120,
        text: JSON.stringify({
          decisions: [
            { kind: "decision", text: "Use LRU cache", confidence: 0.9, source_event_ids: ["e2", "e3"] },
            { kind: "decision", text: "Migrate to Redis cluster", confidence: 0.95, source_event_ids: ["e1"] },
            { kind: "decision", text: "Cap cache at 500 entries", confidence: 0.85, source_event_ids: ["e2"] },
          ],
        }),
      };
    }
    if (req.user.includes("Redis cluster")) {
      return { tokensUsed: 30, text: JSON.stringify({ verdict: "unsupported", reason: "Not in cited events" }) };
    }
    if (req.user.includes("500 entries")) {
      return { tokensUsed: 30, text: JSON.stringify({ verdict: "partial", reason: "Limit not explicit" }) };
    }
    return { tokensUsed: 30, text: JSON.stringify({ verdict: "supported", reason: "Directly supported" }) };
  };

  const out = await extractAndVerifyDecisionsFromEvents(events, caller);
  assert.equal(out.droppedUnsupported, 1);
  assert.equal(out.verified.length, 2);
  assert.equal(out.verified[0].text, "Use LRU cache");
  assert.equal(out.verified[0].verdict, "supported");
  assert.equal(out.verified[0].confidence, 0.9);
  assert.equal(out.verified[1].text, "Cap cache at 500 entries");
  assert.equal(out.verified[1].verdict, "partial");
  assert.ok(out.verified[1].confidence <= 0.45);
});

test("chunking splits 200+ seeded events and detects rejected_approach", async () => {
  const { dir, client, proj } = makeTempProject();
  try {
    const seeded = seedLongTask(client, proj.id);
    const events = listEventsForTask(client, seeded.taskId, 1000);
    assert.ok(events.length >= 190);

    const chunks = chunkEventsByTurn(events, 3500);
    assert.ok(chunks.length >= 2, `Expected multiple chunks, got ${chunks.length}`);

    let extractCalls = 0;
    const caller = async (req) => {
      if (req.role === "extract") {
        extractCalls++;
        const idMatches = [...req.user.matchAll(/\[id=([^\]]+)\]/g)].map((m) => m[1]);
        const hasRestore = req.user.includes("[RESTORE]");
        const decs = [];
        if (idMatches[0]) {
          decs.push({
            kind: "decision",
            text: "Use keyset cursor pagination for timeline events",
            confidence: 0.9,
            source_event_ids: [idMatches[0]],
          });
        }
        if (hasRestore && idMatches[1]) {
          decs.push({
            kind: "rejected_approach",
            text: "Offset-based pagination failed tests and was restored",
            confidence: 0.88,
            source_event_ids: [idMatches[1]],
            evidence: "Test failed then restored checkpoint",
          });
        }
        return { tokensUsed: 100, text: JSON.stringify({ decisions: decs }) };
      }
      return { tokensUsed: 25, text: JSON.stringify({ verdict: "supported", reason: "ok" }) };
    };

    const res = await extractDecisionsForTask(client, seeded.taskId, { force: true, caller });
    assert.equal(res.skipped, false);
    assert.ok(extractCalls >= 1);
    const kinds = new Set(res.decisions.map((d) => d.kind));
    assert.ok(kinds.has("rejected_approach"), "Expected rejected_approach on seeded task");
    assert.ok(kinds.has("decision"));
  } finally {
    client.sqlite.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("skip rules reject private, remote, read-only, and <3 meaningful-event tasks", async () => {
  const { dir, client, proj } = makeTempProject();
  try {
    const caller = async () => ({ tokensUsed: 10, text: '{"decisions":[]}' });

    // Private task
    const privId = makeTask(client, proj.id, "Private", { isPrivate: true });
    for (let i = 0; i < 4; i++) {
      insertEvent(client, { projectId: proj.id, taskId: privId, agentRunId: "r1", type: "FILE_EDIT", agent: "cursor", summary: "edit", payloadJson: "{}" });
    }
    const rPriv = await extractDecisionsForTask(client, privId, { force: true, caller });
    assert.equal(rPriv.skipped, true);
    assert.equal(rPriv.skipReason, "private_task");

    // Remote task
    const remId = makeTask(client, proj.id, "Remote", { isRemote: true });
    for (let i = 0; i < 4; i++) {
      insertEvent(client, { projectId: proj.id, taskId: remId, agentRunId: "r2", type: "FILE_EDIT", agent: "cursor", summary: "edit", payloadJson: "{}" });
    }
    const rRem = await extractDecisionsForTask(client, remId, { force: true, caller });
    assert.equal(rRem.skipped, true);
    assert.equal(rRem.skipReason, "remote_task");

    // Read-only exploration (only FILE_READ + USER_PROMPT)
    const roId = makeTask(client, proj.id, "Read-only");
    insertEvent(client, { projectId: proj.id, taskId: roId, agentRunId: "r3", type: "USER_PROMPT", agent: "cursor", summary: "Inspect", payloadJson: "{}" });
    insertEvent(client, { projectId: proj.id, taskId: roId, agentRunId: "r3", type: "AGENT_RESPONSE", agent: "cursor", summary: "Done 1", payloadJson: "{}" });
    insertEvent(client, { projectId: proj.id, taskId: roId, agentRunId: "r3", type: "AGENT_RESPONSE", agent: "cursor", summary: "Done 2", payloadJson: "{}" });
    const rRo = await extractDecisionsForTask(client, roId, { force: true, caller });
    assert.equal(rRo.skipped, true);
    assert.equal(rRo.skipReason, "read_only");

    // Too few meaningful events
    const fewId = makeTask(client, proj.id, "Too few");
    insertEvent(client, { projectId: proj.id, taskId: fewId, agentRunId: "r4", type: "FILE_EDIT", agent: "cursor", summary: "edit", payloadJson: "{}" });
    const rFew = await extractDecisionsForTask(client, fewId, { force: true, caller });
    assert.equal(rFew.skipped, true);
    assert.equal(rFew.skipReason, "too_few_events");
  } finally {
    client.sqlite.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("DECISIONS_VISIBLE_TO_TEAM gates push, pull, search, and MCP briefs", () => {
  const { dir, client, proj } = makeTempProject();
  const prevFlag = process.env.DECISIONS_VISIBLE_TO_TEAM;
  try {
    process.env.DECISIONS_VISIBLE_TO_TEAM = "0";
    client.sqlite.prepare(`UPDATE projects SET sync_level = 'full' WHERE id = ?`).run(proj.id);
    const localTaskId = makeTask(client, proj.id, "Local feature");
    const remoteTaskId = makeTask(client, proj.id, "Teammate feature", { isRemote: true });

    createDecisionRow(client, {
      projectId: proj.id,
      taskId: localTaskId,
      text: "Local secret decision",
      status: "confirmed",
      isRemote: false,
    });
    createDecisionRow(client, {
      projectId: proj.id,
      taskId: remoteTaskId,
      text: "Teammate decision",
      status: "confirmed",
      isRemote: true,
    });

    // Flag OFF: push omits decisions, pull ignores remote decisions, search & brief hide remote decisions
    const pushOff = buildPushPayload(client, proj.id);
    assert.equal(pushOff.decisions.length, 0);

    applyPull(client, {
      tasks: [],
      agentRuns: [],
      events: [],
      checkpoints: [],
      decisions: [
        {
          id: "dec_pulled_1",
          project_id: proj.id,
          task_id: remoteTaskId,
          kind: "decision",
          text: "Pulled hidden decision",
          status: "confirmed",
          confidence: 0.9,
          verified: 1,
          verdict: "supported",
          source_event_ids_json: "[]",
          created_at: Date.now(),
          updated_at: Date.now(),
        },
      ],
    });
    assert.equal(listDecisionsForTask(client, remoteTaskId).length, 0);
    const searchOff = searchTasks(client, proj.id, { query: "Teammate" });
    assert.equal(searchOff[0].topDecision, null);
    const briefOff = buildResumeBrief(client, proj.id, remoteTaskId, "full");
    assert.ok(!briefOff.includes("Teammate decision"));

    // Flag ON: push includes local decisions, pull applies remote decisions, search & brief expose them
    process.env.DECISIONS_VISIBLE_TO_TEAM = "1";
    const pushOn = buildPushPayload(client, proj.id);
    assert.equal(pushOn.decisions.length, 1);
    const searchOn = searchTasks(client, proj.id, { query: "Teammate" });
    assert.equal(searchOn[0].topDecision, "Teammate decision");
    const briefOn = buildResumeBrief(client, proj.id, remoteTaskId, "full");
    assert.ok(briefOn.includes("Teammate decision"));
  } finally {
    if (prevFlag === undefined) delete process.env.DECISIONS_VISIBLE_TO_TEAM;
    else process.env.DECISIONS_VISIBLE_TO_TEAM = prevFlag;
    client.sqlite.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("eval/decisions harness computes precision, faithfulness, and recall accurately", () => {
  const sessionsDir = fileURLToPath(new URL("../../../eval/decisions/sessions", import.meta.url));
  const files = fs.readdirSync(sessionsDir).filter((f) => f.endsWith(".json")).sort();
  assert.equal(files.length, 3);

  const sessions = files.map((f) => JSON.parse(fs.readFileSync(path.join(sessionsDir, f), "utf8")));
  const exactResults = sessions.map((s) =>
    scoreSession(
      s,
      s.expected_decisions.map((d) => ({
        kind: d.kind,
        text: d.text,
        sourceEventIds: d.expected_event_ids,
        verdict: "supported",
      }))
    )
  );
  const summary = scoreDataset(exactResults);
  assert.equal(summary.precision, 1);
  assert.equal(summary.faithfulness, 1);
  assert.equal(summary.recall, 1);
});
