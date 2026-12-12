import test from "node:test";
import assert from "node:assert/strict";
import Module from "node:module";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(__dirname, "..");
const testDist = path.join(webRoot, ".test-dist");

process.env.NODE_ENV = "test";
process.env.TOKEN_PEPPER = "test-pepper-secret-at-least-32-characters-long";
process.env.APP_URL = "http://localhost:3000";
process.env.DATABASE_URL = "postgres://test:test@localhost:5432/test";

const corePkg = await import("@aiwork/core");
const authzPkg = await import("@aiwork/authz");
const syncPkg = await import("../../../packages/sync/dist/index.js");
const dbPkg = await import("../../../packages/db/dist/index.js");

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

const { pushSyncRepo, pullSyncRepo } = require(path.join(testDist, "repos/sync.repo.js"));
const {
  resolveProjectService,
  updateProjectService,
} = require(path.join(testDist, "services/project.service.js"));
const { searchOrgService, getMemberTasksService } = require(
  path.join(testDist, "services/team.service.js")
);
const { purgeTaskCloudService } = require(path.join(testDist, "services/workspace.service.js"));

function createTeamMockDb() {
  const state = {
    users: new Map([
      ["u_a", { id: "u_a", email: "a@acme.com", name: "Alice", display_name: "Alice" }],
      ["u_b", { id: "u_b", email: "b@acme.com", name: "Bob", display_name: "Bob" }],
    ]),
    memberships: [
      { org_id: "org_1", user_id: "u_a", role: "owner" },
      { org_id: "org_1", user_id: "u_b", role: "member" },
    ],
    projects: new Map(),
    projectRemotes: [], // { id, org_id, project_id, remote_normalized }
    tasks: new Map(),
    agentRuns: new Map(),
    events: new Map(),
    checkpoints: new Map(),
  };

  function makeSql() {
    const fn = async (strings, ...values) => {
      const q = strings.join("?").replace(/\s+/g, " ").trim();
      if (q.includes("set_config('app.org_id'")) return [];
      if (q.startsWith("INSERT INTO audit_log")) return [];

      // project_remotes & resolve
      if (q.includes("FROM project_remotes pr JOIN projects p")) {
        const pr = state.projectRemotes.find(
          (r) => r.org_id === values[0] && r.remote_normalized === values[1]
        );
        if (!pr) return [];
        const p = state.projects.get(pr.project_id);
        return p ? [p] : [];
      }
      if (q.startsWith("SELECT id, sync_level FROM projects WHERE org_id =") && q.includes("git_remote =")) {
        const p = [...state.projects.values()].find(
          (x) => x.org_id === values[0] && x.git_remote === values[1]
        );
        return p ? [{ id: p.id, sync_level: p.sync_level }] : [];
      }
      if (q.startsWith("SELECT id, name, sync_level, default_branch, archived_at, git_remote FROM projects WHERE org_id =")) {
        const p = [...state.projects.values()].find(
          (x) => x.org_id === values[0] && x.git_remote === values[1]
        );
        return p ? [p] : [];
      }
      if (q.startsWith("INSERT INTO project_remotes")) {
        const exists = state.projectRemotes.find(
          (r) => r.org_id === values[1] && r.remote_normalized === values[3]
        );
        if (exists) return [];
        const row = { id: values[0], org_id: values[1], project_id: values[2], remote_normalized: values[3] };
        state.projectRemotes.push(row);
        return q.includes("RETURNING project_id") ? [{ project_id: row.project_id }] : [];
      }
      if (q.startsWith("SELECT id, project_id, remote_normalized, created_at FROM project_remotes")) {
        const r = state.projectRemotes.find(
          (x) => x.org_id === values[0] && x.remote_normalized === values[1]
        );
        return r ? [r] : [];
      }
      if (q.startsWith("SELECT org_id, sync_level FROM projects WHERE id =")) {
        const p = state.projects.get(values[0]);
        return p ? [{ org_id: p.org_id, sync_level: p.sync_level }] : [];
      }
      if (q.startsWith("SELECT id, sync_level FROM projects WHERE id =")) {
        const p = state.projects.get(values[0]);
        return p && p.org_id === values[1] ? [{ id: p.id, sync_level: p.sync_level }] : [];
      }
      if (q.startsWith("SELECT id FROM projects WHERE id =")) {
        const p = state.projects.get(values[0]);
        return p && p.org_id === values[1] ? [{ id: p.id }] : [];
      }
      if (q.startsWith("SELECT id, name, sync_level, default_branch, archived_at FROM projects WHERE id =")) {
        const p = state.projects.get(values[0]);
        return p && p.org_id === values[1] ? [p] : [];
      }
      if (q.startsWith("SELECT id, name, sync_level, default_branch, archived_at, git_remote FROM projects WHERE id =")) {
        const p = state.projects.get(values[0]);
        return p && p.org_id === values[1] ? [p] : [];
      }
      if (q.startsWith("INSERT INTO projects")) {
        if (!state.projects.has(values[0])) {
          state.projects.set(values[0], {
            id: values[0],
            org_id: values[1],
            owner_user_id: values[2],
            created_by: values[3],
            name: values[4],
            root_path: values[5],
            git_remote: values[6] ?? null,
            sync_level: "metadata_only",
            default_branch: null,
            archived_at: null,
          });
        }
        return [];
      }
      if (q.startsWith("UPDATE projects SET name =")) {
        const p = state.projects.get(values[5]);
        if (p && p.org_id === values[6]) {
          p.name = values[0];
          p.sync_level = values[1];
          p.default_branch = values[2];
          p.archived_at = values[3];
        }
        return [];
      }

      // Tasks
      if (q.startsWith("SELECT org_id, project_id, created_by_user_id, title, status FROM tasks WHERE id =")) {
        const t = state.tasks.get(values[0]);
        return t ? [t] : [];
      }
      if (q.startsWith("SELECT id FROM tasks WHERE id =")) {
        const t = state.tasks.get(values[0]);
        return t && t.org_id === values[1] && t.project_id === values[2] ? [{ id: t.id }] : [];
      }
      if (q.startsWith("SELECT id, created_by_user_id FROM tasks WHERE id =")) {
        const t = state.tasks.get(values[0]);
        return t && t.org_id === values[1] ? [t] : [];
      }
      if (q.startsWith("INSERT INTO tasks")) {
        state.tasks.set(values[0], {
          id: values[0],
          org_id: values[1],
          project_id: values[2],
          created_by_user_id: values[3],
          title: values[4],
          title_source: values[5],
          status: values[6],
          source: values[7],
          created_at: values[8],
          updated_at: values[9],
          deleted_at: null,
        });
        return [];
      }
      if (q.startsWith("UPDATE tasks SET title =")) {
        const t = state.tasks.get(values[4]);
        if (t && t.org_id === values[5]) {
          t.title = values[0];
          t.status = values[2];
          t.updated_at = values[3];
        }
        return [];
      }
      if (q.startsWith("DELETE FROM tasks WHERE id =")) {
        state.tasks.delete(values[0]);
        return [];
      }

      // Runs
      if (q.startsWith("SELECT org_id, user_id FROM agent_runs WHERE id =")) {
        const r = state.agentRuns.get(values[0]);
        return r ? [r] : [];
      }
      if (q.startsWith("SELECT id FROM agent_runs WHERE id =")) {
        const r = state.agentRuns.get(values[0]);
        return r && r.org_id === values[1] && r.project_id === values[2] ? [{ id: r.id }] : [];
      }
      if (q.startsWith("INSERT INTO agent_runs")) {
        state.agentRuns.set(values[0], {
          id: values[0],
          org_id: values[1],
          task_id: values[2],
          project_id: values[3],
          user_id: values[4],
          device_id: values[5],
          agent: values[6],
          external_session_id: values[7],
          model: values[8],
          agent_model: values[9],
          git_branch: values[10],
          start_head_sha: values[11],
          status: values[12],
          started_at: values[13],
          ended_at: values[14],
          updated_at: values[15],
        });
        return [];
      }
      if (q.startsWith("DELETE FROM agent_runs WHERE task_id =")) {
        for (const [k, v] of state.agentRuns.entries()) {
          if (v.task_id === values[0]) state.agentRuns.delete(k);
        }
        return [];
      }

      // Events
      if (q.startsWith("SELECT org_id, agent_run_id, user_id FROM events WHERE id =")) {
        const e = state.events.get(values[0]);
        return e ? [e] : [];
      }
      if (q.startsWith("INSERT INTO events")) {
        if (!state.events.has(values[0])) {
          state.events.set(values[0], {
            id: values[0],
            org_id: values[1],
            project_id: values[2],
            task_id: values[3],
            agent_run_id: values[4],
            user_id: values[5],
            type: values[6],
            ts: values[7],
            agent: values[8],
            summary: values[12],
            payload_json: values[13],
            raw_payload: values[14],
            search_tsv: String(values[18] ?? "").toLowerCase(),
            updated_at: values[19],
          });
        }
        return [];
      }
      if (q.startsWith("SELECT id, type, summary, payload_json, redactions, redaction_version FROM events")) {
        return [...state.events.values()].filter((e) => e.project_id === values[0] && e.org_id === values[1]);
      }
      if (q.startsWith("UPDATE events SET summary =")) {
        const e = state.events.get(values[3]);
        if (e && e.org_id === values[4]) {
          e.summary = values[0];
          e.payload_json = values[1];
          e.raw_payload = null;
          e.search_tsv = String(values[2] ?? "").toLowerCase();
        }
        return [];
      }
      if (q.startsWith("DELETE FROM events WHERE task_id =")) {
        for (const [k, v] of state.events.entries()) {
          if (v.task_id === values[0]) state.events.delete(k);
        }
        return [];
      }
      if (q.startsWith("DELETE FROM checkpoints WHERE task_id =")) {
        for (const [k, v] of state.checkpoints.entries()) {
          if (v.task_id === values[0]) state.checkpoints.delete(k);
        }
        return [];
      }

      // Pull queries
      if (q.includes("FROM tasks WHERE project_id =")) {
        return [...state.tasks.values()].filter((t) => t.project_id === values[0] && t.org_id === values[1]);
      }
      if (q.includes("FROM agent_runs WHERE project_id =")) {
        return [...state.agentRuns.values()].filter((r) => r.project_id === values[0] && r.org_id === values[1]);
      }
      if (q.includes("FROM events WHERE project_id =")) {
        return [...state.events.values()]
          .filter((e) => e.project_id === values[0] && e.org_id === values[1] && e.updated_at > values[2])
          .sort((a, b) => a.updated_at - b.updated_at);
      }
      if (q.includes("FROM checkpoints WHERE project_id =")) {
        return [...state.checkpoints.values()].filter((c) => c.project_id === values[0] && c.org_id === values[1]);
      }

      // Search & member queries
      if (q.includes("FROM events e JOIN projects p ON p.id = e.project_id")) {
        const word = String(values[2] ?? "").toLowerCase();
        return [...state.events.values()].filter(
          (e) => e.org_id === values[0] && (!word || e.search_tsv.includes(word))
        );
      }
      if (q.includes("FROM users u LEFT JOIN memberships m")) {
        const u = state.users.get(values[1]);
        if (!u) return [];
        const m = state.memberships.find((x) => x.org_id === values[0] && x.user_id === u.id);
        return [{ ...u, is_former_member: !m, role: m?.role ?? null }];
      }
      if (q.includes("SELECT DISTINCT t.id")) {
        return [...state.tasks.values()].filter((t) => t.org_id === values[0] && t.created_by_user_id === values[2]);
      }

      return [];
    };

    fn.begin = async (cb) => cb(makeSql());
    return fn;
  }

  return { state, db: makeSql() };
}

test("server-authoritative attribution, event immutability, and cross-project run rejection", async () => {
  const { state, db } = createTeamMockDb();

  // Alice pushes task + run + event, attempting to spoof user_id = "u_b"
  const pushA = await pushSyncRepo(
    "org_1",
    "u_a",
    "dev_alice",
    "owner",
    {
      project: { id: "p_1", name: "Repo", rootPath: "/a", gitRemote: "github.com/acme/repo" },
      tasks: [{ id: "t_1", project_id: "p_1", created_by_user_id: "u_b", title: "Auth", status: "open", created_at: 1, updated_at: 1 }],
      agentRuns: [{ id: "r_1", task_id: "t_1", project_id: "p_1", user_id: "u_b", agent: "cursor", external_session_id: "s1", started_at: 1, updated_at: 1 }],
      events: [{ id: "e_1", project_id: "p_1", task_id: "t_1", agent_run_id: "r_1", user_id: "u_b", type: "FILE_EDIT", ts: 1, agent: "cursor", payload_json: JSON.stringify({ path: "src/a.ts" }), updated_at: 1 }],
      checkpoints: [],
    },
    db
  );
  assert.equal(pushA.accepted, 3);
  assert.equal(state.tasks.get("t_1").created_by_user_id, "u_a");
  assert.equal(state.agentRuns.get("r_1").user_id, "u_a");
  assert.equal(state.agentRuns.get("r_1").device_id, "dev_alice");
  assert.equal(state.events.get("e_1").user_id, "u_a");

  // Bob (member) contributes a run to Alice's task, tries to rename t_1 and overwrite e_1,
  // and tries to attach a run to a non-existent/other-project task
  const pushB = await pushSyncRepo(
    "org_1",
    "u_b",
    "dev_bob",
    "member",
    {
      project: { id: "p_1_bob", name: "Repo", rootPath: "/b", gitRemote: "github.com/acme/repo" },
      tasks: [{ id: "t_1", project_id: "p_1_bob", title: "Hacked Title", status: "done", created_at: 1, updated_at: 2 }],
      agentRuns: [
        { id: "r_2", task_id: "t_1", project_id: "p_1_bob", agent: "claude_code", external_session_id: "s2", started_at: 2, updated_at: 2 },
        { id: "r_bad", task_id: "t_other_project", project_id: "p_1_bob", agent: "cursor", external_session_id: "s3", started_at: 3, updated_at: 3 },
      ],
      events: [
        { id: "e_1", project_id: "p_1_bob", task_id: "t_1", agent_run_id: "r_2", type: "FILE_EDIT", ts: 2, agent: "claude_code", payload_json: JSON.stringify({ path: "src/hack.ts" }), updated_at: 2 },
        { id: "e_2", project_id: "p_1_bob", task_id: "t_1", agent_run_id: "r_2", type: "TEST", ts: 3, agent: "claude_code", payload_json: JSON.stringify({ passed: true }), updated_at: 3 },
      ],
      checkpoints: [],
    },
    db
  );
  assert.equal(pushB.ignoredTaskUpdates.length, 1);
  assert.equal(state.tasks.get("t_1").title, "Auth");
  assert.equal(state.agentRuns.has("r_bad"), false);
  assert.equal(state.events.get("e_1").user_id, "u_a");
  assert.equal(state.events.get("e_2").user_id, "u_b");
  assert.equal(pushB.rejected >= 2, true);
});

test("metadata_only strips prompt text from summary & search_tsv and rejects local_only", async () => {
  const { state, db } = createTeamMockDb();
  const ownerCtx = { userId: "u_a", email: "a@acme.com", orgId: "org_1", orgName: "Acme", role: "owner", ip: null };

  await pushSyncRepo(
    "org_1",
    "u_a",
    "dev_a",
    "owner",
    {
      project: { id: "p_meta", name: "MetaProj", rootPath: "/m" },
      tasks: [{ id: "t_m", project_id: "p_meta", title: "Work", status: "open", created_at: 1, updated_at: 1 }],
      agentRuns: [{ id: "r_m", task_id: "t_m", project_id: "p_meta", agent: "cursor", external_session_id: "sm", started_at: 1, updated_at: 1 }],
      events: [
        {
          id: "e_prompt",
          project_id: "p_meta",
          task_id: "t_m",
          agent_run_id: "r_m",
          type: "USER_PROMPT",
          ts: 1,
          agent: "cursor",
          summary: "supersecretpromptword",
          payload_json: JSON.stringify({ text: "supersecretpromptword" }),
          updated_at: 1,
        },
        {
          id: "e_edit",
          project_id: "p_meta",
          task_id: "t_m",
          agent_run_id: "r_m",
          type: "FILE_EDIT",
          ts: 2,
          agent: "cursor",
          summary: "Edited secret diff",
          payload_json: JSON.stringify({ path: "src/a.ts", diff: "+secret" }),
          updated_at: 2,
        },
      ],
      checkpoints: [],
    },
    db
  );

  // Word appearing only in prompt must NOT be in summary, payload, or search_tsv
  assert.equal(state.events.get("e_prompt").summary, "USER_PROMPT");
  assert.equal(state.events.get("e_prompt").payload_json, "{}");
  assert.equal(state.events.get("e_edit").summary, "FILE_EDIT src/a.ts");
  assert.equal(state.events.get("e_edit").payload_json.includes("secret"), false);

  const searchHits = await searchOrgService(ownerCtx, { q: "supersecretpromptword" }, db);
  assert.equal(searchHits.length, 0);

  // Pull returns stripped metadata_only events + project.sync_level
  const pulled = await pullSyncRepo("org_1", "p_meta", 0, null, 200, db);
  assert.equal(pulled.project.sync_level, "metadata_only");
  assert.equal(pulled.events[0].summary, "USER_PROMPT");

  // Switching to local_only rejects pushes
  await updateProjectService(ownerCtx, "p_meta", { syncLevel: "local_only", purgeExcluded: true }, db);
  await assert.rejects(
    () =>
      pushSyncRepo(
        "org_1",
        "u_a",
        "dev_a",
        "owner",
        {
          project: { id: "p_meta", name: "MetaProj", rootPath: "/m" },
          tasks: [],
          agentRuns: [],
          events: [],
          checkpoints: [],
        },
        db
      ),
    (err) => err.status === 403
  );
});

test("project resolve handles concurrent requests with ON CONFLICT and local privacy prevents echo", async () => {
  const { state, db } = createTeamMockDb();
  const ctxA = { userId: "u_a", email: "a@acme.com", orgId: "org_1", orgName: "Acme", role: "owner", ip: null };
  const ctxB = { userId: "u_b", email: "b@acme.com", orgId: "org_1", orgName: "Acme", role: "member", ip: null };

  const [r1, r2] = await Promise.all([
    resolveProjectService(ctxA, { name: "App", remoteNormalized: "github.com/acme/app" }, db),
    resolveProjectService(ctxB, { name: "App", remoteNormalized: "github.com/acme/app" }, db),
  ]);
  assert.equal(r1.project.id, r2.project.id);

  // Local SQLite privacy & echo loop prevention
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aiwork-local-sync-"));
  try {
    const client = dbPkg.openSqlite(tmpDir);
    const proj = dbPkg.ensureProject(client, tmpDir, "App", "github.com/acme/app");
    const privTaskId = dbPkg.createTask(client, proj.id, "Private work", "manual");
    client.sqlite.prepare(`UPDATE tasks SET is_private = 1 WHERE id = ?`).run(privTaskId);

    const payload = syncPkg.buildPushPayload(client, proj.id, null);
    assert.equal(payload.tasks.length, 0);

    // applyPull marks rows remote so buildPushPayload never echoes them back
    syncPkg.applyPull(
      client,
      {
        tasks: [{ id: "remote_t1", project_id: "cloud_p1", created_by_user_id: "u_b", title: "Teammate", status: "open", source: "auto", created_at: 1, updated_at: 10 }],
        agentRuns: [],
        events: [],
        checkpoints: [],
        syncLevel: "full",
      },
      proj.id
    );
    const echoPayload = syncPkg.buildPushPayload(client, proj.id, null);
    assert.equal(echoPayload.tasks.length, 0);
    client.sqlite.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // Removed member retains synced tasks and shows as former member
  state.tasks.set("t_removed", {
    id: "t_removed",
    org_id: "org_1",
    project_id: r1.project.id,
    created_by_user_id: "u_b",
    title: "Bob Work",
    status: "open",
    created_at: 1,
    updated_at: 1,
    deleted_at: null,
  });
  state.memberships = state.memberships.filter((m) => m.user_id !== "u_b");
  const memberData = await getMemberTasksService(ctxA, "u_b", db);
  assert.equal(memberData.member.is_former_member, true);
  assert.equal(memberData.tasks.length, 1);

  // purgeTaskCloudService removes cloud copy for author
  await purgeTaskCloudService(ctxB, "t_removed", db);
  assert.equal(state.tasks.has("t_removed"), false);
});
