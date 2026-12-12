import test from "node:test";
import assert from "node:assert/strict";
import Module from "node:module";
import path from "node:path";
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

const { pushSyncRepo } = require(path.join(testDist, "repos/sync.repo.js"));
const { detachRunService } = require(path.join(testDist, "services/workspace.service.js"));

test("cloud push updates agent_runs.task_id and denormalized events.task_id on re-attach and detach", async () => {
  const executed = [];
  const db = async (strings, ...values) => {
    const sql = strings.join("?");
    executed.push({ sql, values });
    if (sql.includes("SELECT id, sync_level FROM projects")) {
      return [{ id: "proj_1", sync_level: "full" }];
    }
    if (sql.includes("SELECT id FROM tasks")) {
      return [{ id: "task_target" }];
    }
    if (sql.includes("SELECT org_id, user_id, task_id FROM agent_runs")) {
      return [{ org_id: "org_1", user_id: "user_1", task_id: "task_auto" }];
    }
    return [];
  };
  db.begin = async (cb) => cb(db);

  const res = await pushSyncRepo(
    "org_1",
    "user_1",
    null,
    "member",
    {
      project: { id: "proj_1", name: "Demo", rootPath: "/demo" },
      tasks: [],
      agentRuns: [
        {
          id: "run_1",
          task_id: "task_target",
          project_id: "proj_1",
          agent: "cursor",
          external_session_id: "conv_1",
          status: "completed",
          started_at: 100,
          updated_at: 200,
        },
      ],
      events: [],
      checkpoints: [],
    },
    db
  );

  assert.equal(res.accepted, 1);
  assert.ok(executed.some((q) => q.sql.includes("task_id = EXCLUDED.task_id")));
  assert.ok(executed.some((q) => q.sql.includes("UPDATE events") && q.sql.includes("SET task_id = ?")));
  assert.ok(executed.some((q) => q.sql.includes("UPDATE checkpoints") && q.sql.includes("SET task_id = ?")));
});

test("cloud detachRunService restores run and events to original fromTaskId", async () => {
  const executed = [];
  const db = async (strings, ...values) => {
    const sql = strings.join("?");
    executed.push({ sql, values });
    if (sql.includes("SELECT id, user_id, task_id FROM agent_runs")) {
      return [{ id: "run_1", user_id: "user_1", task_id: "task_target" }];
    }
    if (sql.includes("SELECT payload_json FROM events")) {
      return [{ payload_json: JSON.stringify({ via: "mcp", fromTaskId: "task_auto", runId: "run_1" }) }];
    }
    return [];
  };
  db.begin = async (cb) => cb(db);

  const res = await detachRunService(
    {
      userId: "user_1",
      email: "u@example.com",
      name: "U",
      orgId: "org_1",
      orgName: "Org",
      role: "member",
      tokenId: null,
      deviceId: null,
      authType: "cookie",
      ip: null,
    },
    "task_target",
    "run_1",
    db
  );

  assert.equal(res.ok, true);
  assert.equal(res.restoredTaskId, "task_auto");
  assert.ok(executed.some((q) => q.sql.includes("UPDATE agent_runs SET task_id = ?") && q.values[0] === "task_auto"));
  assert.ok(executed.some((q) => q.sql.includes("UPDATE events SET task_id = ?") && q.values[0] === "task_auto"));
});
