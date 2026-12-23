import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHmac, randomUUID } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { createDecisionRow, createTask, ensureProject, openSqlite } from "../../../packages/db/dist/index.js";
import { buildPushPayload, pushToCloud } from "../../../packages/sync/dist/index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const envLocalPath = path.resolve(here, "../.env.local");
if (fs.existsSync(envLocalPath)) {
  for (const line of fs.readFileSync(envLocalPath, "utf8").split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq < 0) continue;
    const k = t.slice(0, eq).trim();
    const v = t.slice(eq + 1).trim();
    if (k && v && !process.env[k]) process.env[k] = v;
  }
}

const req = createRequire(path.resolve(here, "../package.json"));
const { default: postgres } = await import(pathToFileURL(req.resolve("postgres")).href);

const BASE_URL = process.env.AIWORK_LIVE_TEST_URL || "http://127.0.0.1:3099";
const appUrl = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_URL || appUrl;
const pepper = process.env.TOKEN_PEPPER || "";

function hashToken(raw) {
  return createHmac("sha256", pepper).update(raw).digest("hex");
}

async function waitForServer(url, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`${url}/api/auth/me`);
      if (r.status === 401 || r.status === 200) return true;
    } catch {
      /* retry */
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

test("Phase 4 live HTTP: API authorization, live sync conflict resolution, and privacy levels", { skip: !appUrl || !pepper }, async () => {
  const ready = await waitForServer(BASE_URL);
  assert.equal(ready, true, `Next.js server not reachable at ${BASE_URL}`);

  const adminSql = postgres(adminUrl, { max: 1, ssl: "require", prepare: false });
  const suffix = randomUUID().slice(0, 8);
  const orgA = `http_org_a_${suffix}`;
  const orgB = `http_org_b_${suffix}`;
  const ownerA = `http_u_owner_${suffix}`;
  const memberA2 = `http_u_mem2_${suffix}`;
  const adminA = `http_u_adm_${suffix}`;
  const userB = `http_u_b_${suffix}`;

  const tokOwner = `tok_owner_${suffix}`;
  const tokMember2 = `tok_mem2_${suffix}`;
  const tokAdmin = `tok_adm_${suffix}`;
  const tokUserB = `tok_b_${suffix}`;

  const projId = `http_proj_${suffix}`;
  const localProjId = `http_proj_loc_${suffix}`;
  const taskId = `http_task_${suffix}`;
  const decId = `http_dec_${suffix}`;
  const jobId = `http_job_${suffix}`;
  const now = Date.now();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aiwork-live-http-"));

  try {
    await adminSql.begin(async (tx) => {
      await tx`
        INSERT INTO users (id, email, name, created_at) VALUES
        (${ownerA}, ${`owner_${suffix}@test.local`}, 'Owner A', ${now}),
        (${memberA2}, ${`mem2_${suffix}@test.local`}, 'Member A2', ${now}),
        (${adminA}, ${`adm_${suffix}@test.local`}, 'Admin A', ${now}),
        (${userB}, ${`userb_${suffix}@test.local`}, 'User B', ${now})
      `;
      await tx`
        INSERT INTO organizations (id, name, slug, plan, created_at) VALUES
        (${orgA}, 'Live Org A', ${orgA}, 'free', ${now}),
        (${orgB}, 'Live Org B', ${orgB}, 'free', ${now})
      `;
      await tx`
        INSERT INTO memberships (org_id, user_id, role, created_at) VALUES
        (${orgA}, ${ownerA}, 'member', ${now}),
        (${orgA}, ${memberA2}, 'member', ${now}),
        (${orgA}, ${adminA}, 'admin', ${now}),
        (${orgB}, ${userB}, 'owner', ${now})
      `;
      await tx`
        INSERT INTO api_tokens (id, token_hash, user_id, org_id, name, created_at) VALUES
        (${`at_1_${suffix}`}, ${hashToken(tokOwner)}, ${ownerA}, ${orgA}, 't1', ${now}),
        (${`at_2_${suffix}`}, ${hashToken(tokMember2)}, ${memberA2}, ${orgA}, 't2', ${now}),
        (${`at_3_${suffix}`}, ${hashToken(tokAdmin)}, ${adminA}, ${orgA}, 't3', ${now}),
        (${`at_4_${suffix}`}, ${hashToken(tokUserB)}, ${userB}, ${orgB}, 't4', ${now})
      `;

      await tx`SELECT set_config('app.org_id', ${orgA}, true)`;
      await tx`
        INSERT INTO projects (id, org_id, owner_user_id, created_by, name, root_path, sync_level, created_at, updated_at) VALUES
        (${projId}, ${orgA}, ${ownerA}, ${ownerA}, 'Live Proj', '/tmp/live', 'full', ${now}, ${now}),
        (${localProjId}, ${orgA}, ${ownerA}, ${ownerA}, 'Local Only Proj', '/tmp/loc', 'local_only', ${now}, ${now})
      `;
      await tx`
        INSERT INTO tasks (id, org_id, project_id, created_by_user_id, title, status, source, created_at, updated_at)
        VALUES (${taskId}, ${orgA}, ${projId}, ${ownerA}, 'Live Task', 'open', 'manual', ${now}, ${now})
      `;
      await tx`
        INSERT INTO decisions (id, org_id, project_id, task_id, kind, text, status, verdict, review_status, author_user_id, created_at, updated_at)
        VALUES (${decId}, ${orgA}, ${projId}, ${taskId}, 'decision', 'Use Postgres RLS', 'proposed', 'supported', 'unreviewed', ${ownerA}, ${now}, ${now})
      `;
      await tx`
        INSERT INTO intelligence_jobs (id, org_id, project_id, task_id, job_type, events_hash, dedupe_key, status, attempts, max_attempts, debounce_until, next_run_at, last_error, created_at, updated_at)
        VALUES (${jobId}, ${orgA}, ${projId}, ${taskId}, 'decision_extract', 'h1', 'dk1', 'failed', 2, 4, ${now}, ${now}, '503 timeout', ${now}, ${now})
      `;
    });

    // 1. API Authz on /api/tasks/[id]/intelligence & /api/decisions/[id]
    // Unauthenticated -> 401
    const rUnauthGet = await fetch(`${BASE_URL}/api/tasks/${taskId}/intelligence`);
    assert.equal(rUnauthGet.status, 401);
    const rUnauthPost = await fetch(`${BASE_URL}/api/tasks/${taskId}/intelligence`, {
      method: "POST",
      headers: { origin: BASE_URL },
    });
    assert.equal(rUnauthPost.status, 401);

    // Cross-org user -> 404 (RLS hides task)
    const rCross = await fetch(`${BASE_URL}/api/tasks/${taskId}/intelligence`, {
      method: "POST",
      headers: { authorization: `Bearer ${tokUserB}` },
    });
    assert.equal(rCross.status, 404);

    // Unauthorized org member -> 403
    const rMem2Retry = await fetch(`${BASE_URL}/api/tasks/${taskId}/intelligence`, {
      method: "POST",
      headers: { authorization: `Bearer ${tokMember2}` },
    });
    assert.equal(rMem2Retry.status, 403);

    const rMem2Dec = await fetch(`${BASE_URL}/api/decisions/${decId}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${tokMember2}`, "content-type": "application/json" },
      body: JSON.stringify({ action: "confirm" }),
    });
    assert.equal(rMem2Dec.status, 403);

    // Authorized task owner -> 200 (requeues failed job & accepts decision)
    const rOwnerRetry = await fetch(`${BASE_URL}/api/tasks/${taskId}/intelligence`, {
      method: "POST",
      headers: { authorization: `Bearer ${tokOwner}` },
    });
    assert.equal(rOwnerRetry.status, 200);
    const ownerRetryJson = await rOwnerRetry.json();
    assert.equal(ownerRetryJson.ok, true);
    assert.equal(ownerRetryJson.requeuedCount, 1);

    const rOwnerDec = await fetch(`${BASE_URL}/api/decisions/${decId}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${tokOwner}`, "content-type": "application/json" },
      body: JSON.stringify({ action: "confirm" }),
    });
    assert.equal(rOwnerDec.status, 200);
    const ownerDecJson = await rOwnerDec.json();
    assert.equal(ownerDecJson.decision.review_status, "accepted");

    // Authorized org admin -> 200 on another member's task
    const rAdmGet = await fetch(`${BASE_URL}/api/tasks/${taskId}/intelligence`, {
      headers: { authorization: `Bearer ${tokAdmin}` },
    });
    assert.equal(rAdmGet.status, 200);
    const admJson = await rAdmGet.json();
    assert.equal(admJson.jobs[0].status, "pending");

    // 2. Live sync: local_only rejected (403)
    const locPush = await pushToCloud(BASE_URL, tokOwner, {
      project: { id: localProjId, name: "Local Only", rootPath: "/tmp/loc" },
      tasks: [],
      agentRuns: [],
      events: [],
      checkpoints: [],
      since: null,
    });
    assert.equal(locPush.ok, false);
    assert.equal(locPush.status, 403);

    // 3. Live sync conflict & concurrency: push stale unreviewed decision concurrently twice
    const client = openSqlite(tmpDir);
    try {
      const p = ensureProject(client, tmpDir);
      const tLocal = createTask(client, p.id, "Synced task", "manual");
      const privLocal = createTask(client, p.id, "Private local task", "manual");
      client.sqlite.prepare(`UPDATE tasks SET is_private = 1 WHERE id = ?`).run(privLocal);
      createDecisionRow(client, {
        id: decId,
        projectId: p.id,
        taskId: taskId,
        text: "Stale unreviewed overwrite",
        status: "proposed",
        verdict: "pending",
        reviewStatus: "unreviewed",
      });
      createDecisionRow(client, {
        projectId: p.id,
        taskId: privLocal,
        text: "Private secret decision",
        verdict: "supported",
      });

      const payload = buildPushPayload(client, p.id, null);
      // Private task & decision excluded from outgoing payload
      assert.equal(payload.tasks.some((t) => t.id === privLocal), false);

      // Concurrent duplicate pushes of stale unreviewed decision
      const pushBody = {
        ...payload,
        project: { id: projId, name: "Live Proj", rootPath: "/tmp/live" },
        tasks: [],
        decisions: [
          {
            id: decId,
            project_id: projId,
            task_id: taskId,
            kind: "decision",
            text: "Stale unreviewed overwrite",
            status: "proposed",
            review_status: "unreviewed",
            confidence: 0.4,
            verified: 0,
            verdict: "pending",
            source_event_ids_json: "[]",
            created_at: now,
            updated_at: now + 5000,
          },
        ],
      };
      const [p1, p2] = await Promise.all([
        pushToCloud(BASE_URL, tokOwner, pushBody),
        pushToCloud(BASE_URL, tokOwner, pushBody),
      ]);
      assert.equal(p1.ok, true);
      assert.equal(p2.ok, true);

      // Verify Postgres still has review_status='accepted' and verdict='supported'
      const checkDec = await adminSql.begin(async (tx) => {
        await tx`SELECT set_config('app.org_id', ${orgA}, true)`;
        return tx`SELECT review_status, verdict FROM decisions WHERE id = ${decId}`;
      });
      assert.equal(checkDec[0].review_status, "accepted");
      assert.equal(checkDec[0].verdict, "supported");
      void tLocal;
    } finally {
      client.sqlite.close();
    }
  } finally {
    await adminSql.begin(async (tx) => {
      await tx`SELECT set_config('app.org_id', ${orgA}, true)`;
      await tx`DELETE FROM task_intelligence_status WHERE org_id = ${orgA}`.catch(() => {});
      await tx`DELETE FROM intelligence_jobs WHERE org_id = ${orgA}`.catch(() => {});
      await tx`DELETE FROM task_summaries WHERE org_id = ${orgA}`.catch(() => {});
      await tx`DELETE FROM decisions WHERE org_id = ${orgA}`.catch(() => {});
      await tx`DELETE FROM tasks WHERE org_id = ${orgA}`.catch(() => {});
      await tx`DELETE FROM projects WHERE org_id = ${orgA}`.catch(() => {});
      await tx`DELETE FROM api_tokens WHERE org_id IN (${orgA}, ${orgB})`.catch(() => {});
      await tx`DELETE FROM memberships WHERE org_id IN (${orgA}, ${orgB})`.catch(() => {});
      await tx`DELETE FROM organizations WHERE id IN (${orgA}, ${orgB})`.catch(() => {});
      await tx`DELETE FROM users WHERE id IN (${ownerA}, ${memberA2}, ${adminA}, ${userB})`.catch(() => {});
    });
    await adminSql.end();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
