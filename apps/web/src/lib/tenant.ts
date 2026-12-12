import type { Role } from "@aiwork/authz";
import { NextRequest, NextResponse } from "next/server";
import { hashToken } from "./crypto";
import { getSql, nowMs, withTenantTx, type SqlClient } from "./db";
import { getAppUrl } from "./env";

export const SESSION_COOKIE_NAME = "aiwork_session";
export const GH_OAUTH_COOKIE = "aiwork_gh_oauth";
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export type TenantContext = {
  userId: string;
  email: string;
  name: string | null;
  orgId: string;
  orgName: string;
  role: Role;
  tokenId: string | null;
  deviceId: string | null;
  authType: "cookie" | "bearer";
  ip: string | null;
};

export type AuthenticatedUser = {
  userId: string;
  email: string;
  name: string | null;
  activeOrgId: string | null;
  sessionHash: string;
  ip: string | null;
};

export function clientIp(req: NextRequest): string | null {
  const fwd = req.headers.get("x-forwarded-for");
  if (fwd) return fwd.split(",")[0]?.trim() || null;
  return req.headers.get("x-real-ip");
}

export function isMutatingMethod(method: string): boolean {
  const m = method.toUpperCase();
  return m === "POST" || m === "PUT" || m === "PATCH" || m === "DELETE";
}

export function verifyOrigin(req: NextRequest): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return false;
  const expected = new URL(getAppUrl()).origin;
  const hostOrigin = `${req.nextUrl.protocol}//${req.headers.get("host") ?? req.nextUrl.host}`;
  return origin === expected || origin === hostOrigin;
}

export function sessionCookieOptions(expiresAt: number) {
  return {
    name: SESSION_COOKIE_NAME,
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax" as const,
    path: "/",
    expires: new Date(expiresAt),
  };
}

export async function resolveAuthenticatedUser(
  req: NextRequest,
  sqlOverride?: SqlClient
): Promise<AuthenticatedUser | null> {
  const raw = req.cookies.get(SESSION_COOKIE_NAME)?.value;
  if (!raw) return null;
  const tokenHash = hashToken(raw);
  const db = sqlOverride ?? getSql();
  const now = nowMs();

  const rows = await db`
    SELECT s.token_hash, s.user_id, s.active_org_id, u.email, u.name
    FROM sessions s
    JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ${tokenHash}
      AND s.revoked_at IS NULL
      AND s.expires_at > ${now}
    LIMIT 1
  `;
  const row = rows[0] as
    | {
        token_hash: string;
        user_id: string;
        active_org_id: string | null;
        email: string;
        name: string | null;
      }
    | undefined;
  if (!row) return null;

  // Sliding 30-day expiry update
  const nextExp = now + SESSION_TTL_MS;
  await db`
    UPDATE sessions
    SET last_seen_at = ${now}, expires_at = ${nextExp}
    WHERE token_hash = ${tokenHash}
  `;

  return {
    userId: row.user_id,
    email: row.email,
    name: row.name,
    activeOrgId: row.active_org_id,
    sessionHash: row.token_hash,
    ip: clientIp(req),
  };
}

export async function resolveTenantContext(
  req: NextRequest,
  opts: { allowCookie?: boolean; allowBearer?: boolean; sqlOverride?: SqlClient } = {}
): Promise<
  | { ok: true; ctx: TenantContext }
  | { ok: false; status: 401 | 403; error: string }
> {
  const allowCookie = opts.allowCookie ?? true;
  const allowBearer = opts.allowBearer ?? true;
  const db = opts.sqlOverride ?? getSql();
  const now = nowMs();
  const ip = clientIp(req);

  const authHeader = req.headers.get("authorization");
  if (allowBearer && authHeader?.startsWith("Bearer ")) {
    const rawToken = authHeader.slice("Bearer ".length).trim();
    if (!rawToken) return { ok: false, status: 401, error: "unauthorized" };
    const tokenHash = hashToken(rawToken);
    const rows = await db`
      SELECT t.id AS token_id, t.user_id, t.org_id, u.email, u.name, m.role, o.name AS org_name
      FROM api_tokens t
      JOIN users u ON u.id = t.user_id
      JOIN organizations o ON o.id = t.org_id
      JOIN memberships m ON m.org_id = t.org_id AND m.user_id = t.user_id
      WHERE t.token_hash = ${tokenHash}
        AND t.revoked_at IS NULL
        AND o.deleted_at IS NULL
      LIMIT 1
    `;
    const row = rows[0] as
      | {
          token_id: string;
          user_id: string;
          org_id: string;
          email: string;
          name: string | null;
          role: Role;
          org_name: string;
        }
      | undefined;
    if (!row) return { ok: false, status: 401, error: "unauthorized" };

    let deviceId: string | null = null;
    await withTenantTx(
      row.org_id,
      async (tx) => {
        const devRows = await tx`
          SELECT id, revoked_at FROM devices
          WHERE token_id = ${row.token_id} AND org_id = ${row.org_id}
          LIMIT 1
        `;
        const dev = devRows[0] as { id: string; revoked_at: number | null } | undefined;
        if (dev) {
          if (dev.revoked_at != null) {
            deviceId = "__REVOKED__";
            return;
          }
          deviceId = dev.id;
          await tx`UPDATE devices SET last_seen_at = ${now} WHERE id = ${dev.id}`;
        }
      },
      db
    );
    if (deviceId === "__REVOKED__") {
      return { ok: false, status: 401, error: "unauthorized" };
    }

    await db`UPDATE api_tokens SET last_used_at = ${now} WHERE id = ${row.token_id}`;
    return {
      ok: true,
      ctx: {
        userId: row.user_id,
        email: row.email,
        name: row.name,
        orgId: row.org_id,
        orgName: row.org_name,
        role: row.role,
        tokenId: row.token_id,
        deviceId,
        authType: "bearer",
        ip,
      },
    };
  }

  if (allowCookie) {
    if (isMutatingMethod(req.method) && !verifyOrigin(req)) {
      return { ok: false, status: 403, error: "invalid_origin" };
    }
    const authUser = await resolveAuthenticatedUser(req, db);
    if (!authUser) return { ok: false, status: 401, error: "unauthorized" };

    let orgRow:
      | { org_id: string; org_name: string; role: Role }
      | undefined;

    if (authUser.activeOrgId) {
      const rows = await db`
        SELECT o.id AS org_id, o.name AS org_name, m.role
        FROM memberships m
        JOIN organizations o ON o.id = m.org_id
        WHERE m.user_id = ${authUser.userId}
          AND m.org_id = ${authUser.activeOrgId}
          AND o.deleted_at IS NULL
        LIMIT 1
      `;
      orgRow = rows[0] as { org_id: string; org_name: string; role: Role } | undefined;
    }

    if (!orgRow) {
      const rows = await db`
        SELECT o.id AS org_id, o.name AS org_name, m.role
        FROM memberships m
        JOIN organizations o ON o.id = m.org_id
        WHERE m.user_id = ${authUser.userId}
          AND o.deleted_at IS NULL
        ORDER BY m.created_at ASC
        LIMIT 1
      `;
      orgRow = rows[0] as { org_id: string; org_name: string; role: Role } | undefined;
      if (orgRow) {
        await db`
          UPDATE sessions SET active_org_id = ${orgRow.org_id}
          WHERE token_hash = ${authUser.sessionHash}
        `;
      }
    }

    if (!orgRow) {
      return { ok: false, status: 403, error: "no_organization" };
    }

    return {
      ok: true,
      ctx: {
        userId: authUser.userId,
        email: authUser.email,
        name: authUser.name,
        orgId: orgRow.org_id,
        orgName: orgRow.org_name,
        role: orgRow.role,
        tokenId: null,
        deviceId: null,
        authType: "cookie",
        ip,
      },
    };
  }

  return { ok: false, status: 401, error: "unauthorized" };
}

export function authErrorResponse(res: { status: 401 | 403; error: string }) {
  return NextResponse.json({ error: res.error }, { status: res.status });
}
