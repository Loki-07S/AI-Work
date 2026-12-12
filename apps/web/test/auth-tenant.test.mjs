import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import Module from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(__dirname, "..");
const testDist = path.join(webRoot, ".test-dist");

// Set test env vars before loading modules
process.env.NODE_ENV = "test";
process.env.TOKEN_PEPPER = "test-pepper-secret-at-least-32-characters-long";
process.env.APP_URL = "http://localhost:3000";
process.env.DATABASE_URL = "postgres://test:test@localhost:5432/test";

const corePkg = await import("@aiwork/core");
const authzPkg = await import("@aiwork/authz");
const syncPkg = await import("../../../packages/sync/dist/index.js");

// Resolve @/* imports to .test-dist/* and provide ESM-only workspace pkgs to CJS modules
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

const { hashToken, verifyTokenHash, generateSecretToken, generateUserCode } = require(
  path.join(testDist, "lib/crypto.js")
);
const { checkRateLimit } = require(path.join(testDist, "lib/rate-limit.js"));
const {
  requestMagicLinkService,
  verifyMagicLinkService,
  logoutService,
} = require(path.join(testDist, "services/auth.service.js"));
const {
  createOrganizationService,
  changeMemberRoleService,
  removeMemberService,
  leaveOrgService,
} = require(path.join(testDist, "services/org.service.js"));
const {
  createInviteService,
  revokeInviteService,
  acceptInviteService,
} = require(path.join(testDist, "services/invite.service.js"));
const {
  createDeviceCodeService,
  approveDeviceCodeService,
  pollDeviceTokenService,
} = require(path.join(testDist, "services/device.service.js"));
const {
  getDashboardService,
  getTaskDetailService,
  renameTaskService,
  deleteTaskService,
} = require(path.join(testDist, "services/workspace.service.js"));
const { pushSyncService, pullSyncService } = require(path.join(testDist, "services/sync.service.js"));
const { pushSyncRepo } = require(path.join(testDist, "repos/sync.repo.js"));

const dbPkg = await import("../../../packages/db/dist/index.js");

function createMockDb() {
  const state = {
    users: new Map(),
    organizations: new Map(),
    memberships: [], // { org_id, user_id, role, created_at }
    sessions: new Map(), // token_hash -> row
    magicLinks: [], // { id, email, token_hash, expires_at, used_at, created_at }
    invites: [], // { id, org_id, email, role, token_hash, invited_by, expires_at, accepted_at, revoked_at, created_at }
    deviceCodes: new Map(), // device_code_hash -> row
    apiTokens: new Map(), // id -> row
    projects: new Map(), // id -> row
    tasks: new Map(), // id -> row
    agentRuns: new Map(), // id -> row
    events: new Map(), // id -> row
    checkpoints: new Map(), // id -> row
    auditLog: [],
    lastTxOrgId: null,
  };

  function makeSql(txOrgId = null) {
    const fn = async (strings, ...values) => {
      const q = strings.join("?").replace(/\s+/g, " ").trim();

      // Transaction org config
      if (q.includes("set_config('app.org_id'")) {
        state.lastTxOrgId = values[0];
        return [];
      }
      if (q.startsWith("INSERT INTO audit_log")) {
        state.auditLog.push({ id: values[0], org_id: values[1], action: values[3] });
        return [];
      }

      // Magic links
      if (q.startsWith("INSERT INTO magic_links")) {
        state.magicLinks.push({
          id: values[0],
          email: values[1],
          token_hash: values[2],
          expires_at: values[3],
          used_at: null,
          created_at: values[4],
        });
        return [];
      }
      if (q.startsWith("UPDATE magic_links SET used_at =")) {
        const usedAt = values[0];
        const tokenHash = values[1];
        const now = values[2];
        const row = state.magicLinks.find(
          (m) => m.token_hash === tokenHash && m.used_at == null && m.expires_at > now
        );
        if (!row) return [];
        row.used_at = usedAt;
        return [{ email: row.email }];
      }

      // Users
      if (q.includes("FROM users WHERE email =")) {
        const u = [...state.users.values()].find((x) => x.email === values[0]);
        return u ? [u] : [];
      }
      if (q.startsWith("INSERT INTO users")) {
        const u = { id: values[0], email: values[1], created_at: values[2], email_verified_at: values[3] };
        state.users.set(u.id, u);
        return [];
      }
      if (q.startsWith("UPDATE users SET email_verified_at")) {
        const u = state.users.get(values[1]);
        if (u && !u.email_verified_at) u.email_verified_at = values[0];
        return [];
      }

      // Sessions
      if (q.startsWith("INSERT INTO sessions")) {
        state.sessions.set(values[0], {
          token_hash: values[0],
          user_id: values[1],
          active_org_id: values[2],
          expires_at: values[3],
          created_at: values[4],
          revoked_at: null,
        });
        return [];
      }
      if (q.startsWith("UPDATE sessions SET revoked_at =") && q.includes("WHERE token_hash =")) {
        const s = state.sessions.get(values[1]);
        if (s) s.revoked_at = values[0];
        return [];
      }
      if (q.startsWith("UPDATE sessions SET active_org_id = NULL, revoked_at =")) {
        for (const s of state.sessions.values()) {
          if (s.user_id === values[1] && s.active_org_id === values[2] && s.revoked_at == null) {
            s.active_org_id = null;
            s.revoked_at = values[0];
          }
        }
        return [];
      }
      if (q.startsWith("UPDATE sessions SET active_org_id =")) {
        const s = state.sessions.get(values[1]);
        if (s) s.active_org_id = values[0];
        return [];
      }

      // Orgs & memberships
      if (q.startsWith("SELECT o.id, o.name, o.slug, o.plan, m.role FROM memberships")) {
        return state.memberships
          .filter((m) => m.user_id === values[0])
          .map((m) => {
            const o = state.organizations.get(m.org_id);
            return o && o.deleted_at == null ? { ...o, role: m.role } : null;
          })
          .filter(Boolean);
      }
      if (q.startsWith("SELECT m.org_id FROM memberships")) {
        const found = state.memberships.find((m) => m.user_id === values[0] && m.org_id === values[1]);
        return found ? [found] : [];
      }
      if (q.startsWith("INSERT INTO organizations")) {
        state.organizations.set(values[0], {
          id: values[0],
          name: values[1],
          slug: values[2],
          created_by: values[3],
          plan: "free",
          created_at: values[4],
          deleted_at: null,
        });
        return [];
      }
      if (q.startsWith("INSERT INTO memberships")) {
        const exists = state.memberships.find((m) => m.org_id === values[0] && m.user_id === values[1]);
        if (!exists) {
          state.memberships.push({
            org_id: values[0],
            user_id: values[1],
            role: values[2],
            created_at: values[3],
          });
        }
        return [];
      }
      if (q.startsWith("SELECT role FROM memberships WHERE org_id =")) {
        const m = state.memberships.find((x) => x.org_id === values[0] && x.user_id === values[1]);
        return m ? [{ role: m.role }] : [];
      }
      if (q.startsWith("SELECT COUNT(*)::int AS cnt FROM memberships")) {
        const cnt = state.memberships.filter((x) => x.org_id === values[0] && x.role === "owner").length;
        return [{ cnt }];
      }
      if (q.startsWith("UPDATE memberships SET role =")) {
        const m = state.memberships.find((x) => x.org_id === values[1] && x.user_id === values[2]);
        if (m) m.role = values[0];
        return [];
      }
      if (q.startsWith("DELETE FROM memberships WHERE org_id =")) {
        state.memberships = state.memberships.filter(
          (x) => !(x.org_id === values[0] && x.user_id === values[1])
        );
        return [];
      }

      // Invites
      if (q.startsWith("INSERT INTO invites")) {
        state.invites.push({
          id: values[0],
          org_id: values[1],
          email: values[2],
          role: values[3],
          token_hash: values[4],
          invited_by: values[5],
          expires_at: values[6],
          accepted_at: null,
          revoked_at: null,
          created_at: values[7],
        });
        return [];
      }
      if (q.startsWith("UPDATE invites SET revoked_at =")) {
        const inv = state.invites.find(
          (i) => i.id === values[1] && i.org_id === values[2] && i.accepted_at == null && i.revoked_at == null
        );
        if (!inv) return Object.assign([], { count: 0 });
        inv.revoked_at = values[0];
        return Object.assign([], { count: 1 });
      }
      if (q.includes("FROM invites i JOIN organizations o")) {
        const inv = state.invites.find(
          (i) =>
            i.token_hash === values[0] &&
            i.accepted_at == null &&
            i.revoked_at == null &&
            i.expires_at > values[1]
        );
        if (!inv) return [];
        const o = state.organizations.get(inv.org_id);
        return [{ ...inv, deleted_at: o?.deleted_at ?? null, org_name: o?.name ?? "" }];
      }
      if (q.startsWith("UPDATE invites SET accepted_at =")) {
        const inv = state.invites.find((i) => i.id === values[1] && i.accepted_at == null && i.revoked_at == null);
        if (!inv) return [];
        inv.accepted_at = values[0];
        return [{ id: inv.id }];
      }

      // Device codes
      if (q.startsWith("INSERT INTO device_codes")) {
        state.deviceCodes.set(values[0], {
          device_code_hash: values[0],
          user_code: values[1],
          status: "pending",
          user_id: null,
          org_id: null,
          device_name: values[2],
          device_os: values[3],
          last_polled_at: null,
          expires_at: values[4],
          created_at: values[5],
        });
        return [];
      }
      if (q.startsWith("UPDATE device_codes SET status =") && q.includes("WHERE user_code =")) {
        const row = [...state.deviceCodes.values()].find(
          (d) => d.user_code === values[3] && d.status === "pending" && d.expires_at > values[4]
        );
        if (!row) return [];
        row.status = values[0];
        row.user_id = values[1];
        row.org_id = values[2];
        return [{ user_code: row.user_code }];
      }
      if (q.includes("FROM device_codes WHERE device_code_hash =")) {
        const row = state.deviceCodes.get(values[0]);
        return row ? [row] : [];
      }
      if (q.startsWith("UPDATE device_codes SET status = 'expired' WHERE device_code_hash =")) {
        const row = state.deviceCodes.get(values[0]);
        if (q.includes("AND status = 'approved'")) {
          if (!row || row.status !== "approved") return [];
          row.status = "expired";
          return [{ device_code_hash: row.device_code_hash }];
        }
        if (row) row.status = "expired";
        return [];
      }
      if (q.startsWith("UPDATE device_codes SET last_polled_at =")) {
        const row = state.deviceCodes.get(values[1]);
        if (row) row.last_polled_at = values[0];
        return [];
      }

      // API Tokens
      if (q.startsWith("INSERT INTO api_tokens")) {
        state.apiTokens.set(values[0], {
          id: values[0],
          token_hash: values[1],
          user_id: values[2],
          org_id: values[3],
          name: values[4],
          created_at: values[5],
          revoked_at: null,
        });
        return [];
      }
      if (q.startsWith("UPDATE api_tokens SET revoked_at =") && q.includes("WHERE org_id =")) {
        for (const t of state.apiTokens.values()) {
          if (t.org_id === values[1] && t.user_id === values[2] && t.revoked_at == null) {
            t.revoked_at = values[0];
          }
        }
        return [];
      }

      // Projects / Tasks / Sync
      if (q.startsWith("SELECT id, sync_level FROM projects WHERE org_id =") && q.includes("git_remote =")) {
        const matched = [...state.projects.values()].find(
          (p) => p.org_id === values[0] && p.git_remote === values[1]
        );
        return matched ? [{ id: matched.id, sync_level: matched.sync_level ?? "metadata_only" }] : [];
      }
      if (q.startsWith("SELECT org_id, sync_level FROM projects WHERE id =")) {
        const p = state.projects.get(values[0]);
        return p ? [{ org_id: p.org_id, sync_level: p.sync_level ?? "metadata_only" }] : [];
      }
      if (q.startsWith("SELECT org_id FROM projects WHERE id =")) {
        const p = state.projects.get(values[0]);
        return p ? [{ org_id: p.org_id }] : [];
      }
      if (q.startsWith("SELECT org_id, project_id, created_by_user_id, title, status FROM tasks WHERE id =")) {
        const t = state.tasks.get(values[0]);
        return t ? [t] : [];
      }
      if (q.startsWith("SELECT org_id FROM tasks WHERE id =")) {
        const t = state.tasks.get(values[0]);
        return t ? [{ org_id: t.org_id }] : [];
      }
      if (q.startsWith("INSERT INTO projects")) {
        state.projects.set(values[0], {
          id: values[0],
          org_id: values[1],
          owner_user_id: values[2],
          created_by: values[3],
          name: values[4],
          root_path: values[5],
          git_remote: values[6] ?? null,
          sync_level: "metadata_only",
          created_at: values[7],
          updated_at: values[8],
        });
        return [];
      }
      if (q.startsWith("SELECT id, org_id FROM tasks WHERE id =")) {
        const t = state.tasks.get(values[0]);
        return t ? [{ id: t.id, org_id: t.org_id }] : [];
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
        });
        return [];
      }
      if (q.startsWith("SELECT id, name, root_path, created_at, updated_at FROM projects")) {
        return [...state.projects.values()].filter((p) => p.org_id === values[0]);
      }
      if (q.includes("FROM tasks t JOIN projects p")) {
        return [...state.tasks.values()]
          .filter((t) => t.org_id === values[0])
          .map((t) => ({ ...t, project_name: state.projects.get(t.project_id)?.name ?? "" }));
      }
      if (q.startsWith("SELECT t.*, p.name AS project_name")) {
        const t = state.tasks.get(values[0]);
        if (!t || t.org_id !== values[1]) return [];
        return [{ ...t, project_name: state.projects.get(t.project_id)?.name ?? "" }];
      }
      if (q.startsWith("SELECT id, created_by_user_id FROM tasks WHERE id =")) {
        const t = state.tasks.get(values[0]);
        if (!t || t.org_id !== values[1]) return [];
        return [{ id: t.id, created_by_user_id: t.created_by_user_id }];
      }
      if (q.startsWith("UPDATE tasks SET title =")) {
        const t = state.tasks.get(values[2]);
        if (t && t.org_id === values[3]) t.title = values[0];
        return [];
      }
      if (q.startsWith("DELETE FROM tasks WHERE id =")) {
        const t = state.tasks.get(values[0]);
        if (t && t.org_id === values[1]) state.tasks.delete(values[0]);
        return [];
      }
      if (q.startsWith("SELECT id FROM projects WHERE id =")) {
        const p = state.projects.get(values[0]);
        return p && p.org_id === values[1] ? [{ id: p.id }] : [];
      }
      if (q.startsWith("SELECT * FROM tasks WHERE project_id =")) {
        return [...state.tasks.values()].filter((t) => t.project_id === values[0] && t.org_id === values[1]);
      }
      if (q.startsWith("SELECT * FROM agent_runs")) return [];
      if (q.startsWith("SELECT id, task_id, project_id")) return [];
      if (q.startsWith("SELECT * FROM checkpoints")) return [];

      return [];
    };

    fn.begin = async (cb) => {
      return cb(makeSql(txOrgId));
    };
    return fn;
  }

  return { state, db: makeSql() };
}

test("crypto hashing uses HMAC pepper and constant-time equality", () => {
  const raw = generateSecretToken();
  const h1 = hashToken(raw);
  assert.notEqual(h1, raw);
  assert.equal(h1.length, 64);
  assert.equal(verifyTokenHash(raw, h1), true);
  assert.equal(verifyTokenHash(generateSecretToken(), h1), false);
  assert.match(generateUserCode(), /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
});

test("magic link is single-use, expires, and rate limits", async () => {
  const { state, db } = createMockDb();
  const res1 = await requestMagicLinkService("Alice@Example.com", "1.2.3.4", db);
  assert.equal(res1.ok, true);
  assert.equal(state.magicLinks.length, 1);

  // Extract raw token by testing a known token record
  const raw = generateSecretToken();
  state.magicLinks.push({
    id: "ml_1",
    email: "alice@example.com",
    token_hash: hashToken(raw),
    expires_at: Date.now() + 60_000,
    used_at: null,
    created_at: Date.now(),
  });

  const verified = await verifyMagicLinkService(raw, { ip: "1.2.3.4" }, db);
  assert.equal(verified.ok, true);
  assert.ok(verified.rawSessionToken);
  // Raw session token must not be stored in DB
  assert.equal(state.sessions.has(verified.rawSessionToken), false);
  assert.equal(state.sessions.has(hashToken(verified.rawSessionToken)), true);

  // Replay fails (single-use)
  const replay = await verifyMagicLinkService(raw, { ip: "1.2.3.4" }, db);
  assert.equal(replay.ok, false);

  // Expired fails
  const expiredRaw = generateSecretToken();
  state.magicLinks.push({
    id: "ml_exp",
    email: "alice@example.com",
    token_hash: hashToken(expiredRaw),
    expires_at: Date.now() - 1000,
    used_at: null,
    created_at: Date.now() - 2000,
  });
  assert.equal((await verifyMagicLinkService(expiredRaw, { ip: "1.2.3.4" }, db)).ok, false);

  // Logout revokes session
  await logoutService(hashToken(verified.rawSessionToken), {}, db);
  assert.notEqual(state.sessions.get(hashToken(verified.rawSessionToken)).revoked_at, null);

  // Rate limit kicks in after limit
  for (let i = 0; i < 5; i++) {
    assert.equal(checkRateLimit("test-rl-key", 5, 60_000).allowed, true);
  }
  assert.equal(checkRateLimit("test-rl-key", 5, 60_000).allowed, false);
});

test("invites enforce role matrix, email match, revocation, and expiry", async () => {
  const { state, db } = createMockDb();
  state.users.set("u_owner", { id: "u_owner", email: "owner@acme.com" });
  state.users.set("u_admin", { id: "u_admin", email: "admin@acme.com" });
  state.users.set("u_bob", { id: "u_bob", email: "bob@acme.com" });

  const org = await createOrganizationService(
    { userId: "u_owner", sessionHash: "sh_1", name: "Acme", slug: "acme" },
    db
  );
  state.memberships.push({ org_id: org.id, user_id: "u_admin", role: "admin", created_at: Date.now() });

  const adminCtx = {
    userId: "u_admin",
    email: "admin@acme.com",
    orgId: org.id,
    orgName: "Acme",
    role: "admin",
  };
  const ownerCtx = {
    userId: "u_owner",
    email: "owner@acme.com",
    orgId: org.id,
    orgName: "Acme",
    role: "owner",
  };

  // Admin cannot invite admin
  await assert.rejects(
    () => createInviteService(adminCtx, { email: "bob@acme.com", role: "admin" }, db),
    (err) => err.status === 403
  );

  // Owner invites bob as member
  await createInviteService(ownerCtx, { email: "bob@acme.com", role: "member" }, db);
  const invRecord = state.invites[state.invites.length - 1];

  // Replace token hash with known raw token to test accept/revoke
  const rawInv = generateSecretToken();
  invRecord.token_hash = hashToken(rawInv);

  // Wrong email rejected
  await assert.rejects(
    () =>
      acceptInviteService(
        { rawToken: rawInv, userId: "u_other", verifiedEmail: "other@acme.com", sessionHash: "sh_2" },
        db
      ),
    (err) => err.status === 403
  );

  // Correct email succeeds
  const accepted = await acceptInviteService(
    { rawToken: rawInv, userId: "u_bob", verifiedEmail: "bob@acme.com", sessionHash: "sh_2" },
    db
  );
  assert.equal(accepted.orgId, org.id);
  assert.equal(accepted.role, "member");

  // Revoked invite cannot be accepted
  await createInviteService(ownerCtx, { email: "new@acme.com", role: "member" }, db);
  const inv2 = state.invites[state.invites.length - 1];
  const raw2 = generateSecretToken();
  inv2.token_hash = hashToken(raw2);
  await revokeInviteService(ownerCtx, inv2.id, db);
  await assert.rejects(
    () =>
      acceptInviteService(
        { rawToken: raw2, userId: "u_new", verifiedEmail: "new@acme.com", sessionHash: "sh_3" },
        db
      ),
    (err) => err.status === 404
  );

  // Last owner cannot leave or be demoted
  await assert.rejects(
    () => leaveOrgService(ownerCtx, db),
    (err) => err.status === 403
  );
  await assert.rejects(
    () => changeMemberRoleService(ownerCtx, "u_owner", "admin", db),
    (err) => err.status === 403
  );

  // Removing member revokes their API tokens
  state.apiTokens.set("tok_bob", {
    id: "tok_bob",
    user_id: "u_bob",
    org_id: org.id,
    token_hash: "h",
    revoked_at: null,
  });
  await removeMemberService(ownerCtx, "u_bob", db);
  assert.notEqual(state.apiTokens.get("tok_bob").revoked_at, null);
});

test("device flow handles pending, slow_down, approved single-use token, denied, and expired", async () => {
  const { state, db } = createMockDb();
  state.memberships.push({ org_id: "org_1", user_id: "u_1", role: "owner", created_at: Date.now() });

  const started = await createDeviceCodeService(db);
  assert.ok(started.device_code);
  assert.match(started.user_code, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);

  // 1st poll -> authorization_pending
  const p1 = await pollDeviceTokenService(started.device_code, "10.0.0.1", db);
  assert.equal(p1.status, 400);
  assert.equal(p1.error, "authorization_pending");

  // Immediate 2nd poll -> slow_down
  const p2 = await pollDeviceTokenService(started.device_code, "10.0.0.1", db);
  assert.equal(p2.status, 400);
  assert.equal(p2.error, "slow_down");

  // Approve and reset last_polled_at so next poll is allowed
  await approveDeviceCodeService(
    { userId: "u_1", orgId: "org_1", userCode: started.user_code, decision: "approve" },
    db
  );
  state.deviceCodes.get(hashToken(started.device_code)).last_polled_at = Date.now() - 10_000;

  const p3 = await pollDeviceTokenService(started.device_code, "10.0.0.1", db);
  assert.equal(p3.status, 200);
  assert.ok(p3.access_token);
  // Raw token never stored in DB
  assert.equal([...state.apiTokens.values()][0].token_hash, hashToken(p3.access_token));

  // Replay of same device code fails (single-use)
  const p4 = await pollDeviceTokenService(started.device_code, "10.0.0.1", db);
  assert.equal(p4.status, 400);
  assert.equal(p4.error, "expired_token");

  // Denied flow
  const denied = await createDeviceCodeService(db);
  await approveDeviceCodeService(
    { userId: "u_1", orgId: "org_1", userCode: denied.user_code, decision: "deny" },
    db
  );
  const pd = await pollDeviceTokenService(denied.device_code, "10.0.0.2", db);
  assert.equal(pd.status, 403);
  assert.equal(pd.error, "access_denied");
});

test("strict tenant isolation across dashboard, tasks, and sync push/pull", async () => {
  const { state, db } = createMockDb();
  const orgACtx = { userId: "u_a", email: "a@a.com", orgId: "org_a", orgName: "Org A", role: "member" };
  const orgBCtx = { userId: "u_b", email: "b@b.com", orgId: "org_b", orgName: "Org B", role: "owner" };

  await pushSyncService(
    orgACtx,
    {
      project: { id: "proj_a", name: "Proj A", rootPath: "/a" },
      tasks: [{ id: "task_a", project_id: "proj_a", title: "Task A", created_at: 1, updated_at: 1 }],
      agentRuns: [],
      events: [],
      checkpoints: [],
    },
    db
  );
  assert.equal(state.lastTxOrgId, "org_a");

  // Org B cannot see Org A's dashboard projects/tasks
  const dashB = await getDashboardService(orgBCtx, {}, db);
  assert.equal(dashB.projects.length, 0);
  assert.equal(dashB.tasks.length, 0);

  // Org B cannot read, rename, delete, or pull Org A's task/project
  await assert.rejects(
    () => getTaskDetailService(orgBCtx, "task_a", { limit: 25, offset: 0, eventsOnly: false }, db),
    (err) => err.status === 404
  );
  await assert.rejects(
    () => renameTaskService(orgBCtx, "task_a", "Hacked", db),
    (err) => err.status === 404
  );
  await assert.rejects(
    () => deleteTaskService(orgBCtx, "task_a", db),
    (err) => err.status === 404
  );
  await assert.rejects(
    () => pullSyncService(orgBCtx, "proj_a", 0, null, 200, db),
    (err) => err.status === 404
  );

  // Cross-org sync push upsert by client-chosen ID is rejected
  const crossProj = await pushSyncRepo(
    "org_b",
    "u_b",
    null,
    "owner",
    {
      project: { id: "proj_a", name: "Hijack", rootPath: "/hijack" },
      tasks: [],
      agentRuns: [],
      events: [],
      checkpoints: [],
    },
    db
  );
  assert.equal(crossProj.accepted, 0);
  assert.equal(crossProj.rejected, 1);
  assert.equal(state.projects.get("proj_a").org_id, "org_a");

  const crossTask = await pushSyncRepo(
    "org_b",
    "u_b",
    null,
    "owner",
    {
      project: { id: "proj_b", name: "Proj B", rootPath: "/b" },
      tasks: [{ id: "task_a", project_id: "proj_b", title: "Hijack", created_at: 1, updated_at: 2 }],
      agentRuns: [],
      events: [],
      checkpoints: [],
    },
    db
  );
  assert.equal(crossTask.accepted, 0);
  assert.equal(crossTask.rejected, 1);
  assert.equal(state.tasks.get("task_a").org_id, "org_a");
});

test("CLI credentials storage isolates secrets from config.json and clears cleanly", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aiwork-creds-"));
  process.env.AIWORK_CREDENTIALS_PATH = path.join(tmpDir, "credentials.json");
  process.env.AIWORK_CONFIG_PATH = path.join(tmpDir, "config.json");

  syncPkg.saveCredentials({
    apiBaseUrl: "http://localhost:3000",
    accessToken: "secret-cli-token",
    userId: "u1",
    email: "u@acme.com",
    orgId: "o1",
    orgName: "Acme",
  });
  syncPkg.saveConfig({ apiBaseUrl: "http://localhost:3000", email: "u@acme.com" });

  assert.equal(syncPkg.loadCredentials().accessToken, "secret-cli-token");
  const cfgRaw = fs.readFileSync(process.env.AIWORK_CONFIG_PATH, "utf8");
  assert.equal(cfgRaw.includes("secret-cli-token"), false);

  syncPkg.clearCredentials();
  assert.equal(syncPkg.loadCredentials(), null);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("same gitRemote in the same org merges teammates into one shared projectId", async () => {
  const { state, db } = createMockDb();
  const res1 = await pushSyncRepo(
    "org_team",
    "u_alice",
    null,
    "member",
    {
      project: {
        id: "local_proj_alice",
        name: "app",
        rootPath: "/alice/app",
        gitRemote: "github.com/acme/app",
      },
      tasks: [{ id: "task_alice", project_id: "local_proj_alice", title: "Alice task", created_at: 1, updated_at: 1 }],
      agentRuns: [],
      events: [],
      checkpoints: [],
    },
    db
  );
  assert.equal(res1.projectId, "local_proj_alice");

  const res2 = await pushSyncRepo(
    "org_team",
    "u_bob",
    null,
    "member",
    {
      project: {
        id: "local_proj_bob",
        name: "app",
        rootPath: "/bob/app",
        gitRemote: "github.com/acme/app",
      },
      tasks: [{ id: "task_bob", project_id: "local_proj_bob", title: "Bob task", created_at: 2, updated_at: 2 }],
      agentRuns: [],
      events: [],
      checkpoints: [],
    },
    db
  );
  assert.equal(res2.projectId, "local_proj_alice");
  assert.equal(state.tasks.get("task_bob").project_id, "local_proj_alice");

  // Different org with the same gitRemote remains isolated
  const resOther = await pushSyncRepo(
    "org_other",
    "u_eve",
    null,
    "owner",
    {
      project: {
        id: "local_proj_eve",
        name: "app",
        rootPath: "/eve/app",
        gitRemote: "github.com/acme/app",
      },
      tasks: [],
      agentRuns: [],
      events: [],
      checkpoints: [],
    },
    db
  );
  assert.equal(resOther.projectId, "local_proj_eve");
});
