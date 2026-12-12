import test from "node:test";
import assert from "node:assert/strict";
import { ACTIONS, PERMISSION_MATRIX, ROLES, can } from "../dist/index.js";

test("permission matrix covers every role x action", () => {
  const expected = {
    "org:view": { owner: true, admin: true, member: true },
    "project:create": { owner: true, admin: true, member: true },
    "project:update": { owner: true, admin: true, member: false },
    "project:set_sync_level": { owner: true, admin: true, member: false },
    "project:manage_remotes": { owner: true, admin: true, member: false },
    "project:archive": { owner: true, admin: true, member: false },
    "project:delete": { owner: true, admin: true, member: false },
    "sync:own": { owner: true, admin: true, member: true },
    "sync:pause": { owner: true, admin: true, member: true },
    "task:view": { owner: true, admin: true, member: true },
    "task:contribute": { owner: true, admin: true, member: true },
    "task:rename_own": { owner: true, admin: true, member: true },
    "task:delete_own": { owner: true, admin: true, member: true },
    "task:mark_done": { owner: true, admin: true, member: true },
    "task:set_private": { owner: true, admin: true, member: true },
    "task:rename_any": { owner: true, admin: true, member: false },
    "task:delete_any": { owner: true, admin: true, member: false },
    "invite:member": { owner: true, admin: true, member: false },
    "invite:admin": { owner: true, admin: false, member: false },
    "member:remove_member": { owner: true, admin: true, member: false },
    "member:remove_admin": { owner: true, admin: false, member: false },
    "member:change_role": { owner: true, admin: false, member: false },
    "org:rename": { owner: true, admin: true, member: false },
    "audit:view": { owner: true, admin: true, member: false },
    "billing:manage": { owner: true, admin: false, member: false },
    "org:transfer_ownership": { owner: true, admin: false, member: false },
    "org:delete": { owner: true, admin: false, member: false },
    "tokens:manage_own": { owner: true, admin: true, member: true },
    "org:leave": { owner: true, admin: true, member: true },
  };

  for (const action of ACTIONS) {
    assert.ok(PERMISSION_MATRIX[action], `missing matrix entry for ${action}`);
    for (const role of ROLES) {
      const ctx = action === "org:leave" && role === "owner" ? { ownerCount: 2 } : {};
      assert.equal(
        can(role, action, ctx),
        expected[action][role],
        `mismatch for role=${role} action=${action}`
      );
    }
  }
});

test("invariants: last owner, self-role-change, and admin-on-admin/owner", () => {
  // Last owner cannot leave or be removed or demoted
  assert.equal(can("owner", "org:leave", { ownerCount: 1 }), false);
  assert.equal(can("owner", "org:leave", { ownerCount: 2 }), true);
  assert.equal(
    can("owner", "member:remove_admin", { targetRole: "owner", ownerCount: 1 }),
    false
  );
  assert.equal(
    can("owner", "member:change_role", {
      actorUserId: "u1",
      targetUserId: "u2",
      targetRole: "owner",
      ownerCount: 1,
    }),
    false
  );

  // Nobody can change their own role
  assert.equal(
    can("owner", "member:change_role", {
      actorUserId: "u1",
      targetUserId: "u1",
      targetRole: "owner",
      ownerCount: 2,
    }),
    false
  );

  // Admin can never act on owner or another admin
  assert.equal(
    can("admin", "member:remove_member", { targetRole: "admin" }),
    false
  );
  assert.equal(
    can("admin", "member:remove_member", { targetRole: "owner" }),
    false
  );
  assert.equal(
    can("admin", "member:remove_member", { targetRole: "member" }),
    true
  );

  // Own-task check blocks member from renaming another user's task
  assert.equal(
    can("member", "task:rename_own", { actorUserId: "u1", resourceOwnerUserId: "u2" }),
    false
  );
  assert.equal(
    can("member", "task:rename_own", { actorUserId: "u1", resourceOwnerUserId: "u1" }),
    true
  );

  // task:mark_done allows author, owner, admin
  assert.equal(
    can("member", "task:mark_done", { actorUserId: "u1", resourceOwnerUserId: "u2" }),
    false
  );
  assert.equal(
    can("admin", "task:mark_done", { actorUserId: "u1", resourceOwnerUserId: "u2" }),
    true
  );
  assert.equal(
    can("owner", "task:mark_done", { actorUserId: "u1", resourceOwnerUserId: "u2" }),
    true
  );

  // task:set_private and sync:pause are author-only (even owner/admin cannot act on others)
  assert.equal(
    can("owner", "task:set_private", { actorUserId: "u1", resourceOwnerUserId: "u2" }),
    false
  );
  assert.equal(
    can("admin", "sync:pause", { actorUserId: "u1", targetUserId: "u2" }),
    false
  );
  assert.equal(
    can("member", "task:set_private", { actorUserId: "u1", resourceOwnerUserId: "u1" }),
    true
  );
});
