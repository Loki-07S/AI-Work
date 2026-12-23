import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildMcpTaskMemory,
  createDecisionRow,
  createTask,
  ensureProject,
  isTaskPrivateForMcp,
  listDecisionsForTask,
  openSqlite,
  setMeta,
  updateDecisionReview,
} from "@aiwork/db";
import {
  DECISION_PROMPT_VERSION,
  extractAndVerifyDecisionsFromEvents,
  extractDecisionsForTask,
  reverifyExistingDecisionsForTask,
} from "../dist/decisions.js";
import { scoreDataset, scoreSession } from "../../../eval/decisions/evaluate.mjs";

function makeTempProject() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "aiwork-p3-dec-"));
}

test("Phase 3: turn-based extraction, provenance, citation validation, and no auto-approval", async () => {
  const dir = makeTempProject();
  try {
    const client = openSqlite(dir);
    try {
      const proj = ensureProject(client, dir);
      const t1 = createTask(client, proj.id, "Auth session task", "manual");
      const t2 = createTask(client, proj.id, "Other task", "manual");
      const now = Date.now();

      client.sqlite
        .prepare(
          `INSERT INTO events (id, project_id, task_id, agent_run_id, type, ts, agent, summary, payload_json, updated_at)
           VALUES (?, ?, ?, 'r1', ?, ?, 'cursor', ?, ?, ?)`
        )
        .run("t1_e1", proj.id, t1, "USER_PROMPT", now, "Store session in httpOnly cookie", '{"text":"use httpOnly cookie"}', now);
      client.sqlite
        .prepare(
          `INSERT INTO events (id, project_id, task_id, agent_run_id, type, ts, agent, summary, payload_json, updated_at)
           VALUES (?, ?, ?, 'r1', ?, ?, 'cursor', ?, ?, ?)`
        )
        .run("t1_e2", proj.id, t1, "FILE_EDIT", now + 10, "Edited src/auth.ts to set httpOnly cookie", '{"path":"src/auth.ts"}', now + 10);
      client.sqlite
        .prepare(
          `INSERT INTO events (id, project_id, task_id, agent_run_id, type, ts, agent, summary, payload_json, updated_at)
           VALUES (?, ?, ?, 'r1', ?, ?, 'cursor', ?, ?, ?)`
        )
        .run("t1_e3", proj.id, t1, "AGENT_RESPONSE", now + 20, "We could also switch to GraphQL later", '{"text":"We could also switch to GraphQL"}', now + 20);
      client.sqlite
        .prepare(
          `INSERT INTO events (id, project_id, task_id, agent_run_id, type, ts, agent, summary, payload_json, updated_at)
           VALUES (?, ?, ?, 'r2', ?, ?, 'cursor', ?, ?, ?)`
        )
        .run("t2_e1", proj.id, t2, "USER_PROMPT", now + 30, "Unrelated other task event", "{}", now + 30);

      const mockCaller = async (req) => {
        if (req.role === "extract") {
          return {
            tokensUsed: 40,
            model: "mock-extract-1",
            provider: "mock",
            text: JSON.stringify({
              decisions: [
                {
                  kind: "decision",
                  title: "Use httpOnly cookies for sessions",
                  text: "Store session tokens in httpOnly cookies instead of localStorage",
                  category: "architecture",
                  rationale: "Prevent XSS from reading session tokens",
                  rationale_type: "explicit",
                  alternatives: ["localStorage"],
                  origin: "user_explicit",
                  confidence: 0.9,
                  source_event_ids: ["t1_e1", "t1_e2"],
                },
                {
                  kind: "decision",
                  text: "Switch API to GraphQL",
                  category: "architecture",
                  rationale: "Agent suggestion without approval",
                  rationale_type: "inferred",
                  origin: "agent_suggested",
                  confidence: 0.85,
                  source_event_ids: ["t1_e3"],
                },
                {
                  kind: "decision",
                  text: "Fabricated cross-task claim",
                  category: "implementation",
                  source_event_ids: ["t2_e1", "missing_id_999"],
                },
              ],
            }),
          };
        }
        return {
          tokensUsed: 15,
          model: "mock-verify-1",
          provider: "mock",
          text: JSON.stringify({ verdict: "supported", reason: "Confirmed by cited events" }),
        };
      };

      const res = await extractDecisionsForTask(client, t1, { force: true, caller: mockCaller });
      assert.equal(res.skipped, false);
      assert.equal(res.decisions.length, 2, "cross-task/missing citation must be rejected");

      const supported = res.decisions.find((d) => d.text.includes("httpOnly"));
      const suggested = res.decisions.find((d) => d.text.includes("GraphQL"));
      assert.ok(supported);
      assert.equal(supported.verdict, "supported");
      assert.equal(supported.status, "proposed", "AI must never auto-confirm decision status");
      assert.equal(supported.reviewStatus, "unreviewed", "AI must never auto-accept human reviewStatus");
      assert.equal(supported.category, "architecture");
      assert.equal(supported.rationaleType, "explicit");
      assert.equal(supported.promptVersion, DECISION_PROMPT_VERSION);
      assert.deepEqual(supported.sourceEventIds, ["t1_e1", "t1_e2"]);

      assert.ok(suggested);
      assert.equal(suggested.verdict, "partial", "unapproved agent suggestion must not be marked supported");

      // Human review remains independent of verdict
      const reviewed = updateDecisionReview(client, supported.id, "confirm");
      assert.equal(reviewed.status, "confirmed");
      assert.equal(reviewed.reviewStatus, "accepted");
      assert.equal(reviewed.verdict, "supported");

      // Re-running extraction is idempotent (does not duplicate existing decisions)
      const res2 = await extractDecisionsForTask(client, t1, { force: true, caller: mockCaller });
      assert.equal(res2.decisions.length, 0);
    } finally {
      client.sqlite.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Phase 3: contradiction handling, supersession, reverification, and irrelevant citation rejection", async () => {
  const dir = makeTempProject();
  try {
    const client = openSqlite(dir);
    try {
      const proj = ensureProject(client, dir);
      const tId = createTask(client, proj.id, "Rate limiter task", "manual");
      const now = Date.now();

      client.sqlite
        .prepare(
          `INSERT INTO events (id, project_id, task_id, agent_run_id, type, ts, agent, summary, payload_json, updated_at)
           VALUES (?, ?, ?, 'r1', ?, ?, 'cursor', ?, ?, ?)`
        )
        .run("rl_1", proj.id, tId, "USER_PROMPT", now, "Use in-memory Map for rate limiting", "{}", now);
      client.sqlite
        .prepare(
          `INSERT INTO events (id, project_id, task_id, agent_run_id, type, ts, agent, summary, payload_json, updated_at)
           VALUES (?, ?, ?, 'r1', ?, ?, 'cursor', ?, ?, ?)`
        )
        .run("rl_2", proj.id, tId, "FILE_EDIT", now + 10, "Implemented in-memory Map rate limiter", '{"path":"src/rate.ts"}', now + 10);

      const oldDec = createDecisionRow(client, {
        projectId: proj.id,
        taskId: tId,
        kind: "decision",
        text: "Use in-memory Map for API rate limiting in src/rate.ts",
        category: "architecture",
        verdict: "supported",
        verified: true,
        sourceEventIds: ["rl_1", "rl_2"],
        promptVersion: DECISION_PROMPT_VERSION,
      });

      const unrelatedDec = createDecisionRow(client, {
        projectId: proj.id,
        taskId: tId,
        kind: "decision",
        text: "Enable strict CORS origins in server config",
        category: "implementation",
        verdict: "supported",
        verified: true,
        sourceEventIds: ["rl_1"],
        promptVersion: DECISION_PROMPT_VERSION,
      });

      // Later events contradict in-memory Map and switch to Redis
      client.sqlite
        .prepare(
          `INSERT INTO events (id, project_id, task_id, agent_run_id, type, ts, agent, summary, payload_json, updated_at)
           VALUES (?, ?, ?, 'r2', ?, ?, 'cursor', ?, ?, ?)`
        )
        .run("rl_3", proj.id, tId, "TEST", now + 20, "rate limit test failed across workers", '{"passed":false}', now + 20);
      client.sqlite
        .prepare(
          `INSERT INTO events (id, project_id, task_id, agent_run_id, type, ts, agent, summary, payload_json, updated_at)
           VALUES (?, ?, ?, 'r2', ?, ?, 'cursor', ?, ?, ?)`
        )
        .run("rl_4", proj.id, tId, "FILE_EDIT", now + 30, "Switched rate limiter from in-memory Map to Redis store", '{"path":"src/rate.ts"}', now + 30);

      const contraCaller = async (req) => {
        if (req.role === "extract") {
          return {
            tokensUsed: 30,
            model: "mock-ext",
            text: JSON.stringify({
              decisions: [
                {
                  kind: "decision",
                  text: "Switched rate limiter from in-memory Map to Redis store for API rate limiting in src/rate.ts",
                  category: "architecture",
                  rationale: "Multi-worker test failed with in-memory Map",
                  rationale_type: "explicit",
                  source_event_ids: ["rl_3", "rl_4"],
                },
                {
                  kind: "rejected_approach",
                  text: "In-memory Map rate limiter failed across workers",
                  category: "rejected_approach",
                  source_event_ids: ["rl_2", "rl_3"],
                },
              ],
            }),
          };
        }
        return {
          tokensUsed: 10,
          model: "mock-ver",
          text: JSON.stringify({ verdict: "supported", reason: "Confirmed", relation: "contradiction" }),
        };
      };

      const ext = await extractDecisionsForTask(client, tId, { force: true, caller: contraCaller });
      const newRedis = ext.decisions.find((d) => d.text.includes("Redis"));
      assert.ok(newRedis);

      const allAfter = listDecisionsForTask(client, tId, { includeRejected: true, includeSuperseded: true });
      const oldAfter = allAfter.find((d) => d.id === oldDec.id);
      const unrelatedAfter = allAfter.find((d) => d.id === unrelatedDec.id);

      assert.equal(oldAfter.supersededBy, newRedis.id, "contradicted decision must link superseded_by to new decision");
      assert.ok(oldAfter.supersededAt > 0, "superseded_at must be set");
      assert.equal(oldAfter.text, oldDec.text, "historical decision text must not be overwritten");
      assert.equal(unrelatedAfter.supersededBy, null, "unrelated decision must not be falsely superseded");

      // Reverify downgrades verdict if trailing evidence contradicts an active decision
      const revRes = await reverifyExistingDecisionsForTask(
        client,
        tId,
        [{ id: "rl_1", type: "USER_PROMPT", ts: now, agent: "cursor", summary: "Use CORS", payload_json: "{}" }],
        async () => ({
          tokensUsed: 5,
          text: JSON.stringify({ verdict: "partial", reason: "Later config weakened policy" }),
        })
      );
      assert.equal(revRes.updated >= 1, true);

      // Irrelevant citations (relevant_citations: []) must drop candidate as unsupported
      const irrRes = await extractAndVerifyDecisionsFromEvents(
        [{ id: "rl_1", type: "USER_PROMPT", ts: now, agent: "cursor", summary: "Use Map", payload_json: "{}" }],
        async (req) =>
          req.role === "extract"
            ? { text: JSON.stringify({ decisions: [{ kind: "decision", text: "Use Postgres", source_event_ids: ["rl_1"] }] }) }
            : { text: JSON.stringify({ verdict: "supported", reason: "irrelevant", relevant_citations: [] }) }
      );
      assert.equal(irrRes.verified.length, 0);
      assert.equal(irrRes.droppedUnsupported, 1);
    } finally {
      client.sqlite.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Phase 3: MCP task memory distinguishes verified vs pending/superseded and blocks private tasks", () => {
  const dir = makeTempProject();
  try {
    const client = openSqlite(dir);
    try {
      const proj = ensureProject(client, dir);
      const tId = createTask(client, proj.id, "Implement MCP memory", "manual");
      const privId = createTask(client, proj.id, "Secret task", "manual");
      client.sqlite.prepare(`UPDATE tasks SET is_private = 1 WHERE id = ?`).run(privId);

      const now = Date.now();
      client.sqlite
        .prepare(
          `INSERT INTO events (id, project_id, task_id, agent_run_id, type, ts, agent, summary, payload_json, updated_at)
           VALUES (?, ?, ?, 'r1', ?, ?, 'cursor', ?, ?, ?)`
        )
        .run("m_e1", proj.id, tId, "USER_PROMPT", now, "Expose task memory via MCP", "{}", now);
      client.sqlite
        .prepare(
          `INSERT INTO events (id, project_id, task_id, agent_run_id, type, ts, agent, summary, payload_json, updated_at)
           VALUES (?, ?, ?, 'r1', ?, ?, 'cursor', ?, ?, ?)`
        )
        .run("m_e2", proj.id, tId, "ERROR", now + 10, "MCP build error in server.ts", "{}", now + 10);

      const dSupp = createDecisionRow(client, {
        projectId: proj.id,
        taskId: tId,
        kind: "decision",
        text: "Add get_task_memory MCP tool",
        category: "architecture",
        rationale: "Give handoff agents structured context",
        rationaleType: "explicit",
        verdict: "supported",
        verified: true,
        sourceEventIds: ["m_e1"],
      });
      const dPending = createDecisionRow(client, {
        projectId: proj.id,
        taskId: tId,
        kind: "decision",
        text: "Cache memory responses for 5s",
        verdict: "pending",
        verified: false,
        sourceEventIds: ["m_e1"],
      });
      const dRej = createDecisionRow(client, {
        projectId: proj.id,
        taskId: tId,
        kind: "rejected_approach",
        text: "Rejected exposing raw private prompts",
        verdict: "supported",
        verified: true,
        sourceEventIds: ["m_e1"],
      });

      const mem = buildMcpTaskMemory(client, proj.id, tId);
      assert.equal(mem.found, true);
      assert.equal(mem.privateBlocked, false);
      assert.equal(mem.verifiedDecisions.length, 1);
      assert.equal(mem.verifiedDecisions[0].id, dSupp.id);
      assert.equal(mem.unverifiedOrPendingDecisions.length, 1);
      assert.equal(mem.unverifiedOrPendingDecisions[0].id, dPending.id);
      assert.equal(mem.rejectedApproaches.length, 1);
      assert.equal(mem.rejectedApproaches[0].id, dRej.id);
      assert.equal(mem.sourceEventRefs.length, 1);
      assert.equal(mem.sourceEventRefs[0].id, "m_e1");
      assert.ok(mem.unresolvedBlockers.length >= 1);

      // Private task is blocked in MCP without explicit authorization
      assert.equal(isTaskPrivateForMcp(client, privId), true);
      const privMem = buildMcpTaskMemory(client, proj.id, privId);
      assert.equal(privMem.found, true);
      assert.equal(privMem.privateBlocked, true);

      setMeta(client, "allow_private_mcp", "1");
      assert.equal(isTaskPrivateForMcp(client, privId), false);
    } finally {
      client.sqlite.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Phase 3: decision evaluation dataset covers all 8 scenarios and computes metrics", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const sessionsDir = path.resolve(here, "../../../eval/decisions/sessions");
  const files = fs.readdirSync(sessionsDir).filter((f) => f.endsWith(".json")).sort();
  assert.ok(files.length >= 8, `expected >= 8 eval sessions, got ${files.length}`);

  const results = files.map((file) => {
    const session = JSON.parse(fs.readFileSync(path.join(sessionsDir, file), "utf8"));
    const predicted = (session.expected_decisions ?? []).map((d) => ({
      kind: d.kind ?? "decision",
      text: d.text,
      sourceEventIds: d.expected_event_ids ?? [],
      verdict: d.expected_verdict ?? "supported",
    }));
    return scoreSession(session, predicted);
  });
  const summary = scoreDataset(results);
  assert.equal(summary.sessions, files.length);
  assert.equal(summary.citationValidity, 1);
  assert.equal(summary.falsePositiveRate, 0);
  assert.equal(summary.verificationAccuracy, 1);
});
