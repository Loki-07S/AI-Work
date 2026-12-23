export const ROLES = ["owner", "admin", "member"] as const;
export type Role = (typeof ROLES)[number];

export const ACTIONS = [
  "org:view",
  "project:create",
  "project:update",
  "project:set_sync_level",
  "project:manage_remotes",
  "project:archive",
  "project:delete",
  "sync:own",
  "sync:pause",
  "task:view",
  "task:contribute",
  "task:rename_own",
  "task:delete_own",
  "task:mark_done",
  "task:set_private",
  "task:rename_any",
  "task:delete_any",
  "intelligence:retry_own",
  "intelligence:retry_any",
  "decision:review_own",
  "decision:review_any",
  "decision:edit_own",
  "decision:edit_any",
  "invite:member",
  "invite:admin",
  "member:remove_member",
  "member:remove_admin",
  "member:change_role",
  "org:rename",
  "audit:view",
  "billing:manage",
  "org:transfer_ownership",
  "org:delete",
  "tokens:manage_own",
  "org:leave",
] as const;

export type Action = (typeof ACTIONS)[number];

export const PERMISSION_MATRIX: Record<Action, readonly Role[]> = {
  "org:view": ["owner", "admin", "member"],
  "project:create": ["owner", "admin", "member"],
  "project:update": ["owner", "admin"],
  "project:set_sync_level": ["owner", "admin"],
  "project:manage_remotes": ["owner", "admin"],
  "project:archive": ["owner", "admin"],
  "project:delete": ["owner", "admin"],
  "sync:own": ["owner", "admin", "member"],
  "sync:pause": ["owner", "admin", "member"],
  "task:view": ["owner", "admin", "member"],
  "task:contribute": ["owner", "admin", "member"],
  "task:rename_own": ["owner", "admin", "member"],
  "task:delete_own": ["owner", "admin", "member"],
  "task:mark_done": ["owner", "admin", "member"],
  "task:set_private": ["owner", "admin", "member"],
  "task:rename_any": ["owner", "admin"],
  "task:delete_any": ["owner", "admin"],
  "intelligence:retry_own": ["owner", "admin", "member"],
  "intelligence:retry_any": ["owner", "admin"],
  "decision:review_own": ["owner", "admin", "member"],
  "decision:review_any": ["owner", "admin"],
  "decision:edit_own": ["owner", "admin", "member"],
  "decision:edit_any": ["owner", "admin"],
  "invite:member": ["owner", "admin"],
  "invite:admin": ["owner"],
  "member:remove_member": ["owner", "admin"],
  "member:remove_admin": ["owner"],
  "member:change_role": ["owner"],
  "org:rename": ["owner", "admin"],
  "audit:view": ["owner", "admin"],
  "billing:manage": ["owner"],
  "org:transfer_ownership": ["owner"],
  "org:delete": ["owner"],
  "tokens:manage_own": ["owner", "admin", "member"],
  "org:leave": ["owner", "admin", "member"],
};

export type AuthzContext = {
  actorUserId?: string;
  targetUserId?: string;
  targetRole?: Role;
  resourceOwnerUserId?: string | null;
  ownerCount?: number;
};

export function can(role: Role, action: Action, ctx: AuthzContext = {}): boolean {
  const allowed = PERMISSION_MATRIX[action];
  if (!allowed || !allowed.includes(role)) {
    return false;
  }

  // Own-resource checks
  if (
    action === "task:rename_own" ||
    action === "task:delete_own" ||
    action === "intelligence:retry_own" ||
    action === "decision:review_own" ||
    action === "decision:edit_own"
  ) {
    if (
      ctx.actorUserId &&
      ctx.resourceOwnerUserId &&
      ctx.actorUserId !== ctx.resourceOwnerUserId
    ) {
      return false;
    }
  }

  // Author, owner, or admin can mark a task done
  if (action === "task:mark_done" && role === "member") {
    if (
      ctx.actorUserId &&
      ctx.resourceOwnerUserId &&
      ctx.actorUserId !== ctx.resourceOwnerUserId
    ) {
      return false;
    }
  }

  // Author-only privacy controls (even owner/admin cannot toggle another user's private/pause)
  if (action === "task:set_private") {
    if (
      ctx.actorUserId &&
      ctx.resourceOwnerUserId &&
      ctx.actorUserId !== ctx.resourceOwnerUserId
    ) {
      return false;
    }
  }
  if (action === "sync:pause") {
    if (ctx.actorUserId && ctx.targetUserId && ctx.actorUserId !== ctx.targetUserId) {
      return false;
    }
  }

  // Self-change invariant: nobody can change their own role
  if (action === "member:change_role") {
    if (ctx.actorUserId && ctx.targetUserId && ctx.actorUserId === ctx.targetUserId) {
      return false;
    }
    // Last-owner invariant: last owner cannot be demoted
    if (ctx.targetRole === "owner" && (ctx.ownerCount ?? 1) <= 1) {
      return false;
    }
  }

  // Admin can never act on an owner or another admin
  if (role === "admin" && (ctx.targetRole === "owner" || ctx.targetRole === "admin")) {
    if (
      action === "member:remove_member" ||
      action === "member:remove_admin" ||
      action === "member:change_role"
    ) {
      return false;
    }
  }

  // Last-owner invariant: last owner cannot be removed or leave without transferring
  if (action === "member:remove_admin" || action === "member:remove_member") {
    if (ctx.targetRole === "owner" && (ctx.ownerCount ?? 1) <= 1) {
      return false;
    }
    if (role !== "owner" && ctx.targetRole === "owner") {
      return false;
    }
  }

  if (action === "org:leave") {
    if (role === "owner" && (ctx.ownerCount ?? 1) <= 1) {
      return false;
    }
  }

  return true;
}
