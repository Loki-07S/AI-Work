import { can } from "@aiwork/authz";
import { recordAudit } from "@/lib/audit";
import { generateSecretToken, generateUserCode, hashToken } from "@/lib/crypto";
import { getSql, newId, nowMs, withTenantTx, type SqlClient } from "@/lib/db";
import { getAppUrl } from "@/lib/env";
import { checkRateLimit } from "@/lib/rate-limit";
import type { TenantContext } from "@/lib/tenant";
import { ServiceError } from "./org.service";

const DEVICE_CODE_TTL_MS = 10 * 60 * 1000;
const POLL_INTERVAL_SEC = 5;

export async function createDeviceCodeService(
  optsOrSql?: { deviceName?: string; os?: string } | SqlClient,
  sqlOverride?: SqlClient
) {
  const isSql = typeof optsOrSql === "function";
  const opts = isSql ? {} : (optsOrSql ?? {});
  const db = isSql ? optsOrSql : (sqlOverride ?? getSql());
  const deviceCode = generateSecretToken();
  const deviceCodeHash = hashToken(deviceCode);
  const userCode = generateUserCode();
  const now = nowMs();
  const expiresAt = now + DEVICE_CODE_TTL_MS;
  const deviceName = opts.deviceName?.trim().slice(0, 120) || "AIWork CLI";
  const deviceOs = opts.os?.trim().slice(0, 64) || null;

  await db`
    INSERT INTO device_codes (device_code_hash, user_code, status, device_name, device_os, expires_at, created_at)
    VALUES (${deviceCodeHash}, ${userCode}, 'pending', ${deviceName}, ${deviceOs}, ${expiresAt}, ${now})
  `;

  return {
    device_code: deviceCode,
    user_code: userCode,
    verification_uri: `${getAppUrl()}/device`,
    expires_in: Math.floor(DEVICE_CODE_TTL_MS / 1000),
    interval: POLL_INTERVAL_SEC,
  };
}

export async function approveDeviceCodeService(
  args: {
    userId: string;
    orgId: string;
    userCode: string;
    decision: "approve" | "deny";
    ip?: string | null;
  },
  sqlOverride?: SqlClient
) {
  const db = sqlOverride ?? getSql();
  const normalizedCode = args.userCode.trim().toUpperCase();
  const now = nowMs();

  const mem = await db`
    SELECT role FROM memberships WHERE org_id = ${args.orgId} AND user_id = ${args.userId} LIMIT 1
  `;
  if (!mem[0]) throw new ServiceError(403, "Forbidden");

  const nextStatus = args.decision === "approve" ? "approved" : "denied";
  const rows = await db`
    UPDATE device_codes
    SET status = ${nextStatus}, user_id = ${args.userId}, org_id = ${args.orgId}
    WHERE user_code = ${normalizedCode}
      AND status = 'pending'
      AND expires_at > ${now}
    RETURNING user_code
  `;
  if (!rows[0]) {
    throw new ServiceError(404, "Device code invalid or expired");
  }

  return { ok: true, status: nextStatus };
}

export async function pollDeviceTokenService(
  rawDeviceCode: string,
  ip: string | null,
  sqlOverride?: SqlClient
): Promise<
  | { status: 200; access_token: string; token_type: "Bearer"; org_id: string; device_id: string; token_id: string }
  | { status: 400 | 403 | 429; error: string }
> {
  const rl = checkRateLimit(`dev:poll:${ip ?? "unknown"}`, 60, 5 * 60 * 1000);
  if (!rl.allowed) return { status: 429, error: "slow_down" };

  const db = sqlOverride ?? getSql();
  const deviceCodeHash = hashToken(rawDeviceCode);
  const now = nowMs();

  const rows = await db`
    SELECT device_code_hash, status, user_id, org_id, device_name, device_os, last_polled_at, expires_at
    FROM device_codes
    WHERE device_code_hash = ${deviceCodeHash}
    LIMIT 1
  `;
  const row = rows[0] as
    | {
        device_code_hash: string;
        status: string;
        user_id: string | null;
        org_id: string | null;
        device_name: string | null;
        device_os: string | null;
        last_polled_at: number | null;
        expires_at: number;
      }
    | undefined;

  if (!row) return { status: 400, error: "expired_token" };
  if (row.expires_at <= now) {
    await db`UPDATE device_codes SET status = 'expired' WHERE device_code_hash = ${deviceCodeHash}`;
    return { status: 400, error: "expired_token" };
  }

  if (row.status === "denied") {
    return { status: 403, error: "access_denied" };
  }
  if (row.status === "expired") {
    return { status: 400, error: "expired_token" };
  }

  if (row.last_polled_at != null && now - Number(row.last_polled_at) < POLL_INTERVAL_SEC * 1000 - 200) {
    await db`UPDATE device_codes SET last_polled_at = ${now} WHERE device_code_hash = ${deviceCodeHash}`;
    return { status: 400, error: "slow_down" };
  }
  await db`UPDATE device_codes SET last_polled_at = ${now} WHERE device_code_hash = ${deviceCodeHash}`;

  if (row.status === "pending") {
    return { status: 400, error: "authorization_pending" };
  }

  if (row.status === "approved" && row.user_id && row.org_id) {
    // Atomically consume approved device code so a token is issued exactly once
    const consumed = await db`
      UPDATE device_codes
      SET status = 'expired'
      WHERE device_code_hash = ${deviceCodeHash} AND status = 'approved'
      RETURNING user_id, org_id
    `;
    if (!consumed[0]) {
      return { status: 400, error: "expired_token" };
    }

    const rawApiToken = generateSecretToken();
    const tokenHash = hashToken(rawApiToken);
    const tokenId = newId();
    const deviceId = newId();
    const deviceName = row.device_name || "AIWork CLI";
    await db`
      INSERT INTO api_tokens (id, token_hash, user_id, org_id, name, created_at)
      VALUES (${tokenId}, ${tokenHash}, ${row.user_id}, ${row.org_id}, ${deviceName}, ${now})
    `;

    await withTenantTx(
      row.org_id,
      async (tx) => {
        await tx`
          INSERT INTO devices (id, org_id, user_id, name, os, token_id, last_seen_at, created_at)
          VALUES (${deviceId}, ${row.org_id}, ${row.user_id}, ${deviceName}, ${row.device_os ?? null}, ${tokenId}, ${now}, ${now})
        `;
      },
      db
    );

    await recordAudit(db, {
      orgId: row.org_id,
      actorUserId: row.user_id,
      action: "token.created",
      targetType: "api_token",
      targetId: tokenId,
      metadata: { deviceId, deviceName },
      ip,
    });

    return {
      status: 200,
      access_token: rawApiToken,
      token_type: "Bearer",
      org_id: row.org_id,
      device_id: deviceId,
      token_id: tokenId,
    };
  }

  return { status: 400, error: "expired_token" };
}

export async function listMyTokensService(ctx: TenantContext, sqlOverride?: SqlClient) {
  if (!can(ctx.role, "tokens:manage_own")) {
    throw new ServiceError(403, "Forbidden");
  }
  const db = sqlOverride ?? getSql();
  const tokens = await db`
    SELECT t.id, t.name, t.org_id, t.last_used_at, t.created_at, t.revoked_at,
           u.email AS user_email, COALESCE(u.display_name, u.name, u.email) AS user_label
    FROM api_tokens t
    JOIN users u ON u.id = t.user_id
    WHERE t.user_id = ${ctx.userId} AND t.org_id = ${ctx.orgId} AND t.revoked_at IS NULL
    ORDER BY t.created_at DESC
  `;
  const devRows = await withTenantTx(
    ctx.orgId,
    async (tx) =>
      tx`
        SELECT token_id, name AS device_name, os AS device_os, last_seen_at
        FROM devices
        WHERE org_id = ${ctx.orgId} AND user_id = ${ctx.userId} AND revoked_at IS NULL
      `,
    db
  );
  const byToken = new Map<string, { device_name: string; device_os: string | null; last_seen_at: number | null }>();
  for (const d of devRows as unknown as Array<{ token_id: string; device_name: string; device_os: string | null; last_seen_at: number | null }>) {
    byToken.set(d.token_id, d);
  }
  return (tokens as unknown as Array<Record<string, unknown>>).map((t) => {
    const dev = byToken.get(String(t.id));
    return {
      ...t,
      device_name: dev?.device_name ?? t.name,
      device_os: dev?.device_os ?? null,
      last_seen_at: dev?.last_seen_at ?? t.last_used_at ?? null,
    };
  });
}

export async function revokeTokenService(
  ctx: TenantContext,
  tokenId: string,
  sqlOverride?: SqlClient
) {
  if (!can(ctx.role, "tokens:manage_own")) {
    throw new ServiceError(403, "Forbidden");
  }
  const db = sqlOverride ?? getSql();
  const now = nowMs();
  const res = await db`
    UPDATE api_tokens SET revoked_at = ${now}
    WHERE id = ${tokenId} AND user_id = ${ctx.userId} AND org_id = ${ctx.orgId} AND revoked_at IS NULL
  `;
  if ((res.count ?? 0) === 0) throw new ServiceError(404, "Token not found");

  await withTenantTx(
    ctx.orgId,
    async (tx) => {
      await tx`
        UPDATE devices SET revoked_at = ${now}
        WHERE token_id = ${tokenId} AND org_id = ${ctx.orgId} AND revoked_at IS NULL
      `;
    },
    db
  );

  await recordAudit(db, {
    orgId: ctx.orgId,
    actorUserId: ctx.userId,
    action: "token.revoked",
    targetType: "api_token",
    targetId: tokenId,
    ip: ctx.ip,
  });
  return { ok: true };
}
