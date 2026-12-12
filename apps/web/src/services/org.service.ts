import { can, type Role } from "@aiwork/authz";
import { recordAudit } from "@/lib/audit";
import { getSql, type SqlClient } from "@/lib/db";
import type { TenantContext } from "@/lib/tenant";
import {
  countOwnersRepo,
  createOrganizationRepo,
  getMembershipRepo,
  getOrgBillingInfoRepo,
  listAuditLogRepo,
  listMembersRepo,
  listUserOrgs,
  removeMemberRepo,
  renameOrgRepo,
  setOrgStripeCustomerIdRepo,
  softDeleteOrgRepo,
  switchActiveOrgRepo,
  transferOwnershipRepo,
  updateMemberRoleRepo,
} from "@/repos/org.repo";

export class ServiceError extends Error {
  constructor(
    public readonly status: 400 | 401 | 403 | 404 | 409 | 429,
    message: string
  ) {
    super(message);
  }
}

export async function createOrganizationService(
  args: { userId: string; sessionHash: string; name: string; slug: string; ip?: string | null },
  sqlOverride?: SqlClient
) {
  const db = sqlOverride ?? getSql();
  const org = await createOrganizationRepo(
    { name: args.name.trim(), slug: args.slug.trim().toLowerCase(), createdBy: args.userId },
    db
  );
  await switchActiveOrgRepo(args.sessionHash, args.userId, org.id, db);
  await recordAudit(db, {
    orgId: org.id,
    actorUserId: args.userId,
    action: "org.created",
    targetType: "organization",
    targetId: org.id,
    metadata: { name: org.name, slug: org.slug },
    ip: args.ip,
  });
  return org;
}

export async function switchOrgService(
  args: { userId: string; sessionHash: string; orgId: string },
  sqlOverride?: SqlClient
): Promise<boolean> {
  return switchActiveOrgRepo(args.sessionHash, args.userId, args.orgId, sqlOverride);
}

export async function listMyOrgsService(userId: string, sqlOverride?: SqlClient) {
  return listUserOrgs(userId, sqlOverride);
}

export async function renameOrgService(
  ctx: TenantContext,
  name: string,
  sqlOverride?: SqlClient
): Promise<void> {
  if (!can(ctx.role, "org:rename")) {
    throw new ServiceError(403, "Forbidden");
  }
  const db = sqlOverride ?? getSql();
  await renameOrgRepo(ctx.orgId, name.trim(), db);
  await recordAudit(db, {
    orgId: ctx.orgId,
    actorUserId: ctx.userId,
    action: "org.renamed",
    targetType: "organization",
    targetId: ctx.orgId,
    metadata: { name: name.trim() },
    ip: ctx.ip,
  });
}

export async function deleteOrgService(
  ctx: TenantContext,
  confirmName: string,
  sqlOverride?: SqlClient
): Promise<void> {
  if (!can(ctx.role, "org:delete")) {
    throw new ServiceError(403, "Forbidden");
  }
  if (confirmName.trim() !== ctx.orgName) {
    throw new ServiceError(400, "Confirmation name does not match");
  }
  const db = sqlOverride ?? getSql();
  await recordAudit(db, {
    orgId: ctx.orgId,
    actorUserId: ctx.userId,
    action: "org.deleted",
    targetType: "organization",
    targetId: ctx.orgId,
    ip: ctx.ip,
  });
  await softDeleteOrgRepo(ctx.orgId, db);
}

export async function transferOwnershipService(
  ctx: TenantContext,
  targetUserId: string,
  sqlOverride?: SqlClient
): Promise<void> {
  if (!can(ctx.role, "org:transfer_ownership")) {
    throw new ServiceError(403, "Forbidden");
  }
  if (targetUserId === ctx.userId) {
    throw new ServiceError(400, "Already owner");
  }
  const db = sqlOverride ?? getSql();
  const target = await getMembershipRepo(ctx.orgId, targetUserId, db);
  if (!target) {
    throw new ServiceError(404, "Member not found");
  }
  await transferOwnershipRepo(ctx.orgId, ctx.userId, targetUserId, db);
  await recordAudit(db, {
    orgId: ctx.orgId,
    actorUserId: ctx.userId,
    action: "org.ownership_transferred",
    targetType: "user",
    targetId: targetUserId,
    ip: ctx.ip,
  });
}

export async function leaveOrgService(
  ctx: TenantContext,
  sqlOverride?: SqlClient
): Promise<void> {
  const db = sqlOverride ?? getSql();
  const ownerCount = await countOwnersRepo(ctx.orgId, db);
  if (!can(ctx.role, "org:leave", { ownerCount })) {
    throw new ServiceError(403, "Transfer ownership before leaving");
  }
  await removeMemberRepo(ctx.orgId, ctx.userId, db);
  await recordAudit(db, {
    orgId: ctx.orgId,
    actorUserId: ctx.userId,
    action: "member.left",
    targetType: "user",
    targetId: ctx.userId,
    ip: ctx.ip,
  });
}

export async function listMembersService(ctx: TenantContext, sqlOverride?: SqlClient) {
  if (!can(ctx.role, "org:view")) {
    throw new ServiceError(403, "Forbidden");
  }
  return listMembersRepo(ctx.orgId, sqlOverride);
}

export async function changeMemberRoleService(
  ctx: TenantContext,
  targetUserId: string,
  newRole: Role,
  sqlOverride?: SqlClient
): Promise<void> {
  const db = sqlOverride ?? getSql();
  const target = await getMembershipRepo(ctx.orgId, targetUserId, db);
  if (!target) {
    throw new ServiceError(404, "Member not found");
  }
  const ownerCount = await countOwnersRepo(ctx.orgId, db);
  if (
    !can(ctx.role, "member:change_role", {
      actorUserId: ctx.userId,
      targetUserId,
      targetRole: target.role,
      ownerCount,
    })
  ) {
    throw new ServiceError(403, "Forbidden");
  }
  await updateMemberRoleRepo(ctx.orgId, targetUserId, newRole, db);
  await recordAudit(db, {
    orgId: ctx.orgId,
    actorUserId: ctx.userId,
    action: "member.role_changed",
    targetType: "user",
    targetId: targetUserId,
    metadata: { from: target.role, to: newRole },
    ip: ctx.ip,
  });
}

export async function removeMemberService(
  ctx: TenantContext,
  targetUserId: string,
  sqlOverride?: SqlClient
): Promise<void> {
  const db = sqlOverride ?? getSql();
  const target = await getMembershipRepo(ctx.orgId, targetUserId, db);
  if (!target) {
    throw new ServiceError(404, "Member not found");
  }
  const ownerCount = await countOwnersRepo(ctx.orgId, db);
  const action = target.role === "admin" || target.role === "owner" ? "member:remove_admin" : "member:remove_member";
  if (
    !can(ctx.role, action, {
      actorUserId: ctx.userId,
      targetUserId,
      targetRole: target.role,
      ownerCount,
    })
  ) {
    throw new ServiceError(403, "Forbidden");
  }
  await removeMemberRepo(ctx.orgId, targetUserId, db);
  await recordAudit(db, {
    orgId: ctx.orgId,
    actorUserId: ctx.userId,
    action: "member.removed",
    targetType: "user",
    targetId: targetUserId,
    metadata: { role: target.role },
    ip: ctx.ip,
  });
}

export async function listAuditLogService(ctx: TenantContext, sqlOverride?: SqlClient) {
  if (!can(ctx.role, "audit:view")) {
    throw new ServiceError(403, "Forbidden");
  }
  return listAuditLogRepo(ctx.orgId, 100, sqlOverride);
}

export async function getBillingContextService(ctx: TenantContext, sqlOverride?: SqlClient) {
  if (!can(ctx.role, "billing:manage")) {
    throw new ServiceError(403, "Forbidden");
  }
  const info = await getOrgBillingInfoRepo(ctx.orgId, ctx.userId, sqlOverride);
  if (!info) throw new ServiceError(404, "Organization not found");
  return info;
}

export async function setOrgStripeCustomerService(
  ctx: TenantContext,
  customerId: string,
  sqlOverride?: SqlClient
) {
  if (!can(ctx.role, "billing:manage")) {
    throw new ServiceError(403, "Forbidden");
  }
  await setOrgStripeCustomerIdRepo(ctx.orgId, customerId, sqlOverride);
}
