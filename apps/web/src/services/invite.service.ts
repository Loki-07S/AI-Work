import { can, type Role } from "@aiwork/authz";
import { recordAudit } from "@/lib/audit";
import { generateSecretToken, hashToken } from "@/lib/crypto";
import { getSql, newId, nowMs, type SqlClient } from "@/lib/db";
import { sendEmail } from "@/lib/email";
import { getAppUrl } from "@/lib/env";
import { checkRateLimit } from "@/lib/rate-limit";
import type { TenantContext } from "@/lib/tenant";
import { ServiceError } from "./org.service";

const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export async function listInvitesService(ctx: TenantContext, sqlOverride?: SqlClient) {
  if (!can(ctx.role, "invite:member")) {
    throw new ServiceError(403, "Forbidden");
  }
  const db = sqlOverride ?? getSql();
  return db`
    SELECT id, email, role, expires_at, accepted_at, revoked_at, created_at
    FROM invites
    WHERE org_id = ${ctx.orgId} AND accepted_at IS NULL AND revoked_at IS NULL
    ORDER BY created_at DESC
  `;
}

export async function createInviteService(
  ctx: TenantContext,
  args: { email: string; role: Role },
  sqlOverride?: SqlClient
) {
  if (args.role === "owner") {
    throw new ServiceError(400, "Cannot invite as owner directly");
  }
  const action = args.role === "admin" ? "invite:admin" : "invite:member";
  if (!can(ctx.role, action)) {
    throw new ServiceError(403, "Forbidden");
  }

  const db = sqlOverride ?? getSql();
  const id = newId();
  const rawToken = generateSecretToken();
  const tokenHash = hashToken(rawToken);
  const now = nowMs();
  const expiresAt = now + INVITE_TTL_MS;
  const email = args.email.trim().toLowerCase();

  await db`
    INSERT INTO invites (id, org_id, email, role, token_hash, invited_by, expires_at, created_at)
    VALUES (${id}, ${ctx.orgId}, ${email}, ${args.role}, ${tokenHash}, ${ctx.userId}, ${expiresAt}, ${now})
  `;

  const link = `${getAppUrl()}/invite/${encodeURIComponent(rawToken)}`;
  await sendEmail({
    to: email,
    subject: `Join ${ctx.orgName} on AIWork`,
    text: `You were invited to ${ctx.orgName} as ${args.role}. Open: ${link}`,
    html: `<p>You were invited to <strong>${ctx.orgName}</strong> as <strong>${args.role}</strong>.</p><p><a href="${link}">Accept invite</a></p>`,
    devLinkForConsole: link,
  });

  await recordAudit(db, {
    orgId: ctx.orgId,
    actorUserId: ctx.userId,
    action: "invite.sent",
    targetType: "invite",
    targetId: id,
    metadata: { role: args.role },
    ip: ctx.ip,
  });

  return { id, email, role: args.role, expiresAt };
}

export async function resendInviteService(
  ctx: TenantContext,
  inviteId: string,
  sqlOverride?: SqlClient
) {
  if (!can(ctx.role, "invite:member")) {
    throw new ServiceError(403, "Forbidden");
  }
  const db = sqlOverride ?? getSql();
  const rows = await db`
    SELECT id, email, role FROM invites
    WHERE id = ${inviteId} AND org_id = ${ctx.orgId} AND accepted_at IS NULL AND revoked_at IS NULL
    LIMIT 1
  `;
  const inv = rows[0] as { id: string; email: string; role: Role } | undefined;
  if (!inv) throw new ServiceError(404, "Invite not found");

  if (inv.role === "admin" && !can(ctx.role, "invite:admin")) {
    throw new ServiceError(403, "Forbidden");
  }

  const rawToken = generateSecretToken();
  const tokenHash = hashToken(rawToken);
  const expiresAt = nowMs() + INVITE_TTL_MS;
  await db`UPDATE invites SET token_hash = ${tokenHash}, expires_at = ${expiresAt} WHERE id = ${inv.id}`;

  const link = `${getAppUrl()}/invite/${encodeURIComponent(rawToken)}`;
  await sendEmail({
    to: inv.email,
    subject: `Reminder: Join ${ctx.orgName} on AIWork`,
    text: `Your invite to ${ctx.orgName} (${inv.role}): ${link}`,
    html: `<p>Your invite to <strong>${ctx.orgName}</strong> (${inv.role}):</p><p><a href="${link}">Accept invite</a></p>`,
    devLinkForConsole: link,
  });

  return { ok: true, expiresAt };
}

export async function revokeInviteService(
  ctx: TenantContext,
  inviteId: string,
  sqlOverride?: SqlClient
) {
  if (!can(ctx.role, "invite:member")) {
    throw new ServiceError(403, "Forbidden");
  }
  const db = sqlOverride ?? getSql();
  const res = await db`
    UPDATE invites SET revoked_at = ${nowMs()}
    WHERE id = ${inviteId} AND org_id = ${ctx.orgId} AND accepted_at IS NULL AND revoked_at IS NULL
  `;
  if ((res.count ?? 0) === 0) throw new ServiceError(404, "Invite not found");

  await recordAudit(db, {
    orgId: ctx.orgId,
    actorUserId: ctx.userId,
    action: "invite.revoked",
    targetType: "invite",
    targetId: inviteId,
    ip: ctx.ip,
  });
  return { ok: true };
}

export async function previewInviteService(rawToken: string, sqlOverride?: SqlClient) {
  const db = sqlOverride ?? getSql();
  const tokenHash = hashToken(rawToken);
  const now = nowMs();
  const rows = await db`
    SELECT i.id, i.org_id, i.role, i.expires_at, o.name AS org_name
    FROM invites i
    JOIN organizations o ON o.id = i.org_id
    WHERE i.token_hash = ${tokenHash}
      AND i.accepted_at IS NULL
      AND i.revoked_at IS NULL
      AND i.expires_at > ${now}
      AND o.deleted_at IS NULL
    LIMIT 1
  `;
  return (rows[0] as { id: string; org_id: string; role: Role; org_name: string } | undefined) ?? null;
}

export async function acceptInviteService(
  args: {
    rawToken: string;
    userId: string;
    verifiedEmail: string;
    sessionHash: string;
    ip?: string | null;
  },
  sqlOverride?: SqlClient
): Promise<{ orgId: string; role: Role }> {
  const rl = checkRateLimit(`inv:accept:${args.userId}`, 10, 15 * 60 * 1000);
  if (!rl.allowed) {
    throw new ServiceError(429, "Too many attempts");
  }

  const db = sqlOverride ?? getSql();
  const tokenHash = hashToken(args.rawToken);
  const now = nowMs();

  const rows = await db`
    SELECT i.id, i.org_id, i.email, i.role, o.deleted_at
    FROM invites i
    JOIN organizations o ON o.id = i.org_id
    WHERE i.token_hash = ${tokenHash}
      AND i.accepted_at IS NULL
      AND i.revoked_at IS NULL
      AND i.expires_at > ${now}
    LIMIT 1
  `;
  const inv = rows[0] as
    | { id: string; org_id: string; email: string; role: Role; deleted_at: number | null }
    | undefined;
  if (!inv || inv.deleted_at != null) {
    throw new ServiceError(404, "Invalid or expired invite");
  }
  if (inv.email.toLowerCase() !== args.verifiedEmail.trim().toLowerCase()) {
    throw new ServiceError(403, "Signed-in email does not match invite");
  }

  await db.begin(async (tx) => {
    const marked = await tx`
      UPDATE invites SET accepted_at = ${now}
      WHERE id = ${inv.id} AND accepted_at IS NULL AND revoked_at IS NULL
      RETURNING id
    `;
    if (!marked[0]) {
      throw new ServiceError(409, "Invite already used");
    }
    await tx`
      INSERT INTO memberships (org_id, user_id, role, created_at)
      VALUES (${inv.org_id}, ${args.userId}, ${inv.role}, ${now})
      ON CONFLICT (org_id, user_id) DO UPDATE SET role = EXCLUDED.role
    `;
    await tx`
      UPDATE sessions SET active_org_id = ${inv.org_id}
      WHERE token_hash = ${args.sessionHash}
    `;
  });

  await recordAudit(db, {
    orgId: inv.org_id,
    actorUserId: args.userId,
    action: "invite.accepted",
    targetType: "invite",
    targetId: inv.id,
    metadata: { role: inv.role },
    ip: args.ip,
  });

  return { orgId: inv.org_id, role: inv.role };
}
