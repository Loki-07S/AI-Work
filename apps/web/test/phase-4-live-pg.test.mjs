import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { can } from "@aiwork/authz";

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

const appUrl = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_URL || process.env.MIGRATION_DATABASE_URL || appUrl;

test("Phase 4 live Postgres: RLS & FORCE ROW LEVEL SECURITY isolate orgs under aiwork_app role", { skip: !appUrl || !adminUrl }, async () => {
  const adminSql = postgres(adminUrl, { max: 1, ssl: "require", prepare: false });
  const appSql = postgres(appUrl, { max: 1, ssl: "require", prepare: false });

  const suffix = randomUUID().slice(0, 8);
  const orgA = `rls_org_a_${suffix}`;
  const orgB = `rls_org_b_${suffix}`;
  const projA = `rls_proj_a_${suffix}`;
  const taskA = `rls_task_a_${suffix}`;
  const decA = `rls_dec_a_${suffix}`;
  const jobA = `rls_job_a_${suffix}`;
  const now = Date.now();

  try {
    // 1. Verify RLS + FORCE RLS flags on all intelligence tables and task_summaries.org_id column
    const sumCols = await adminSql`
      SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'task_summaries' AND column_name = 'org_id'
    `;
    assert.equal(sumCols.length, 1, "task_summaries must have org_id column");
    const nullOrgSummaries = await adminSql`SELECT COUNT(*)::int AS cnt FROM task_summaries WHERE org_id IS NULL`;
    assert.equal(nullOrgSummaries[0].cnt, 0, "existing task_summaries must not have NULL org_id");

    const rlsMeta = await adminSql`
      SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relname IN ('decisions', 'task_summaries', 'intelligence_jobs', 'task_intelligence_status')
      ORDER BY c.relname
    `;
    assert.equal(rlsMeta.length, 4);
    for (const r of rlsMeta) {
      assert.equal(r.relrowsecurity, true, `${r.relname} must have relrowsecurity=true`);
      assert.equal(r.relforcerowsecurity, true, `${r.relname} must have relforcerowsecurity=true`);
    }

    // Verify app role does NOT bypass RLS
    const roleCheck = await appSql`SELECT current_user AS u, rolbypassrls FROM pg_roles WHERE rolname = current_user`;
    assert.equal(roleCheck[0].rolbypassrls, false, `app role ${roleCheck[0].u} must have rolbypassrls=false`);

    // 2. Seed Org A & Org B data using admin with tenant context
    await adminSql.begin(async (tx) => {
      await tx`INSERT INTO organizations (id, name, slug, plan, created_at) VALUES (${orgA}, 'Org A', ${orgA}, 'free', ${now}), (${orgB}, 'Org B', ${orgB}, 'free', ${now})`;
      await tx`SELECT set_config('app.org_id', ${orgA}, true)`;
      await tx`INSERT INTO projects (id, org_id, name, root_path, sync_level, created_at, updated_at) VALUES (${projA}, ${orgA}, 'Proj A', '/tmp/a', 'full', ${now}, ${now})`;
      await tx`INSERT INTO tasks (id, org_id, project_id, title, status, source, created_at, updated_at) VALUES (${taskA}, ${orgA}, ${projA}, 'Task A', 'open', 'manual', ${now}, ${now})`;
      await tx`INSERT INTO decisions (id, org_id, project_id, task_id, kind, text, status, verdict, review_status, created_at, updated_at) VALUES (${decA}, ${orgA}, ${projA}, ${taskA}, 'decision', 'Decision A', 'proposed', 'supported', 'unreviewed', ${now}, ${now})`;
      await tx`INSERT INTO task_summaries (task_id, org_id, project_id, events_hash, summary_text, cited_event_ids_json, outcome_status, created_at, updated_at) VALUES (${taskA}, ${orgA}, ${projA}, 'h1', 'Summary A', '[]', 'completed', ${now}, ${now})`;
      await tx`INSERT INTO intelligence_jobs (id, org_id, project_id, task_id, job_type, events_hash, dedupe_key, status, attempts, max_attempts, debounce_until, next_run_at, created_at, updated_at) VALUES (${jobA}, ${orgA}, ${projA}, ${taskA}, 'decision_extract', 'h1', 'dk1', 'failed', 1, 4, ${now}, ${now}, ${now}, ${now})`;
      await tx`INSERT INTO task_intelligence_status (task_id, org_id, project_id, status, updated_at) VALUES (${taskA}, ${orgA}, ${projA}, 'failed', ${now})`;
    });

    // 3. Missing tenant context under aiwork_app -> 0 rows & writes rejected (including task_summaries)
    const noCtxRows = await appSql`SELECT id FROM decisions WHERE id = ${decA}`;
    assert.equal(noCtxRows.length, 0);
    const noCtxSum = await appSql`SELECT task_id FROM task_summaries WHERE task_id = ${taskA}`;
    assert.equal(noCtxSum.length, 0);
    await assert.rejects(
      () =>
        appSql`INSERT INTO task_summaries (task_id, org_id, project_id, events_hash, summary_text, cited_event_ids_json, created_at) VALUES (${`bad_s_${suffix}`}, ${orgA}, ${projA}, 'h', '', '[]', ${now})`,
      /row-level security/i
    );
    await assert.rejects(
      () =>
        appSql`INSERT INTO intelligence_jobs (id, org_id, project_id, task_id, job_type, events_hash, dedupe_key, status, attempts, max_attempts, debounce_until, next_run_at, created_at, updated_at) VALUES (${`bad_${suffix}`}, ${orgA}, ${projA}, ${taskA}, 'outcome_update', 'h2', 'dk2', 'pending', 0, 4, ${now}, ${now}, ${now}, ${now})`,
      /row-level security/i
    );

    // 4. Cross-org context (Org B) under aiwork_app -> cannot read, update, delete, or insert Org A rows
    await appSql.begin(async (tx) => {
      await tx`SELECT set_config('app.org_id', ${orgB}, true)`;
      assert.equal((await tx`SELECT id FROM decisions WHERE id = ${decA}`).length, 0);
      assert.equal((await tx`SELECT task_id FROM task_summaries WHERE task_id = ${taskA}`).length, 0);
      assert.equal((await tx`SELECT id FROM intelligence_jobs WHERE id = ${jobA}`).length, 0);
      assert.equal((await tx`SELECT task_id FROM task_intelligence_status WHERE task_id = ${taskA}`).length, 0);

      const upd = await tx`UPDATE decisions SET text = 'Hijacked' WHERE id = ${decA} RETURNING id`;
      assert.equal(upd.length, 0);
      const del = await tx`DELETE FROM intelligence_jobs WHERE id = ${jobA} RETURNING id`;
      assert.equal(del.length, 0);
    });

    await assert.rejects(
      () =>
        appSql.begin(async (tx) => {
          await tx`SELECT set_config('app.org_id', ${orgB}, true)`;
          await tx`INSERT INTO task_intelligence_status (task_id, org_id, project_id, status, updated_at) VALUES (${`bad_t_${suffix}`}, ${orgA}, ${projA}, 'idle', ${now})`;
        }),
      /row-level security/i
    );

    // 5. Same-org context (Org A) under aiwork_app -> reads & updates succeed
    await appSql.begin(async (tx) => {
      await tx`SELECT set_config('app.org_id', ${orgA}, true)`;
      assert.equal((await tx`SELECT id FROM decisions WHERE id = ${decA}`).length, 1);
      assert.equal((await tx`SELECT task_id FROM task_summaries WHERE task_id = ${taskA}`).length, 1);
      assert.equal((await tx`SELECT id FROM intelligence_jobs WHERE id = ${jobA}`).length, 1);
      assert.equal((await tx`SELECT task_id FROM task_intelligence_status WHERE task_id = ${taskA}`).length, 1);
    });
  } finally {
    await adminSql.begin(async (tx) => {
      await tx`SELECT set_config('app.org_id', ${orgA}, true)`;
      await tx`DELETE FROM task_intelligence_status WHERE task_id = ${taskA}`.catch(() => {});
      await tx`DELETE FROM intelligence_jobs WHERE id = ${jobA}`.catch(() => {});
      await tx`DELETE FROM task_summaries WHERE task_id = ${taskA}`.catch(() => {});
      await tx`DELETE FROM decisions WHERE id = ${decA}`.catch(() => {});
      await tx`DELETE FROM tasks WHERE id = ${taskA}`.catch(() => {});
      await tx`DELETE FROM projects WHERE id = ${projA}`.catch(() => {});
      await tx`DELETE FROM organizations WHERE id IN (${orgA}, ${orgB})`.catch(() => {});
    });
    await appSql.end();
    await adminSql.end();
  }
});

test("Phase 4 RBAC: dedicated intelligence:retry and decision:review/edit permissions", () => {
  // Task owner (member on own task) -> allowed
  assert.equal(can("member", "intelligence:retry_own", { actorUserId: "u1", resourceOwnerUserId: "u1" }), true);
  assert.equal(can("member", "decision:review_own", { actorUserId: "u1", resourceOwnerUserId: "u1" }), true);
  assert.equal(can("member", "decision:edit_own", { actorUserId: "u1", resourceOwnerUserId: "u1" }), true);

  // Unauthorized org member (member on another member's task) -> denied
  assert.equal(can("member", "intelligence:retry_any"), false);
  assert.equal(can("member", "intelligence:retry_own", { actorUserId: "u2", resourceOwnerUserId: "u1" }), false);
  assert.equal(can("member", "decision:review_any"), false);
  assert.equal(can("member", "decision:review_own", { actorUserId: "u2", resourceOwnerUserId: "u1" }), false);
  assert.equal(can("member", "decision:edit_any"), false);
  assert.equal(can("member", "decision:edit_own", { actorUserId: "u2", resourceOwnerUserId: "u1" }), false);

  // Org admin -> allowed on any task in org
  assert.equal(can("admin", "intelligence:retry_any"), true);
  assert.equal(can("admin", "decision:review_any"), true);
  assert.equal(can("admin", "decision:edit_any"), true);
});
