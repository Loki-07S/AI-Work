import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createDecisionRow,
  createTask,
  enqueueIntelligenceJob,
  ensureProject,
  openSqlite,
  updateDecisionReview,
} from "@aiwork/db";
import { applyPull, buildPushPayload, pushToCloud } from "../dist/index.js";

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "aiwork-p4-sync-"));
}

test("Phase 4 sync: metadata_only vs full, private task exclusion, and decision/intelligence payload", () => {
  const dir = makeTempDir();
  const prevDecisionsVisible = process.env.DECISIONS_VISIBLE_TO_TEAM;
  process.env.DECISIONS_VISIBLE_TO_TEAM = "1";
  try {
    const client = openSqlite(dir);
    try {
      const proj = ensureProject(client, dir);
      const pubTask = createTask(client, proj.id, "Public task", "manual");
      const privTask = createTask(client, proj.id, "Private task", "manual");
      client.sqlite.prepare(`UPDATE tasks SET is_private = 1 WHERE id = ?`).run(privTask);

      const now = Date.now();
      client.sqlite
        .prepare(
          `INSERT INTO task_summaries (task_id, events_hash, summary_text, cited_event_ids_json, model, prompt_version, next_steps_json, outcome_status, created_at)
           VALUES (?, 'h1', 'Secret sk-ant-api03-12345678901234567890 summary', '["e1"]', 'm1', 'v1', '["step1"]', 'completed', ?)`
        )
        .run(pubTask, now);
      client.sqlite
        .prepare(
          `INSERT INTO task_summaries (task_id, events_hash, summary_text, cited_event_ids_json, model, prompt_version, next_steps_json, outcome_status, created_at)
           VALUES (?, 'h2', 'Private summary', '["e2"]', 'm1', 'v1', '[]', 'completed', ?)`
        )
        .run(privTask, now);

      enqueueIntelligenceJob(client, { projectId: proj.id, taskId: pubTask, jobType: "decision_extract", eventsHash: "h1", debounceMs: 0 });
      enqueueIntelligenceJob(client, { projectId: proj.id, taskId: privTask, jobType: "decision_extract", eventsHash: "h2", debounceMs: 0 });

      createDecisionRow(client, {
        projectId: proj.id,
        taskId: pubTask,
        text: "Use httpOnly cookies",
        category: "architecture",
        rationale: "Prevent XSS",
        rationaleType: "explicit",
        verdict: "supported",
        verified: true,
        sourceEventIds: ["e1"],
        promptVersion: "decisions-v3",
      });
      createDecisionRow(client, {
        projectId: proj.id,
        taskId: privTask,
        text: "Private decision",
        verdict: "supported",
        verified: true,
      });

      // 1. metadata_only strips summary_text, cited_event_ids_json & next_steps_json, excludes private tasks
      client.sqlite.prepare(`UPDATE projects SET sync_level = 'metadata_only' WHERE id = ?`).run(proj.id);
      const metaPayload = buildPushPayload(client, proj.id, null);
      assert.equal(metaPayload.decisions.length, 1);
      assert.equal(metaPayload.decisions.every((d) => d.task_id !== privTask), true);
      assert.equal(metaPayload.taskSummaries.length, 1);
      assert.equal(metaPayload.taskSummaries[0].task_id, pubTask);
      assert.equal(metaPayload.taskSummaries[0].summary_text, "");
      assert.equal(metaPayload.taskSummaries[0].cited_event_ids_json, "[]");
      assert.equal(metaPayload.taskSummaries[0].next_steps_json, null);
      assert.equal(metaPayload.taskSummaries[0].outcome_status, "completed");
      assert.equal(metaPayload.intelligenceStatus.length, 1);
      assert.equal(metaPayload.intelligenceStatus[0].task_id, pubTask);

      // 2. full includes redacted summary_text and excludes private tasks
      client.sqlite.prepare(`UPDATE projects SET sync_level = 'full' WHERE id = ?`).run(proj.id);
      const fullPayload = buildPushPayload(client, proj.id, null);
      assert.equal(fullPayload.taskSummaries.length, 1);
      assert.ok(fullPayload.taskSummaries[0].summary_text.includes("[REDACTED"));
      assert.equal(fullPayload.taskSummaries[0].summary_text.includes("sk-ant-"), false);
      assert.equal(fullPayload.decisions[0].category, "architecture");
      assert.equal(fullPayload.decisions[0].rationale_type, "explicit");
    } finally {
      client.sqlite.close();
    }
  } finally {
    if (prevDecisionsVisible === undefined) delete process.env.DECISIONS_VISIBLE_TO_TEAM;
    else process.env.DECISIONS_VISIBLE_TO_TEAM = prevDecisionsVisible;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Phase 4 sync: idempotent applyPull & conflict handling never overwrite newer human-reviewed decisions", () => {
  const dir = makeTempDir();
  const prevDecisionsVisible = process.env.DECISIONS_VISIBLE_TO_TEAM;
  process.env.DECISIONS_VISIBLE_TO_TEAM = "1";
  try {
    const client = openSqlite(dir);
    try {
      const proj = ensureProject(client, dir);
      const tId = createTask(client, proj.id, "Sync conflict task", "manual");
      const dec = createDecisionRow(client, {
        projectId: proj.id,
        taskId: tId,
        text: "Local accepted decision",
        verdict: "supported",
        verified: true,
      });
      const accepted = updateDecisionReview(client, dec.id, "confirm");
      assert.equal(accepted.reviewStatus, "accepted");

      // Remote pull with stale/unreviewed version must NOT overwrite accepted local decision
      applyPull(
        client,
        {
          tasks: [],
          agentRuns: [],
          events: [],
          checkpoints: [],
          decisions: [
            {
              id: dec.id,
              project_id: proj.id,
              task_id: tId,
              kind: "decision",
              text: "Stale remote overwrite attempt",
              status: "proposed",
              review_status: "unreviewed",
              confidence: 0.5,
              verified: 0,
              verdict: "pending",
              source_event_ids_json: "[]",
              created_at: dec.createdAt,
              updated_at: accepted.updatedAt + 1000,
            },
          ],
          taskSummaries: [
            {
              task_id: tId,
              events_hash: "h-pull",
              summary_text: "Pulled summary",
              cited_event_ids_json: '["e1"]',
              outcome_status: "completed",
              created_at: Date.now(),
            },
          ],
        },
        proj.id
      );

      const after = client.sqlite
        .prepare(`SELECT text, status, review_status, verdict FROM decisions WHERE id = ?`)
        .get(dec.id);
      assert.equal(after.text, "Local accepted decision");
      assert.equal(after.review_status, "accepted");
      assert.equal(after.verdict, "supported");

      // Duplicate pull of summary is idempotent
      applyPull(
        client,
        {
          tasks: [],
          agentRuns: [],
          events: [],
          checkpoints: [],
          taskSummaries: [
            {
              task_id: tId,
              events_hash: "h-pull",
              summary_text: "",
              cited_event_ids_json: "[]",
              outcome_status: "completed",
              created_at: Date.now(),
            },
          ],
        },
        proj.id
      );
      const sumRow = client.sqlite
        .prepare(`SELECT summary_text, outcome_status FROM task_summaries WHERE task_id = ?`)
        .get(tId);
      assert.equal(sumRow.summary_text, "Pulled summary");
      assert.equal(sumRow.outcome_status, "completed");
    } finally {
      client.sqlite.close();
    }
  } finally {
    if (prevDecisionsVisible === undefined) delete process.env.DECISIONS_VISIBLE_TO_TEAM;
    else process.env.DECISIONS_VISIBLE_TO_TEAM = prevDecisionsVisible;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Phase 4 sync: offline/outage pushToCloud returns clean failure without throwing", async () => {
  const res = await pushToCloud("http://127.0.0.1:1", "tok", {
    project: { id: "p1", name: "p", rootPath: "/tmp/p" },
    tasks: [],
    agentRuns: [],
    events: [],
    checkpoints: [],
    since: null,
  });
  assert.equal(res.ok, false);
  assert.equal(res.accepted, 0);
});

test("Phase 4 Postgres migration: includes intelligence tables, columns, and RLS policies", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const migratePath = path.resolve(here, "../../../apps/web/scripts/migrate.mjs");
  const sqlText = fs.readFileSync(migratePath, "utf8");

  for (const needle of [
    "ALTER TABLE decisions ADD COLUMN IF NOT EXISTS verdict",
    "ALTER TABLE decisions ADD COLUMN IF NOT EXISTS category",
    "ALTER TABLE decisions ADD COLUMN IF NOT EXISTS rationale",
    "ALTER TABLE decisions ADD COLUMN IF NOT EXISTS review_status",
    "ALTER TABLE decisions ADD COLUMN IF NOT EXISTS superseded_by",
    "CREATE TABLE IF NOT EXISTS intelligence_jobs",
    "CREATE TABLE IF NOT EXISTS task_intelligence_status",
    '"decisions", "task_summaries", "intelligence_jobs", "task_intelligence_status"',
    "ENABLE ROW LEVEL SECURITY",
    "FORCE ROW LEVEL SECURITY",
    "CREATE POLICY tenant_isolation",
  ]) {
    assert.ok(sqlText.includes(needle), `migrate.mjs missing expected statement: ${needle}`);
  }
});
