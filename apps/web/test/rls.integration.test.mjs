/**
 * Real Postgres RLS integration test against a throwaway Docker Postgres instance.
 *
 * Start throwaway Postgres:
 *   docker run --rm -d --name aiwork-rls-pg -e POSTGRES_PASSWORD=postgres -p 54329:5432 postgres:17
 * Run:
 *   pnpm test:rls
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(__dirname, "..");
const req = createRequire(path.join(webRoot, "package.json"));
const { default: postgres } = await import(pathToFileURL(req.resolve("postgres")).href);

const ADMIN_URL =
  process.env.TEST_RLS_DATABASE_URL || "postgresql://postgres:postgres@127.0.0.1:54329/postgres";

test("real Postgres RLS enforces tenant isolation for aiwork_app (NOBYPASSRLS)", async () => {
  const adminSql = postgres(ADMIN_URL, { max: 1, connect_timeout: 5 });
  try {
    await adminSql`SELECT 1`;
  } catch (err) {
    await adminSql.end();
    assert.fail(
      `Cannot connect to throwaway Postgres at ${ADMIN_URL}. Start Docker Postgres first:\n` +
        `  docker run --rm -d --name aiwork-rls-pg -e POSTGRES_PASSWORD=postgres -p 54329:5432 postgres:17\n` +
        `Original error: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  let appSql;
  try {
    // 1. Create minimal schema + RLS policies (same policies as migrate.mjs)
    await adminSql.begin(async (tx) => {
      await tx`CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, created_at BIGINT NOT NULL)`;
      await tx`CREATE TABLE IF NOT EXISTS organizations (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at BIGINT NOT NULL)`;
      await tx`CREATE TABLE IF NOT EXISTS memberships (org_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL, created_at BIGINT NOT NULL, UNIQUE (org_id, user_id))`;
      await tx`CREATE TABLE IF NOT EXISTS api_tokens (id TEXT PRIMARY KEY, token_hash TEXT UNIQUE NOT NULL, user_id TEXT NOT NULL, org_id TEXT NOT NULL, name TEXT NOT NULL, created_at BIGINT NOT NULL, revoked_at BIGINT)`;
      await tx`CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, root_path TEXT NOT NULL, sync_level TEXT NOT NULL DEFAULT 'metadata_only', created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL)`;
      await tx`CREATE TABLE IF NOT EXISTS project_remotes (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, project_id TEXT NOT NULL, remote_normalized TEXT NOT NULL, created_at BIGINT NOT NULL, UNIQUE (org_id, remote_normalized))`;
      await tx`CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, project_id TEXT NOT NULL, created_by_user_id TEXT, title TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL)`;
      await tx`CREATE TABLE IF NOT EXISTS agent_runs (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, task_id TEXT NOT NULL, project_id TEXT NOT NULL, user_id TEXT, agent TEXT NOT NULL, started_at BIGINT NOT NULL, updated_at BIGINT NOT NULL)`;
      await tx`CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, project_id TEXT NOT NULL, task_id TEXT NOT NULL, agent_run_id TEXT NOT NULL, user_id TEXT, type TEXT NOT NULL, ts BIGINT NOT NULL, agent TEXT NOT NULL, summary TEXT, payload_json TEXT NOT NULL, updated_at BIGINT NOT NULL)`;
      await tx`CREATE TABLE IF NOT EXISTS checkpoints (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, project_id TEXT NOT NULL, task_id TEXT NOT NULL, user_id TEXT, git_commit TEXT NOT NULL, created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL)`;
      await tx`CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, user_id TEXT NOT NULL, name TEXT NOT NULL, token_id TEXT NOT NULL, created_at BIGINT NOT NULL)`;

      for (const tbl of ["projects", "project_remotes", "tasks", "agent_runs", "events", "checkpoints", "devices"]) {
        await tx.unsafe(`ALTER TABLE ${tbl} ENABLE ROW LEVEL SECURITY`);
        await tx.unsafe(`ALTER TABLE ${tbl} FORCE ROW LEVEL SECURITY`);
        await tx.unsafe(`DROP POLICY IF EXISTS tenant_isolation ON ${tbl}`);
        await tx.unsafe(
          `CREATE POLICY tenant_isolation ON ${tbl} USING (org_id = NULLIF(current_setting('app.org_id', true), '')) WITH CHECK (org_id = NULLIF(current_setting('app.org_id', true), ''))`
        );
      }
    });

    // 2. Apply create-app-role.sql and set test password explicitly
    const roleSql = readFileSync(path.join(webRoot, "scripts/create-app-role.sql"), "utf8").replaceAll(
      "<STRONG_PASSWORD>",
      "aiwork_app_test_pw"
    );
    await adminSql.unsafe(roleSql);
    await adminSql.unsafe("ALTER ROLE aiwork_app WITH PASSWORD 'aiwork_app_test_pw'");

    // Verify aiwork_app has NOBYPASSRLS and owns no tables
    const roleInfo = await adminSql`
      SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = 'aiwork_app'
    `;
    assert.equal(roleInfo[0].rolbypassrls, false);
    assert.equal(roleInfo[0].rolsuper, false);

    // 3. Seed two orgs as admin
    const now = Date.now();
    await adminSql`INSERT INTO users (id, email, created_at) VALUES ('u_a', 'a@a.com', ${now}), ('u_b', 'b@b.com', ${now}) ON CONFLICT DO NOTHING`;
    await adminSql`INSERT INTO organizations (id, name, created_at) VALUES ('org_a', 'Org A', ${now}), ('org_b', 'Org B', ${now}) ON CONFLICT DO NOTHING`;
    await adminSql`INSERT INTO memberships (org_id, user_id, role, created_at) VALUES ('org_a', 'u_a', 'owner', ${now}), ('org_b', 'u_b', 'owner', ${now}) ON CONFLICT DO NOTHING`;
    await adminSql`INSERT INTO api_tokens (id, token_hash, user_id, org_id, name, created_at) VALUES ('tok_b', 'hash_b', 'u_b', 'org_b', 'CLI B', ${now}) ON CONFLICT DO NOTHING`;

    await adminSql`INSERT INTO projects (id, org_id, name, root_path, created_at, updated_at) VALUES ('p_a', 'org_a', 'Proj A', '/a', ${now}, ${now}), ('p_b', 'org_b', 'Proj B', '/b', ${now}, ${now}) ON CONFLICT DO NOTHING`;
    await adminSql`INSERT INTO tasks (id, org_id, project_id, created_by_user_id, title, created_at, updated_at) VALUES ('t_a', 'org_a', 'p_a', 'u_a', 'Secret A', ${now}, ${now}), ('t_b', 'org_b', 'p_b', 'u_b', 'Task B', ${now}, ${now}) ON CONFLICT DO NOTHING`;

    // 4. Connect as restricted aiwork_app role
    const parsed = new URL(ADMIN_URL);
    parsed.username = "aiwork_app";
    parsed.password = "aiwork_app_test_pw";
    appSql = postgres(parsed.toString(), { max: 2, connect_timeout: 5 });

    // 5. Auth lookup works without app.org_id (no RLS on api_tokens/memberships)
    const tokRows = await appSql`SELECT org_id, user_id FROM api_tokens WHERE token_hash = 'hash_b'`;
    assert.equal(tokRows.length, 1);
    assert.equal(tokRows[0].org_id, "org_b");

    // 6. Negative test: deliberately unscoped query without SET LOCAL app.org_id returns 0 rows
    const unscopedProjects = await appSql`SELECT id FROM projects`;
    const unscopedTasks = await appSql`SELECT id FROM tasks`;
    assert.equal(unscopedProjects.length, 0);
    assert.equal(unscopedTasks.length, 0);

    // 7. Scoped to org_b: sees ONLY org_b, never org_a; WITH CHECK blocks cross-org insert
    await appSql.begin(async (tx) => {
      await tx`SELECT set_config('app.org_id', 'org_b', true)`;
      const projs = await tx`SELECT id FROM projects`;
      assert.deepEqual(
        projs.map((r) => r.id),
        ["p_b"]
      );
      const tasks = await tx`SELECT id FROM tasks`;
      assert.deepEqual(
        tasks.map((r) => r.id),
        ["t_b"]
      );
    });

    await assert.rejects(
      () =>
        appSql.begin(async (tx) => {
          await tx`SELECT set_config('app.org_id', 'org_b', true)`;
          await tx`INSERT INTO projects (id, org_id, name, root_path, created_at, updated_at) VALUES ('p_hack', 'org_a', 'Hack', '/h', ${now}, ${now})`;
        }),
      /row-level security policy/
    );
  } finally {
    if (appSql) await appSql.end();
    await adminSql.end();
  }
});
