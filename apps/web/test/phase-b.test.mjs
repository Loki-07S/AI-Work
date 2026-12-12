import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import Module from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(__dirname, "..");
const testDist = path.join(webRoot, ".test-dist");

process.env.NODE_ENV = "production";
process.env.TOKEN_PEPPER = "test-pepper-secret-at-least-32-characters-long";
process.env.APP_URL = "http://localhost:3000";
process.env.DATABASE_URL = "postgres://test:test@localhost:5432/test";

const corePkg = await import("@aiwork/core");
const authzPkg = await import("@aiwork/authz");
const syncPkg = await import("../../../packages/sync/dist/index.js");

const origResolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, parent, isMain, options) {
  if (request.startsWith("@/")) {
    const mapped = path.join(testDist, request.slice(2));
    return origResolveFilename.call(this, mapped, parent, isMain, options);
  }
  return origResolveFilename.call(this, request, parent, isMain, options);
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "@aiwork/core") return corePkg;
  if (request === "@aiwork/authz") return authzPkg;
  if (request === "@aiwork/sync") return syncPkg;
  return origLoad.call(this, request, parent, isMain);
};

const { createRequire } = Module;
const require = createRequire(import.meta.url);

const {
  updateProjectService,
  addProjectRemoteService,
  removeProjectRemoteService,
  listProjectTasksService,
} = require(path.join(testDist, "services/project.service.js"));
const {
  updateTaskService,
  purgeTaskCloudService,
  deleteProjectService,
} = require(path.join(testDist, "services/workspace.service.js"));
const {
  mergeTimelineRows,
  displayEventLabel,
  formatExactDateTime,
  safeAvatarUrl,
} = require(path.join(testDist, "lib/format.js"));
const { buildCsp } = require(path.join(testDist, "middleware.js"));
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");

function makeMockDb() {
  const tasks = [
    { id: "t4", project_id: "p1", org_id: "o1", created_by_user_id: "u_a", title: "Task 4", status: "open", source: "auto", created_at: 1, updated_at: 400, primary_agent: "cursor", git_branch: "feat/a", author_label: "Alice", is_former_member: false, contributor_count: 1 },
    { id: "t3", project_id: "p1", org_id: "o1", created_by_user_id: "u_b", title: "Task 3", status: "done", source: "auto", created_at: 1, updated_at: 300, primary_agent: "claude_code", git_branch: "feat/b", author_label: "Bob", is_former_member: false, contributor_count: 2 },
    { id: "t2", project_id: "p1", org_id: "o1", created_by_user_id: "u_a", title: "Task 2", status: "open", source: "auto", created_at: 1, updated_at: 200, primary_agent: "cursor", git_branch: "feat/a", author_label: "Alice", is_former_member: false, contributor_count: 1 },
    { id: "t1", project_id: "p1", org_id: "o1", created_by_user_id: "u_a", title: "Task 1", status: "open", source: "auto", created_at: 1, updated_at: 100, primary_agent: "cursor", git_branch: "main", author_label: "Alice", is_former_member: false, contributor_count: 1 },
  ];

  let pendingCursor = null;
  function makeSql() {
    const fn = async (strings, ...values) => {
      const q = strings.join("?").replace(/\s+/g, " ").trim();
      if (q.includes("set_config('app.org_id'")) return [];
      if (q.startsWith("INSERT INTO audit_log")) return [];
      if (q.startsWith("AND (t.updated_at <")) {
        pendingCursor = { ts: values[0], id: values[2] };
        return [];
      }
      if (q.startsWith("SELECT id, created_by_user_id FROM tasks WHERE id =")) {
        const t = tasks.find((x) => x.id === values[0] && x.org_id === values[1]);
        return t ? [{ id: t.id, created_by_user_id: t.created_by_user_id }] : [];
      }
      if (q.startsWith("SELECT id, name, sync_level, default_branch, archived_at FROM projects")) {
        return [{ id: "p1", name: "Proj", sync_level: "full", default_branch: "main", archived_at: null }];
      }
      if (q.startsWith("SELECT t.id, t.project_id, t.title")) {
        let rows = [...tasks];
        if (pendingCursor) {
          const { ts, id } = pendingCursor;
          pendingCursor = null;
          rows = rows.filter((r) => r.updated_at < ts || (r.updated_at === ts && r.id < String(id)));
        }
        const limitPlusOne = values[values.length - 1];
        return rows.slice(0, Number(limitPlusOne));
      }
      return [];
    };
    fn.begin = async (cb) => cb(makeSql());
    return fn;
  }
  return makeSql();
}

test("mutating services return 403 for forbidden roles", async () => {
  const db = makeMockDb();
  const memberCtx = { userId: "u_b", email: "b@acme.com", orgId: "o1", orgName: "Acme", role: "member", ip: null };
  const ownerCtx = { userId: "u_a", email: "a@acme.com", orgId: "o1", orgName: "Acme", role: "owner", ip: null };

  await assert.rejects(() => updateProjectService(memberCtx, "p1", { syncLevel: "full" }, db), (e) => e.status === 403);
  await assert.rejects(() => updateProjectService(memberCtx, "p1", { archived: true }, db), (e) => e.status === 403);
  await assert.rejects(() => updateProjectService(memberCtx, "p1", { name: "X" }, db), (e) => e.status === 403);
  await assert.rejects(() => addProjectRemoteService(memberCtx, "p1", "github.com/x/y", db), (e) => e.status === 403);
  await assert.rejects(() => removeProjectRemoteService(memberCtx, "p1", "rem_1", db), (e) => e.status === 403);
  await assert.rejects(() => deleteProjectService(memberCtx, "p1", db), (e) => e.status === 403);

  // Member cannot rename or mark done Alice's task t4
  await assert.rejects(() => updateTaskService(memberCtx, "t4", { title: "Hijack" }, db), (e) => e.status === 403);
  await assert.rejects(() => updateTaskService(memberCtx, "t4", { status: "done" }, db), (e) => e.status === 403);

  // Even owner cannot purge/make private Bob's task t3 (author-only)
  await assert.rejects(() => purgeTaskCloudService(ownerCtx, "t3", db), (e) => e.status === 403);
});

test("cursor pagination returns stable pages with no duplicates", async () => {
  const db = makeMockDb();
  const ctx = { userId: "u_a", email: "a@acme.com", orgId: "o1", orgName: "Acme", role: "owner", ip: null };

  const page1 = await listProjectTasksService(ctx, "p1", { limit: 2 }, db);
  assert.equal(page1.items.length, 2);
  assert.equal(page1.hasMore, true);
  assert.ok(page1.nextCursor);

  const [tsStr, idStr] = page1.nextCursor.split(":", 2);
  const page2 = await listProjectTasksService(
    ctx,
    "p1",
    { limit: 2, cursorUpdatedAt: Number(tsStr), cursorId: idStr },
    db
  );
  assert.equal(page2.items.length, 2);
  assert.equal(page2.hasMore, false);

  const ids = [...page1.items, ...page2.items].map((t) => t.id);
  assert.deepEqual(ids, ["t4", "t3", "t2", "t1"]);
});

test("timeline merges COMMAND + TEST rows and renames STOP to Agent run stopped", () => {
  const merged = mergeTimelineRows([
    {
      id: "e1",
      task_id: "t1",
      type: "SHELL_CMD",
      ts: 1000,
      agent: "cursor",
      summary: "npm test",
      payload_json: JSON.stringify({ command: "npm test" }),
    },
    {
      id: "e2",
      task_id: "t1",
      type: "TEST",
      ts: 1500,
      agent: "cursor",
      summary: "TEST passed",
      payload_json: JSON.stringify({ command: "npm test", passed: true }),
    },
    {
      id: "e3",
      task_id: "t1",
      type: "STOP",
      ts: 2000,
      agent: "cursor",
      summary: null,
      payload_json: "{}",
    },
  ]);

  assert.equal(merged.length, 2);
  assert.equal(merged[0].id, "e1");
  assert.equal(merged[0].testBadge, "passed");
  assert.equal(merged[1].displayLabel, "Agent run stopped");
  assert.equal(displayEventLabel("TASK_DONE"), "Task completed");
});

test("CSP blocks inline scripts, restricts avatars, and React renders XSS payloads as inert text", async () => {
  const csp = buildCsp("test-nonce-123", true);
  assert.match(csp, /script-src 'self' 'nonce-test-nonce-123'/);
  assert.equal(csp.includes("'unsafe-inline'") && csp.split(";")[1].includes("'unsafe-inline'"), false);
  assert.match(csp, /https:\/\/avatars\.githubusercontent\.com/);

  assert.equal(safeAvatarUrl("https://avatars.githubusercontent.com/u/123"), "https://avatars.githubusercontent.com/u/123");
  assert.equal(safeAvatarUrl("https://evil.example.com/x.png"), null);

  // Verify no dangerouslySetInnerHTML in apps/web/src
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (entry.name.endsWith(".tsx") || entry.name.endsWith(".ts")) {
        const content = fs.readFileSync(p, "utf8");
        assert.equal(content.includes("dangerouslySetInnerHTML"), false, `Found dangerouslySetInnerHTML in ${p}`);
      }
    }
  };
  walk(path.join(webRoot, "src"));

  const xss = `<script>alert(1)</script><img src=x onerror="alert(2)">`;
  const html = renderToStaticMarkup(React.createElement("p", null, xss));
  assert.equal(html.includes("<script>"), false);
  assert.equal(html.includes("<img"), false);
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /&lt;img/);

  // Exact date format check: "5 Oct 2026, 22:50" style (no dd/mm or mm/dd slashes)
  const formatted = formatExactDateTime(new Date("2026-10-05T22:50:00").getTime());
  assert.equal(formatted.includes("/"), false);
  assert.match(formatted, /^\d{1,2} [A-Z][a-z]{2} \d{4}, \d{2}:\d{2}$/);
});
