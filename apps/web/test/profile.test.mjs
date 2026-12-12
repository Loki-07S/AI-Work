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
  return origLoad.call(this, request, parent, isMain);
};

const { createRequire } = Module;
const require = createRequire(import.meta.url);

const {
  deleteAccountService,
  leaveCompanyFromProfileService,
  revokeMyTokenService,
  revokeOtherSessionsService,
  revokeSessionService,
  updateProfileService,
} = require(path.join(testDist, "services/profile.service.js"));
const { ServiceError } = require(path.join(testDist, "services/org.service.js"));

function createMockDb(handlers = {}) {
  const queries = [];
  const fn = async (strings, ...values) => {
    const sql = strings.join("?");
    queries.push({ sql, values });
    if (handlers.onQuery) {
      return handlers.onQuery(sql, values, queries);
    }
    return [];
  };
  fn.begin = async (cb) => cb(fn);
  fn.queries = queries;
  return fn;
}

test("profile: forbidden attempt to edit another user's profile returns 403", async () => {
  const db = createMockDb();
  await assert.rejects(
    () =>
      updateProfileService(
        "user_a",
        "user_b",
        { displayName: "Hacker" },
        db
      ),
    (err) => err instanceof ServiceError && err.status === 403
  );
  assert.equal(db.queries.length, 0);
});

test("profile: display name is trimmed, 1-60 chars, and email change is rejected", async () => {
  const db = createMockDb({
    onQuery: (sql, values) => {
      if (sql.includes("UPDATE users")) {
        return [{ id: "user_a", display_name: values[0] }];
      }
      return [];
    },
  });

  await assert.rejects(
    () => updateProfileService("user_a", undefined, { displayName: "   " }, db),
    (err) => err instanceof ServiceError && err.status === 400
  );

  await assert.rejects(
    () => updateProfileService("user_a", undefined, { displayName: "a".repeat(61) }, db),
    (err) => err instanceof ServiceError && err.status === 400
  );

  await assert.rejects(
    () => updateProfileService("user_a", undefined, { email: "new@example.com" }, db),
    (err) => err instanceof ServiceError && err.status === 400
  );

  const updated = await updateProfileService(
    "user_a",
    "user_a",
    { displayName: "  Asha Rao  ", theme: "dark", showAllEvents: true, privateByDefault: true },
    db
  );
  assert.equal(updated.display_name, "Asha Rao");
});

test("profile: revoking sessions and tokens takes effect immediately and writes audit entries", async () => {
  const auditActions = [];
  const db = createMockDb({
    onQuery: (sql, values) => {
      if (sql.includes("UPDATE sessions") && sql.includes("token_hash = ?")) {
        return [{ token_hash: "sess_other" }];
      }
      if (sql.includes("UPDATE sessions") && sql.includes("token_hash != ?")) {
        return [{ token_hash: "sess_2" }, { token_hash: "sess_3" }];
      }
      if (sql.includes("UPDATE api_tokens")) {
        return [{ id: "tok_1", org_id: "org_1" }];
      }
      if (sql.includes("FROM memberships m")) {
        return [{ org_id: "org_1", role: "member", owner_count: 1 }];
      }
      if (sql.includes("INSERT INTO audit_log")) {
        auditActions.push(values[3]);
        return [];
      }
      return [];
    },
  });

  await revokeSessionService("user_a", "sess_other", "127.0.0.1", db);
  await revokeOtherSessionsService("user_a", "sess_current", "127.0.0.1", db);
  await revokeMyTokenService("user_a", "tok_1", "127.0.0.1", db);

  assert.deepEqual(auditActions, [
    "session.revoked",
    "session.revoked_others",
    "token.revoked",
  ]);
});

test("profile: leaving or deleting is refused for the last owner of a company", async () => {
  const db = createMockDb({
    onQuery: (sql) => {
      if (sql.includes("SELECT role FROM memberships")) {
        return [{ role: "owner" }];
      }
      if (sql.includes("SELECT COUNT(*)::int AS c FROM memberships")) {
        return [{ c: 1 }];
      }
      if (sql.includes("FROM memberships m")) {
        return [{ org_id: "org_1", role: "owner", owner_count: 1 }];
      }
      return [];
    },
  });

  await assert.rejects(
    () => leaveCompanyFromProfileService("user_owner", "org_1", "127.0.0.1", db),
    (err) => err instanceof ServiceError && err.status === 403
  );

  await assert.rejects(
    () => deleteAccountService("user_owner", "127.0.0.1", db),
    (err) => err instanceof ServiceError && err.status === 403
  );
});

test("profile: deleting account removes memberships (keeping tasks as Former member), revokes auth, and audits", async () => {
  const executed = [];
  const db = createMockDb({
    onQuery: (sql, values) => {
      executed.push(sql.trim());
      if (sql.includes("FROM memberships m")) {
        return [{ org_id: "org_1", role: "member", owner_count: 1 }];
      }
      if (sql.includes("INSERT INTO audit_log")) {
        assert.equal(values[3], "account.deleted");
      }
      return [];
    },
  });

  const res = await deleteAccountService("user_member", "127.0.0.1", db);
  assert.equal(res.ok, true);
  assert.ok(executed.some((s) => s.includes("DELETE FROM memberships WHERE user_id = ?")));
  assert.ok(executed.some((s) => s.includes("UPDATE sessions SET revoked_at = ?")));
  assert.ok(executed.some((s) => s.includes("UPDATE api_tokens SET revoked_at = ?")));
  assert.ok(executed.some((s) => s.includes("SET name = 'Former member'")));
  assert.ok(!executed.some((s) => s.includes("DELETE FROM tasks")));
});
