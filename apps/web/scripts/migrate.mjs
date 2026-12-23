/**
 * Standalone idempotent migration & backfill script for AIWork Cloud (Supabase Postgres).
 * Run manually: pnpm db:migrate   (or: node apps/web/scripts/migrate.mjs)
 * Never called inside HTTP request handlers.
 */
import { readFileSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";

const __dirname = dirname(fileURLToPath(import.meta.url));
const envPath = resolve(__dirname, "../.env.local");
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, "utf8").split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const i = t.indexOf("=");
    if (i < 0) continue;
    const k = t.slice(0, i).trim();
    const v = t.slice(i + 1).trim();
    if (k && v && !process.env[k]) process.env[k] = v;
  }
}

const dbUrl =
  process.env.DATABASE_ADMIN_URL ||
  process.env.MIGRATION_DATABASE_URL ||
  process.env.DATABASE_URL;
if (!dbUrl) {
  console.error("ERROR: DATABASE_ADMIN_URL (or DATABASE_URL) is not set.");
  process.exit(1);
}

const req = createRequire(resolve(__dirname, "../package.json"));
const { default: postgres } = await import(pathToFileURL(req.resolve("postgres")).href);
const sql = postgres(dbUrl, { max: 1, ssl: "require" });

function slugify(input) {
  return (
    input
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "workspace"
  );
}

try {
  const counts = {
    orgsCreated: 0,
    membershipsMigrated: 0,
    projectsBackfilled: 0,
    remotesBackfilled: 0,
    tasksBackfilled: 0,
    runsBackfilled: 0,
    eventsBackfilled: 0,
    checkpointsBackfilled: 0,
    tasksAttributed: 0,
    runsAttributed: 0,
    eventsAttributed: 0,
    checkpointsAttributed: 0,
  };

  await sql.begin(async (tx) => {
    // 1. Users (mark password_hash deprecated, add email_verified_at, display_name, avatar_url)
    await tx`CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, password_hash TEXT, name TEXT, display_name TEXT, avatar_url TEXT, github_id TEXT UNIQUE, email_verified_at BIGINT, created_at BIGINT NOT NULL)`;
    await tx`ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified_at BIGINT`;
    await tx`ALTER TABLE users ADD COLUMN IF NOT EXISTS display_name TEXT`;
    await tx`ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_url TEXT`;
    await tx`ALTER TABLE users ADD COLUMN IF NOT EXISTS timezone TEXT NOT NULL DEFAULT 'UTC'`;
    await tx`ALTER TABLE users ADD COLUMN IF NOT EXISTS theme TEXT NOT NULL DEFAULT 'system'`;
    await tx`ALTER TABLE users ADD COLUMN IF NOT EXISTS show_all_events BOOLEAN NOT NULL DEFAULT false`;
    await tx`ALTER TABLE users ADD COLUMN IF NOT EXISTS private_by_default BOOLEAN NOT NULL DEFAULT false`;
    await tx`ALTER TABLE users ADD COLUMN IF NOT EXISTS deleted_at BIGINT`;
    await tx`COMMENT ON COLUMN users.password_hash IS 'DEPRECATED: password auth removed; kept only for legacy schema compatibility'`.catch(() => undefined);

    // 2. Organizations
    await tx`CREATE TABLE IF NOT EXISTS organizations (id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT UNIQUE, created_by TEXT, stripe_customer_id TEXT, plan TEXT NOT NULL DEFAULT 'free', created_at BIGINT NOT NULL, deleted_at BIGINT)`;
    await tx`ALTER TABLE organizations ADD COLUMN IF NOT EXISTS slug TEXT`;
    await tx`ALTER TABLE organizations ADD COLUMN IF NOT EXISTS created_by TEXT`;
    await tx`ALTER TABLE organizations ADD COLUMN IF NOT EXISTS deleted_at BIGINT`;
    await tx`CREATE UNIQUE INDEX IF NOT EXISTS organizations_slug_uniq ON organizations(slug) WHERE slug IS NOT NULL`;

    // 3. Memberships (replaces org_members)
    await tx`CREATE TABLE IF NOT EXISTS memberships (org_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL, created_at BIGINT NOT NULL, UNIQUE (org_id, user_id))`;
    await tx`CREATE INDEX IF NOT EXISTS memberships_user_idx ON memberships(user_id)`;

    // 4. Invites, Magic Links, API Tokens, Devices, Device Codes, Audit Log
    await tx`CREATE TABLE IF NOT EXISTS invites (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, email TEXT NOT NULL, role TEXT NOT NULL, token_hash TEXT UNIQUE NOT NULL, invited_by TEXT NOT NULL, expires_at BIGINT NOT NULL, accepted_at BIGINT, revoked_at BIGINT, created_at BIGINT NOT NULL)`;
    await tx`CREATE INDEX IF NOT EXISTS invites_org_idx ON invites(org_id)`;
    await tx`CREATE TABLE IF NOT EXISTS magic_links (token_hash TEXT PRIMARY KEY, email TEXT NOT NULL, expires_at BIGINT NOT NULL, used_at BIGINT, created_at BIGINT NOT NULL)`;
    await tx`CREATE TABLE IF NOT EXISTS api_tokens (id TEXT PRIMARY KEY, token_hash TEXT UNIQUE NOT NULL, user_id TEXT NOT NULL, org_id TEXT NOT NULL, name TEXT NOT NULL, last_used_at BIGINT, created_at BIGINT NOT NULL, revoked_at BIGINT)`;
    await tx`CREATE INDEX IF NOT EXISTS api_tokens_user_org_idx ON api_tokens(user_id, org_id)`;
    await tx`CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, user_id TEXT NOT NULL, name TEXT NOT NULL, os TEXT, token_id TEXT NOT NULL, last_seen_at BIGINT, revoked_at BIGINT, created_at BIGINT NOT NULL)`;
    await tx`CREATE INDEX IF NOT EXISTS devices_org_user_idx ON devices(org_id, user_id)`;
    await tx`CREATE INDEX IF NOT EXISTS devices_token_idx ON devices(token_id)`;
    await tx`CREATE TABLE IF NOT EXISTS device_codes (device_code_hash TEXT PRIMARY KEY, user_code TEXT UNIQUE NOT NULL, status TEXT NOT NULL, user_id TEXT, org_id TEXT, device_name TEXT, device_os TEXT, last_polled_at BIGINT, expires_at BIGINT NOT NULL, created_at BIGINT NOT NULL)`;
    await tx`ALTER TABLE device_codes ADD COLUMN IF NOT EXISTS device_name TEXT`;
    await tx`ALTER TABLE device_codes ADD COLUMN IF NOT EXISTS device_os TEXT`;
    await tx`CREATE TABLE IF NOT EXISTS audit_log (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, actor_user_id TEXT, action TEXT NOT NULL, target_type TEXT, target_id TEXT, metadata_json TEXT, ip TEXT, created_at BIGINT NOT NULL)`;
    await tx`CREATE INDEX IF NOT EXISTS audit_log_org_ts_idx ON audit_log(org_id, created_at DESC)`;

    // 5. Recreate sessions with token_hash (invalidating all legacy plaintext sessions once)
    const hasPlainSession = await tx`
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'sessions' AND column_name = 'token'
      LIMIT 1
    `;
    if (hasPlainSession.length > 0) {
      await tx`DROP TABLE sessions`;
    }
    await tx`CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, active_org_id TEXT, created_at BIGINT NOT NULL, last_seen_at BIGINT NOT NULL, expires_at BIGINT NOT NULL, revoked_at BIGINT, user_agent TEXT, ip TEXT)`;
    await tx`CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(user_id)`;

    // 6. Tenant tables: ensure org_id + attribution + team-space columns exist
    // Existing projects keep full content (DEFAULT 'full' on ADD COLUMN), then new projects default to 'metadata_only'
    await tx`ALTER TABLE projects ADD COLUMN IF NOT EXISTS org_id TEXT`;
    await tx`ALTER TABLE projects ADD COLUMN IF NOT EXISTS git_remote TEXT`;
    await tx`ALTER TABLE projects ADD COLUMN IF NOT EXISTS sync_level TEXT NOT NULL DEFAULT 'full'`;
    await tx`ALTER TABLE projects ALTER COLUMN sync_level SET DEFAULT 'metadata_only'`;
    await tx`ALTER TABLE projects ADD COLUMN IF NOT EXISTS default_branch TEXT`;
    await tx`ALTER TABLE projects ADD COLUMN IF NOT EXISTS archived_at BIGINT`;
    await tx`ALTER TABLE projects ADD COLUMN IF NOT EXISTS created_by TEXT`;

    await tx`CREATE TABLE IF NOT EXISTS project_remotes (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, project_id TEXT NOT NULL, remote_normalized TEXT NOT NULL, created_at BIGINT NOT NULL, UNIQUE (org_id, remote_normalized))`;
    await tx`CREATE INDEX IF NOT EXISTS project_remotes_proj_idx ON project_remotes(project_id)`;

    await tx`ALTER TABLE tasks ADD COLUMN IF NOT EXISTS org_id TEXT`;
    await tx`ALTER TABLE tasks ADD COLUMN IF NOT EXISTS created_by_user_id TEXT`;
    await tx`ALTER TABLE tasks ADD COLUMN IF NOT EXISTS title_source TEXT NOT NULL DEFAULT 'prompt'`;
    await tx`ALTER TABLE tasks ADD COLUMN IF NOT EXISTS deleted_at BIGINT`;

    await tx`ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS org_id TEXT`;
    await tx`ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS user_id TEXT`;
    await tx`ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS device_id TEXT`;
    await tx`ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS agent_model TEXT`;
    await tx`ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS git_branch TEXT`;
    await tx`ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS start_head_sha TEXT`;

    await tx`ALTER TABLE events ADD COLUMN IF NOT EXISTS org_id TEXT`;
    await tx`ALTER TABLE events ADD COLUMN IF NOT EXISTS user_id TEXT`;
    await tx`ALTER TABLE events ADD COLUMN IF NOT EXISTS redactions INTEGER NOT NULL DEFAULT 0`;
    await tx`ALTER TABLE events ADD COLUMN IF NOT EXISTS redaction_version INTEGER NOT NULL DEFAULT 1`;
    await tx`ALTER TABLE events ADD COLUMN IF NOT EXISTS search_tsv tsvector`;

    await tx`ALTER TABLE checkpoints ADD COLUMN IF NOT EXISTS org_id TEXT`;
    await tx`ALTER TABLE checkpoints ADD COLUMN IF NOT EXISTS user_id TEXT`;
    await tx`ALTER TABLE checkpoints ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'commit'`;
    await tx`ALTER TABLE checkpoints ADD COLUMN IF NOT EXISTS snapshot_ref TEXT`;
    await tx`ALTER TABLE checkpoints ADD COLUMN IF NOT EXISTS tree_hash TEXT`;
    await tx`ALTER TABLE checkpoints ADD COLUMN IF NOT EXISTS run_id TEXT`;
    await tx`ALTER TABLE checkpoints ADD COLUMN IF NOT EXISTS event_seq BIGINT`;
    await tx`ALTER TABLE checkpoints ADD COLUMN IF NOT EXISTS trigger TEXT`;
    await tx`ALTER TABLE checkpoints ADD COLUMN IF NOT EXISTS stats_json TEXT`;
    await tx`ALTER TABLE checkpoints ADD COLUMN IF NOT EXISTS skipped_json TEXT`;
    await tx`CREATE TABLE IF NOT EXISTS task_summaries (task_id TEXT PRIMARY KEY, org_id TEXT NOT NULL, project_id TEXT, events_hash TEXT NOT NULL, summary_text TEXT NOT NULL, cited_event_ids_json TEXT NOT NULL, model TEXT, prompt_version TEXT, next_steps_json TEXT, outcome_status TEXT, created_at BIGINT NOT NULL, updated_at BIGINT)`;
    await tx`ALTER TABLE task_summaries ADD COLUMN IF NOT EXISTS org_id TEXT`;
    await tx`ALTER TABLE task_summaries ADD COLUMN IF NOT EXISTS project_id TEXT`;
    await tx`ALTER TABLE task_summaries ADD COLUMN IF NOT EXISTS prompt_version TEXT`;
    await tx`ALTER TABLE task_summaries ADD COLUMN IF NOT EXISTS next_steps_json TEXT`;
    await tx`ALTER TABLE task_summaries ADD COLUMN IF NOT EXISTS outcome_status TEXT`;
    await tx`ALTER TABLE task_summaries ADD COLUMN IF NOT EXISTS updated_at BIGINT`;

    await tx`CREATE TABLE IF NOT EXISTS decisions (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'decision',
      text TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'proposed',
      confidence DOUBLE PRECISION NOT NULL DEFAULT 0.5,
      verified BOOLEAN NOT NULL DEFAULT false,
      verdict TEXT NOT NULL DEFAULT 'pending',
      source_event_ids_json TEXT NOT NULL DEFAULT '[]',
      evidence_json TEXT,
      author_user_id TEXT,
      task_events_hash TEXT,
      category TEXT,
      rationale TEXT,
      rationale_type TEXT,
      review_status TEXT NOT NULL DEFAULT 'unreviewed',
      prompt_version TEXT,
      superseded_by TEXT,
      superseded_at BIGINT,
      created_at BIGINT NOT NULL,
      updated_at BIGINT NOT NULL
    )`;
    await tx`ALTER TABLE decisions ADD COLUMN IF NOT EXISTS verdict TEXT NOT NULL DEFAULT 'pending'`;
    await tx`ALTER TABLE decisions ADD COLUMN IF NOT EXISTS category TEXT`;
    await tx`ALTER TABLE decisions ADD COLUMN IF NOT EXISTS rationale TEXT`;
    await tx`ALTER TABLE decisions ADD COLUMN IF NOT EXISTS rationale_type TEXT`;
    await tx`ALTER TABLE decisions ADD COLUMN IF NOT EXISTS review_status TEXT NOT NULL DEFAULT 'unreviewed'`;
    await tx`ALTER TABLE decisions ADD COLUMN IF NOT EXISTS prompt_version TEXT`;
    await tx`ALTER TABLE decisions ADD COLUMN IF NOT EXISTS superseded_by TEXT`;
    await tx`ALTER TABLE decisions ADD COLUMN IF NOT EXISTS superseded_at BIGINT`;
    await tx`CREATE INDEX IF NOT EXISTS decisions_org_task_idx ON decisions(org_id, task_id)`;
    await tx`CREATE INDEX IF NOT EXISTS decisions_superseded_idx ON decisions(org_id, superseded_by) WHERE superseded_by IS NOT NULL`;

    await tx`CREATE TABLE IF NOT EXISTS intelligence_jobs (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      job_type TEXT NOT NULL,
      events_hash TEXT NOT NULL,
      dedupe_key TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 4,
      debounce_until BIGINT NOT NULL,
      next_run_at BIGINT NOT NULL,
      model TEXT,
      provider TEXT,
      prompt_version TEXT,
      tokens_used INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      lease_owner TEXT,
      lease_expires_at BIGINT,
      created_at BIGINT NOT NULL,
      updated_at BIGINT NOT NULL,
      completed_at BIGINT
    )`;
    await tx`CREATE UNIQUE INDEX IF NOT EXISTS intelligence_jobs_dedupe_uniq ON intelligence_jobs(org_id, task_id, job_type, events_hash)`;
    await tx`CREATE INDEX IF NOT EXISTS intelligence_jobs_org_next_idx ON intelligence_jobs(org_id, status, next_run_at, debounce_until)`;

    await tx`CREATE TABLE IF NOT EXISTS task_intelligence_status (
      task_id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'idle',
      last_events_hash TEXT,
      last_processed_event_ts BIGINT,
      last_processed_event_id TEXT,
      last_model TEXT,
      last_prompt_version TEXT,
      last_updated_at BIGINT,
      last_error TEXT,
      pending_jobs_count INTEGER NOT NULL DEFAULT 0,
      updated_at BIGINT NOT NULL
    )`;
    await tx`CREATE INDEX IF NOT EXISTS task_intelligence_status_org_proj_idx ON task_intelligence_status(org_id, project_id)`;

    // 7. Backfill org_members -> memberships
    const hasOrgMembers = await tx`
      SELECT 1 FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = 'org_members'
      LIMIT 1
    `;
    if (hasOrgMembers.length > 0) {
      const moved = await tx`
        INSERT INTO memberships (org_id, user_id, role, created_at)
        SELECT om.org_id, om.user_id,
               CASE WHEN om.role IN ('owner','admin','member') THEN om.role ELSE 'member' END,
               ${Date.now()}
        FROM org_members om
        ON CONFLICT (org_id, user_id) DO NOTHING
      `;
      counts.membershipsMigrated += moved.count ?? 0;
    }

    // 8. Backfill missing slugs on existing organizations
    const orgsNoSlug = await tx`SELECT id, name FROM organizations WHERE slug IS NULL`;
    for (const o of orgsNoSlug) {
      const slug = `${slugify(o.name)}-${String(o.id).slice(0, 6).toLowerCase()}`;
      await tx`UPDATE organizations SET slug = ${slug} WHERE id = ${o.id} AND slug IS NULL`;
    }

    // 9. Backfill personal workspace for each existing user without an org membership
    const users = await tx`SELECT id, email, name, created_at FROM users`;
    for (const u of users) {
      const existingM = await tx`SELECT org_id FROM memberships WHERE user_id = ${u.id} LIMIT 1`;
      let orgId = existingM[0]?.org_id;
      if (!orgId) {
        orgId = randomUUID();
        const label = (u.name && String(u.name).trim()) || String(u.email).split("@")[0];
        const orgName = `${label}'s workspace`;
        const slug = `${slugify(label)}-${orgId.slice(0, 6)}`;
        const ts = Number(u.created_at) || Date.now();
        await tx`
          INSERT INTO organizations (id, name, slug, created_by, plan, created_at)
          VALUES (${orgId}, ${orgName}, ${slug}, ${u.id}, 'free', ${ts})
        `;
        await tx`
          INSERT INTO memberships (org_id, user_id, role, created_at)
          VALUES (${orgId}, ${u.id}, 'owner', ${ts})
          ON CONFLICT (org_id, user_id) DO NOTHING
        `;
        counts.orgsCreated++;
      }

      // Backfill projects owned by this user that lack org_id
      const pRes = await tx`
        UPDATE projects SET org_id = ${orgId}
        WHERE owner_user_id = ${u.id} AND org_id IS NULL
      `;
      counts.projectsBackfilled += pRes.count ?? 0;
    }

    // 10. Cascade project.org_id to tasks, agent_runs, events, checkpoints
    const tRes = await tx`
      UPDATE tasks t SET org_id = p.org_id
      FROM projects p
      WHERE t.project_id = p.id AND t.org_id IS NULL AND p.org_id IS NOT NULL
    `;
    counts.tasksBackfilled += tRes.count ?? 0;

    const rRes = await tx`
      UPDATE agent_runs r SET org_id = p.org_id
      FROM projects p
      WHERE r.project_id = p.id AND r.org_id IS NULL AND p.org_id IS NOT NULL
    `;
    counts.runsBackfilled += rRes.count ?? 0;

    const eRes = await tx`
      UPDATE events e SET org_id = p.org_id
      FROM projects p
      WHERE e.project_id = p.id AND e.org_id IS NULL AND p.org_id IS NOT NULL
    `;
    counts.eventsBackfilled += eRes.count ?? 0;

    const cRes = await tx`
      UPDATE checkpoints c SET org_id = p.org_id
      FROM projects p
      WHERE c.project_id = p.id AND c.org_id IS NULL AND p.org_id IS NOT NULL
    `;
    counts.checkpointsBackfilled += cRes.count ?? 0;

    // 11. Attribution & project_remotes backfill (idempotent)
    await tx`UPDATE projects SET created_by = owner_user_id WHERE created_by IS NULL AND owner_user_id IS NOT NULL`;

    const existingRemotes = await tx`
      SELECT id, org_id, git_remote, created_at
      FROM projects
      WHERE org_id IS NOT NULL AND git_remote IS NOT NULL AND git_remote != ''
    `;
    for (const pr of existingRemotes) {
      const ins = await tx`
        INSERT INTO project_remotes (id, org_id, project_id, remote_normalized, created_at)
        VALUES (${randomUUID()}, ${pr.org_id}, ${pr.id}, ${pr.git_remote}, ${pr.created_at ?? Date.now()})
        ON CONFLICT (org_id, remote_normalized) DO NOTHING
      `;
      counts.remotesBackfilled += ins.count ?? 0;
    }

    const taRes = await tx`
      UPDATE tasks t SET created_by_user_id = p.owner_user_id
      FROM projects p
      WHERE t.project_id = p.id AND t.created_by_user_id IS NULL AND p.owner_user_id IS NOT NULL
    `;
    counts.tasksAttributed += taRes.count ?? 0;

    const raRes = await tx`
      UPDATE agent_runs r SET user_id = COALESCE(t.created_by_user_id, p.owner_user_id)
      FROM tasks t
      JOIN projects p ON p.id = t.project_id
      WHERE r.task_id = t.id AND r.user_id IS NULL
    `;
    counts.runsAttributed += raRes.count ?? 0;

    const eaRes = await tx`
      UPDATE events e SET user_id = COALESCE(
        (SELECT r.user_id FROM agent_runs r WHERE r.id = e.agent_run_id LIMIT 1),
        t.created_by_user_id
      )
      FROM tasks t
      WHERE e.task_id = t.id AND e.user_id IS NULL
    `;
    counts.eventsAttributed += eaRes.count ?? 0;

    const caRes = await tx`
      UPDATE checkpoints c SET user_id = t.created_by_user_id
      FROM tasks t
      WHERE c.task_id = t.id AND c.user_id IS NULL AND t.created_by_user_id IS NOT NULL
    `;
    counts.checkpointsAttributed += caRes.count ?? 0;

    // 12. Indexes + Postgres Row Level Security (second lock)
    await tx`CREATE INDEX IF NOT EXISTS projects_org_idx ON projects(org_id)`;
    await tx`CREATE INDEX IF NOT EXISTS projects_org_remote_idx ON projects(org_id, git_remote)`;
    await tx`CREATE INDEX IF NOT EXISTS tasks_org_idx ON tasks(org_id)`;
    await tx`CREATE INDEX IF NOT EXISTS tasks_org_proj_updated_idx ON tasks(org_id, project_id, updated_at DESC)`;
    await tx`CREATE INDEX IF NOT EXISTS tasks_org_user_idx ON tasks(org_id, created_by_user_id)`;
    await tx`CREATE INDEX IF NOT EXISTS agent_runs_org_idx ON agent_runs(org_id)`;
    await tx`CREATE INDEX IF NOT EXISTS agent_runs_org_user_idx ON agent_runs(org_id, user_id)`;
    await tx`CREATE INDEX IF NOT EXISTS agent_runs_proj_branch_idx ON agent_runs(project_id, git_branch)`;
    await tx`CREATE INDEX IF NOT EXISTS events_org_ts_idx ON events(org_id, ts)`;
    await tx`CREATE INDEX IF NOT EXISTS events_org_proj_ts_idx ON events(org_id, project_id, ts DESC)`;
    await tx`CREATE INDEX IF NOT EXISTS events_org_user_idx ON events(org_id, user_id)`;
    await tx`CREATE INDEX IF NOT EXISTS events_search_tsv_idx ON events USING GIN (search_tsv)`;
    await tx`CREATE INDEX IF NOT EXISTS checkpoints_org_idx ON checkpoints(org_id)`;

    for (const tbl of ["projects", "project_remotes", "tasks", "agent_runs", "events", "checkpoints", "devices", "decisions", "task_summaries", "intelligence_jobs", "task_intelligence_status"]) {
      await tx.unsafe(`ALTER TABLE ${tbl} ENABLE ROW LEVEL SECURITY`);
      await tx.unsafe(`ALTER TABLE ${tbl} FORCE ROW LEVEL SECURITY`);
      await tx.unsafe(`DROP POLICY IF EXISTS tenant_isolation ON ${tbl}`);
      await tx.unsafe(
        `CREATE POLICY tenant_isolation ON ${tbl} USING (org_id = NULLIF(current_setting('app.org_id', true), '')) WITH CHECK (org_id = NULLIF(current_setting('app.org_id', true), ''))`
      );
    }
  });

  console.log("Migration & backfill complete:", JSON.stringify(counts, null, 2));
} finally {
  await sql.end();
}
