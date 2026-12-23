import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  computeTaskEventsHashFromDb,
  createTask,
  enqueueIntelligenceJob,
  ensureProject,
  insertNormalizedEvents,
  listEventsAfterCursorForTask,
  migrate,
  openSqlite,
  reconcileUnprocessedTasks,
  recoverStaleIntelligenceJobs,
  setMeta,
} from "@aiwork/db";
import {
  processNextIntelligenceJob,
  runIntelligenceStartupMaintenance,
} from "../dist/index.js";

function makeTempProject() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "aiwork-intel-p2-"));
}

test("Phase 2: atomic event ingestion + job enqueue, deduplication, and composite (ts, id) cursor", () => {
  const dir = makeTempProject();
  try {
    const client = openSqlite(dir);
    try {
      const proj = ensureProject(client, dir);
      const now = Date.now();
      const res = insertNormalizedEvents(client, proj.id, [
        {
          agent: "cursor",
          externalSessionId: "sess-1",
          type: "USER_PROMPT",
          ts: now,
          dedupeKey: "k1",
          summary: "Prompt",
          payload: { text: "Add auth" },
        },
        {
          agent: "cursor",
          externalSessionId: "sess-1",
          type: "FILE_EDIT",
          ts: now, // exact same timestamp as USER_PROMPT!
          dedupeKey: "k2",
          summary: "Edit",
          payload: { path: "src/auth.ts", edits: [{ old: "a", new: "b" }] },
        },
        {
          agent: "cursor",
          externalSessionId: "sess-1",
          type: "TASK_COMPLETED",
          ts: now + 100,
          dedupeKey: "k3",
          summary: "Done",
          payload: { status: "completed" },
        },
      ]);
      assert.equal(res.inserted, 3);

      const tasks = client.sqlite.prepare(`SELECT id FROM tasks WHERE project_id = ?`).all(proj.id);
      assert.equal(tasks.length, 1);
      const taskId = tasks[0].id;

      // Jobs were atomically enqueued inside insertNormalizedEvents
      const jobs = client.sqlite
        .prepare(`SELECT job_type, status FROM intelligence_jobs WHERE task_id = ?`)
        .all(taskId);
      const types = new Set(jobs.map((j) => j.job_type));
      assert.ok(types.has("outcome_update"));
      assert.ok(types.has("summary_generate"));
      assert.ok(types.has("decision_extract"));

      // Duplicate enqueue with same hash does not create duplicate rows
      const hash = computeTaskEventsHashFromDb(client, taskId);
      enqueueIntelligenceJob(client, { projectId: proj.id, taskId, jobType: "decision_extract", eventsHash: hash });
      const decCount = client.sqlite
        .prepare(`SELECT COUNT(*) AS c FROM intelligence_jobs WHERE task_id = ? AND job_type = 'decision_extract'`)
        .get(taskId);
      assert.equal(decCount.c, 1);

      // Composite (ts, id) cursor does NOT skip same-timestamp events
      const allEvs = listEventsAfterCursorForTask(client, taskId, null, null);
      assert.equal(allEvs.length, 3);
      const afterFirst = listEventsAfterCursorForTask(client, taskId, allEvs[0].ts, allEvs[0].id);
      assert.equal(afterFirst.length, 2);
      assert.equal(afterFirst[0].id, allEvs[1].id);
    } finally {
      client.sqlite.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Phase 2: crash recovery, reconciliation, retry/backoff, and max attempts", async () => {
  const dir = makeTempProject();
  try {
    const client = openSqlite(dir);
    try {
      const proj = ensureProject(client, dir);
      client.sqlite.prepare(`UPDATE projects SET sync_level = 'full' WHERE id = ?`).run(proj.id);
      const taskId = createTask(client, proj.id, "Retry task", "manual");
      const now = Date.now();
      client.sqlite
        .prepare(
          `INSERT INTO events (id, project_id, task_id, agent_run_id, type, ts, agent, summary, payload_json, updated_at)
           VALUES (?, ?, ?, 'r1', 'USER_PROMPT', ?, 'cursor', 'prompt', '{"text":"Use cookies"}', ?)`
        )
        .run("ev_1", proj.id, taskId, now, now);
      client.sqlite
        .prepare(
          `INSERT INTO events (id, project_id, task_id, agent_run_id, type, ts, agent, summary, payload_json, updated_at)
           VALUES (?, ?, ?, 'r1', 'FILE_EDIT', ?, 'cursor', 'edit', '{"path":"a.ts","edits":[{"old":"x","new":"y"}]}', ?)`
        )
        .run("ev_2", proj.id, taskId, now + 10, now + 10);
      client.sqlite
        .prepare(
          `INSERT INTO events (id, project_id, task_id, agent_run_id, type, ts, agent, summary, payload_json, updated_at)
           VALUES (?, ?, ?, 'r1', 'FILE_EDIT', ?, 'cursor', 'edit2', '{"path":"b.ts","edits":[{"old":"1","new":"2"}]}', ?)`
        )
        .run("ev_3", proj.id, taskId, now + 20, now + 20);
      client.sqlite.prepare(`UPDATE tasks SET status = 'done' WHERE id = ?`).run(taskId);

      // Reconciler detects missed task and enqueues jobs
      const reconciled = reconcileUnprocessedTasks(client, proj.id);
      assert.ok(reconciled >= 2);

      // Simulate stale 'running' job from a crashed worker
      const hash = computeTaskEventsHashFromDb(client, taskId);
      client.sqlite
        .prepare(
          `UPDATE intelligence_jobs SET status = 'running', updated_at = ? WHERE task_id = ? AND job_type = 'decision_extract'`
        )
        .run(Date.now() - 10 * 60 * 1000, taskId);

      const maint = await runIntelligenceStartupMaintenance(client, proj.id);
      assert.equal(maint.recovered, 1);

      // Run outcome_update (deterministic)
      const rOut = await processNextIntelligenceJob(client);
      assert.equal(rOut.jobType, "outcome_update");
      assert.equal(rOut.outcome, "succeeded");

      // Run summary_generate with failing fetch -> retries with backoff, then hits failed at maxAttempts
      const failingFetch = async () => new Response("Service Unavailable", { status: 503 });
      client.sqlite
        .prepare(`UPDATE intelligence_jobs SET debounce_until = 0, next_run_at = 0, max_attempts = 2 WHERE task_id = ? AND job_type = 'summary_generate'`)
        .run(taskId);
      process.env.ANTHROPIC_API_KEY = "test-key-placeholder";

      const r1 = await processNextIntelligenceJob(client, { summaryFetch: failingFetch, backoffBaseMs: 1, minProviderIntervalMs: 0 });
      // Note: generateTaskSummary returns null on !res.ok or throws; let's test explicit throw on caller for decision_extract
      const failingCaller = async () => {
        throw new Error("503 Service Unavailable");
      };
      client.sqlite
        .prepare(`UPDATE intelligence_jobs SET debounce_until = 0, next_run_at = 0, max_attempts = 2 WHERE task_id = ? AND job_type = 'decision_extract'`)
        .run(taskId);
      const d1 = await processNextIntelligenceJob(client, { caller: failingCaller, backoffBaseMs: 1, minProviderIntervalMs: 0 });
      assert.equal(d1.jobType, "decision_extract");
      assert.equal(d1.outcome, "pending");

      await new Promise((r) => setTimeout(r, 10));
      const d2 = await processNextIntelligenceJob(client, { caller: failingCaller, backoffBaseMs: 1, minProviderIntervalMs: 0 });
      assert.equal(d2.outcome, "failed");

      const statusRow = client.sqlite
        .prepare(`SELECT status, last_error FROM task_intelligence_status WHERE task_id = ?`)
        .get(taskId);
      assert.equal(statusRow.status, "failed");
      assert.match(statusRow.last_error, /503/);
      delete process.env.ANTHROPIC_API_KEY;
      void r1;
      void hash;
    } finally {
      client.sqlite.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Phase 2: privacy guards (private task, local_only consent, llm_disabled) and legacy SQLite migration", async () => {
  const dir = makeTempProject();
  try {
    // Legacy DB migration check: pre-verdict decisions table preserves existing data, sets verdict='pending', keeps category=NULL
    const legacyClient = openSqlite(dir);
    try {
      legacyClient.sqlite.exec(`
        DROP TABLE decisions;
        CREATE TABLE decisions (
          id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL,
          kind TEXT NOT NULL DEFAULT 'decision', text TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'proposed',
          confidence INTEGER NOT NULL DEFAULT 50, verified INTEGER NOT NULL DEFAULT 0,
          source_event_ids_json TEXT NOT NULL DEFAULT '[]', evidence_json TEXT, author_user_id TEXT,
          is_remote INTEGER NOT NULL DEFAULT 0, task_events_hash TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
        );
        INSERT INTO decisions (id, project_id, task_id, text, status, created_at, updated_at)
        VALUES ('leg1', 'p1', 't1', 'Legacy decision', 'confirmed', 1000, 1000);
      `);
      migrate(legacyClient.sqlite);
      const legRow = legacyClient.sqlite
        .prepare(`SELECT text, status, verdict, category, review_status FROM decisions WHERE id = 'leg1'`)
        .get();
      assert.equal(legRow.text, "Legacy decision");
      assert.equal(legRow.status, "confirmed");
      assert.equal(legRow.verdict, "pending");
      assert.equal(legRow.category, null);
      assert.equal(legRow.review_status, "unreviewed");

      // Verdict values are independent of review_status and legacy status
      legacyClient.sqlite.prepare(`UPDATE decisions SET verdict = 'supported' WHERE id = 'leg1'`).run();
      const updLeg = legacyClient.sqlite.prepare(`SELECT status, verdict, review_status FROM decisions WHERE id = 'leg1'`).get();
      assert.equal(updLeg.status, "confirmed");
      assert.equal(updLeg.verdict, "supported");
      assert.equal(updLeg.review_status, "unreviewed");
    } finally {
      legacyClient.sqlite.close();
    }

    const client = openSqlite(dir);
    try {
      const proj = ensureProject(client, dir);
      const privTask = createTask(client, proj.id, "Private task", "manual");
      client.sqlite.prepare(`UPDATE tasks SET is_private = 1 WHERE id = ?`).run(privTask);
      enqueueIntelligenceJob(client, { projectId: proj.id, taskId: privTask, jobType: "decision_extract", eventsHash: "h1", debounceMs: 0 });

      let llmCalled = false;
      const mockCaller = async () => {
        llmCalled = true;
        return { text: "{}", tokens: 0, model: "m" };
      };
      const rPriv = await processNextIntelligenceJob(client, { caller: mockCaller, minProviderIntervalMs: 0 });
      assert.equal(rPriv.outcome, "skipped:private_task");
      assert.equal(llmCalled, false);

      // local_only without consent blocks LLM
      const localTask = createTask(client, proj.id, "Local task", "manual");
      client.sqlite.prepare(`UPDATE projects SET sync_level = 'local_only' WHERE id = ?`).run(proj.id);
      enqueueIntelligenceJob(client, { projectId: proj.id, taskId: localTask, jobType: "decision_extract", eventsHash: "h2", debounceMs: 0 });
      const rLocal = await processNextIntelligenceJob(client, { caller: mockCaller, minProviderIntervalMs: 0 });
      assert.equal(rLocal.outcome, "skipped:local_only_no_llm_consent");
      assert.equal(llmCalled, false);

      // Granting explicit consent allows local_only LLM processing
      setMeta(client, "allow_external_llm", "1");
      enqueueIntelligenceJob(client, { projectId: proj.id, taskId: localTask, jobType: "decision_extract", eventsHash: "h3", debounceMs: 0 });
      const rLocalOk = await processNextIntelligenceJob(client, { caller: mockCaller, minProviderIntervalMs: 0 });
      assert.equal(rLocalOk.outcome, "succeeded");

      // Monotonicity: more restrictive env/meta setting cannot be silently overridden
      llmCalled = false;
      process.env.AIWORK_ALLOW_LOCAL_LLM = "0";
      enqueueIntelligenceJob(client, { projectId: proj.id, taskId: localTask, jobType: "decision_extract", eventsHash: "h4", debounceMs: 0 });
      const rEnvDeny = await processNextIntelligenceJob(client, { caller: mockCaller, minProviderIntervalMs: 0 });
      assert.equal(rEnvDeny.outcome, "skipped:local_only_no_llm_consent");
      assert.equal(llmCalled, false);

      process.env.AIWORK_ALLOW_LOCAL_LLM = "1";
      setMeta(client, "allow_external_llm", "0");
      enqueueIntelligenceJob(client, { projectId: proj.id, taskId: localTask, jobType: "decision_extract", eventsHash: "h5", debounceMs: 0 });
      const rMetaDeny = await processNextIntelligenceJob(client, { caller: mockCaller, minProviderIntervalMs: 0 });
      assert.equal(rMetaDeny.outcome, "skipped:external_llm_disabled");
      assert.equal(llmCalled, false);

      // Private task remains blocked even when AIWORK_ALLOW_LOCAL_LLM=1
      enqueueIntelligenceJob(client, { projectId: proj.id, taskId: privTask, jobType: "decision_extract", eventsHash: "h6", debounceMs: 0 });
      setMeta(client, "allow_external_llm", "1");
      const rPrivStillBlocked = await processNextIntelligenceJob(client, { caller: mockCaller, minProviderIntervalMs: 0 });
      assert.equal(rPrivStillBlocked.outcome, "skipped:private_task");
      assert.equal(llmCalled, false);
      delete process.env.AIWORK_ALLOW_LOCAL_LLM;
    } finally {
      delete process.env.AIWORK_ALLOW_LOCAL_LLM;
      client.sqlite.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function runWorkerChild(repoDir, scriptBody) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", scriptBody], {
      cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
      env: { ...process.env, AIWORK_REPO_DIR: repoDir },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d.toString()));
    child.stderr.on("data", (d) => (err += d.toString()));
    child.on("error", reject);
    child.on("exit", (code) => resolve({ code, out, err }));
  });
}

test("Phase 2: multi-daemon worker concurrency, lease heartbeat protects slow LLM, and abandoned job recovery", async () => {
  const dir = makeTempProject();
  try {
    const client = openSqlite(dir);
    const proj = ensureProject(client, dir);
    client.sqlite.prepare(`UPDATE projects SET sync_level = 'full' WHERE id = ?`).run(proj.id);
    const taskId = createTask(client, proj.id, "Concurrent daemon test", "manual");
    enqueueIntelligenceJob(client, {
      projectId: proj.id,
      taskId,
      jobType: "decision_extract",
      eventsHash: "conc1",
      debounceMs: 0,
    });
    client.sqlite.close();

    // 1. Two separate daemon processes race to claim the same job: only one wins and runs it
    const raceScript = `
      import { openSqlite } from "@aiwork/db";
      import { processNextIntelligenceJob } from "./dist/intelligence-worker.js";
      const c = openSqlite(process.env.AIWORK_REPO_DIR);
      const res = await processNextIntelligenceJob(c, {
        caller: async () => { await new Promise((r) => setTimeout(r, 80)); return { text: '{"decisions":[]}', tokens: 5, model: "m" }; },
        minProviderIntervalMs: 0,
      });
      c.sqlite.close();
      console.log(JSON.stringify(res));
    `;
    const [w1, w2] = await Promise.all([runWorkerChild(dir, raceScript), runWorkerChild(dir, raceScript)]);
    assert.equal(w1.code, 0, w1.err);
    assert.equal(w2.code, 0, w2.err);
    const r1 = JSON.parse(w1.out.trim().split(/\r?\n/).pop());
    const r2 = JSON.parse(w2.out.trim().split(/\r?\n/).pop());
    const ranCount = [r1, r2].filter((r) => r.ran).length;
    assert.equal(ranCount, 1, `expected exactly 1 daemon to claim job, got r1=${w1.out} r2=${w2.out}`);

    // 2. Slow-but-healthy LLM with heartbeat renewal: second daemon must NOT recover or run concurrently
    const c2 = openSqlite(dir);
    enqueueIntelligenceJob(c2, {
      projectId: proj.id,
      taskId,
      jobType: "decision_extract",
      eventsHash: "slow-healthy",
      debounceMs: 0,
    });
    c2.sqlite.close();

    const slowHealthyScript = `
      import { openSqlite } from "@aiwork/db";
      import { processNextIntelligenceJob } from "./dist/intelligence-worker.js";
      const c = openSqlite(process.env.AIWORK_REPO_DIR);
      const res = await processNextIntelligenceJob(c, {
        leaseMs: 240,
        caller: async () => { await new Promise((r) => setTimeout(r, 700)); return { text: '{"decisions":[]}', tokens: 5, model: "m" }; },
        minProviderIntervalMs: 0,
      });
      c.sqlite.close();
      console.log(JSON.stringify(res));
    `;
    const secondDaemonCheckScript = `
      import { openSqlite, recoverStaleIntelligenceJobs } from "@aiwork/db";
      import { processNextIntelligenceJob } from "./dist/intelligence-worker.js";
      await new Promise((r) => setTimeout(r, 350));
      const c = openSqlite(process.env.AIWORK_REPO_DIR);
      const recovered = recoverStaleIntelligenceJobs(c, 240);
      const res = await processNextIntelligenceJob(c, {
        caller: async () => ({ text: '{"decisions":[]}', tokens: 5, model: "m2" }),
        minProviderIntervalMs: 0,
      });
      c.sqlite.close();
      console.log(JSON.stringify({ recovered, res }));
    `;
    const [slowOut, secOut] = await Promise.all([
      runWorkerChild(dir, slowHealthyScript),
      runWorkerChild(dir, secondDaemonCheckScript),
    ]);
    assert.equal(slowOut.code, 0, slowOut.err);
    assert.equal(secOut.code, 0, secOut.err);
    const slowRes = JSON.parse(slowOut.out.trim().split(/\r?\n/).pop());
    const secRes = JSON.parse(secOut.out.trim().split(/\r?\n/).pop());
    assert.equal(slowRes.outcome, "succeeded");
    assert.equal(secRes.recovered, 0, "healthy slow LLM job must not be treated as stale");
    assert.equal(secRes.res.ran, false, "second daemon must not run healthy job concurrently");

    // 3. Genuinely abandoned job (expired lease) IS recovered and completed by second daemon
    const c3 = openSqlite(dir);
    const abId = enqueueIntelligenceJob(c3, {
      projectId: proj.id,
      taskId,
      jobType: "decision_extract",
      eventsHash: "abandoned-1",
      debounceMs: 0,
    });
    const expiredAt = Date.now() - 1000;
    c3.sqlite
      .prepare(`UPDATE intelligence_jobs SET status = 'running', attempts = 1, lease_owner = 'dead-pid', lease_expires_at = ?, updated_at = ? WHERE id = ?`)
      .run(expiredAt, expiredAt, abId);
    c3.sqlite.close();

    const recoverScript = `
      import { openSqlite, recoverStaleIntelligenceJobs } from "@aiwork/db";
      import { processNextIntelligenceJob } from "./dist/intelligence-worker.js";
      const c = openSqlite(process.env.AIWORK_REPO_DIR);
      const recovered = recoverStaleIntelligenceJobs(c, 240);
      const res = await processNextIntelligenceJob(c, {
        caller: async () => ({ text: '{"decisions":[]}', tokens: 5, model: "m3" }),
        minProviderIntervalMs: 0,
      });
      c.sqlite.close();
      console.log(JSON.stringify({ recovered, res }));
    `;
    const recOut = await runWorkerChild(dir, recoverScript);
    assert.equal(recOut.code, 0, recOut.err);
    const recParsed = JSON.parse(recOut.out.trim().split(/\r?\n/).pop());
    assert.equal(recParsed.recovered, 1);
    assert.equal(recParsed.res.outcome, "succeeded");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
