import type { Role } from "@aiwork/authz";
import { getSql, newId, nowMs, withTenantTx, type SqlClient } from "@/lib/db";

export async function listUserOrgs(userId: string, sqlOverride?: SqlClient) {
  const db = sqlOverride ?? getSql();
  return db`
    SELECT o.id, o.name, o.slug, o.plan, m.role
    FROM memberships m
    JOIN organizations o ON o.id = m.org_id
    WHERE m.user_id = ${userId} AND o.deleted_at IS NULL
    ORDER BY m.created_at ASC
  `;
}

export async function createOrganizationRepo(
  args: { name: string; slug: string; createdBy: string },
  sqlOverride?: SqlClient
): Promise<{ id: string; name: string; slug: string }> {
  const db = sqlOverride ?? getSql();
  const id = newId();
  const now = nowMs();
  await db.begin(async (tx) => {
    await tx`
      INSERT INTO organizations (id, name, slug, created_by, plan, created_at)
      VALUES (${id}, ${args.name}, ${args.slug}, ${args.createdBy}, 'free', ${now})
    `;
    await tx`
      INSERT INTO memberships (org_id, user_id, role, created_at)
      VALUES (${id}, ${args.createdBy}, 'owner', ${now})
    `;
  });
  return { id, name: args.name, slug: args.slug };
}

export async function switchActiveOrgRepo(
  sessionHash: string,
  userId: string,
  orgId: string,
  sqlOverride?: SqlClient
): Promise<boolean> {
  const db = sqlOverride ?? getSql();
  const rows = await db`
    SELECT m.org_id FROM memberships m
    JOIN organizations o ON o.id = m.org_id
    WHERE m.user_id = ${userId} AND m.org_id = ${orgId} AND o.deleted_at IS NULL
    LIMIT 1
  `;
  if (!rows[0]) return false;
  await db`UPDATE sessions SET active_org_id = ${orgId} WHERE token_hash = ${sessionHash}`;
  return true;
}

export async function listMembersRepo(orgId: string, sqlOverride?: SqlClient) {
  const db = sqlOverride ?? getSql();
  return db`
    SELECT u.id AS user_id, u.email, u.name, m.role, m.created_at
    FROM memberships m
    JOIN users u ON u.id = m.user_id
    WHERE m.org_id = ${orgId}
    ORDER BY m.created_at ASC
  `;
}

export async function getMembershipRepo(
  orgId: string,
  userId: string,
  sqlOverride?: SqlClient
): Promise<{ role: Role } | null> {
  const db = sqlOverride ?? getSql();
  const rows = await db`
    SELECT role FROM memberships WHERE org_id = ${orgId} AND user_id = ${userId} LIMIT 1
  `;
  return (rows[0] as { role: Role } | undefined) ?? null;
}

export async function countOwnersRepo(orgId: string, sqlOverride?: SqlClient): Promise<number> {
  const db = sqlOverride ?? getSql();
  const rows = await db`
    SELECT COUNT(*)::int AS c FROM memberships WHERE org_id = ${orgId} AND role = 'owner'
  `;
  return (rows[0] as { c: number } | undefined)?.c ?? 0;
}

export async function updateMemberRoleRepo(
  orgId: string,
  userId: string,
  role: Role,
  sqlOverride?: SqlClient
): Promise<void> {
  const db = sqlOverride ?? getSql();
  await db`UPDATE memberships SET role = ${role} WHERE org_id = ${orgId} AND user_id = ${userId}`;
}

export async function removeMemberRepo(
  orgId: string,
  userId: string,
  sqlOverride?: SqlClient
): Promise<void> {
  const db = sqlOverride ?? getSql();
  const now = nowMs();
  await db.begin(async (tx) => {
    await tx`DELETE FROM memberships WHERE org_id = ${orgId} AND user_id = ${userId}`;
    await tx`
      UPDATE api_tokens SET revoked_at = ${now}
      WHERE org_id = ${orgId} AND user_id = ${userId} AND revoked_at IS NULL
    `;
    await tx`
      UPDATE sessions SET active_org_id = NULL, revoked_at = ${now}
      WHERE user_id = ${userId} AND active_org_id = ${orgId} AND revoked_at IS NULL
    `;
  });
  await withTenantTx(
    orgId,
    async (tx) => {
      await tx`
        UPDATE devices SET revoked_at = ${now}
        WHERE org_id = ${orgId} AND user_id = ${userId} AND revoked_at IS NULL
      `;
    },
    db
  );
}

export async function renameOrgRepo(
  orgId: string,
  name: string,
  sqlOverride?: SqlClient
): Promise<void> {
  const db = sqlOverride ?? getSql();
  await db`UPDATE organizations SET name = ${name} WHERE id = ${orgId} AND deleted_at IS NULL`;
}

export async function softDeleteOrgRepo(
  orgId: string,
  sqlOverride?: SqlClient
): Promise<void> {
  const db = sqlOverride ?? getSql();
  const now = nowMs();
  await db.begin(async (tx) => {
    await tx`UPDATE organizations SET deleted_at = ${now} WHERE id = ${orgId}`;
    await tx`UPDATE api_tokens SET revoked_at = ${now} WHERE org_id = ${orgId} AND revoked_at IS NULL`;
    await tx`UPDATE sessions SET active_org_id = NULL WHERE active_org_id = ${orgId}`;
  });
}

export async function transferOwnershipRepo(
  orgId: string,
  fromUserId: string,
  toUserId: string,
  sqlOverride?: SqlClient
): Promise<void> {
  const db = sqlOverride ?? getSql();
  await db.begin(async (tx) => {
    await tx`UPDATE memberships SET role = 'owner' WHERE org_id = ${orgId} AND user_id = ${toUserId}`;
    await tx`UPDATE memberships SET role = 'admin' WHERE org_id = ${orgId} AND user_id = ${fromUserId}`;
  });
}

export async function listAuditLogRepo(orgId: string, limit = 100, sqlOverride?: SqlClient) {
  const db = sqlOverride ?? getSql();
  return db`
    SELECT a.id, a.action, a.actor_user_id, u.email AS actor_email,
           a.target_type, a.target_id, a.metadata_json, a.ip, a.created_at
    FROM audit_log a
    LEFT JOIN users u ON u.id = a.actor_user_id
    WHERE a.org_id = ${orgId}
    ORDER BY a.created_at DESC
    LIMIT ${limit}
  `;
}

export async function getOrgBillingInfoRepo(
  orgId: string,
  userId: string,
  sqlOverride?: SqlClient
): Promise<{ stripe_customer_id: string | null; email: string } | null> {
  const db = sqlOverride ?? getSql();
  const rows = await db`
    SELECT o.stripe_customer_id, u.email
    FROM organizations o
    JOIN users u ON u.id = ${userId}
    WHERE o.id = ${orgId} AND o.deleted_at IS NULL
    LIMIT 1
  `;
  return (rows[0] as { stripe_customer_id: string | null; email: string } | undefined) ?? null;
}

export async function setOrgStripeCustomerIdRepo(
  orgId: string,
  customerId: string,
  sqlOverride?: SqlClient
): Promise<void> {
  const db = sqlOverride ?? getSql();
  await db`UPDATE organizations SET stripe_customer_id = ${customerId} WHERE id = ${orgId}`;
}
