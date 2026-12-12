import { newId, nowMs, getSql, type SqlClient } from "@/lib/db";
import { hashToken } from "@/lib/crypto";
import { SESSION_TTL_MS } from "@/lib/tenant";

export async function createSessionRecord(
  userId: string,
  opts: { activeOrgId?: string | null; userAgent?: string | null; ip?: string | null } = {},
  sqlOverride?: SqlClient
): Promise<{ rawToken: string; tokenHash: string; expiresAt: number }> {
  const db = sqlOverride ?? getSql();
  const rawToken = (await import("@/lib/crypto")).generateSecretToken();
  const tokenHash = hashToken(rawToken);
  const now = nowMs();
  const expiresAt = now + SESSION_TTL_MS;

  let activeOrgId = opts.activeOrgId ?? null;
  if (!activeOrgId) {
    const m = await db`
      SELECT m.org_id FROM memberships m
      JOIN organizations o ON o.id = m.org_id
      WHERE m.user_id = ${userId} AND o.deleted_at IS NULL
      ORDER BY m.created_at ASC
      LIMIT 1
    `;
    activeOrgId = (m[0] as { org_id?: string } | undefined)?.org_id ?? null;
  }

  await db`
    INSERT INTO sessions (
      token_hash, user_id, active_org_id, created_at, last_seen_at, expires_at, user_agent, ip
    ) VALUES (
      ${tokenHash}, ${userId}, ${activeOrgId}, ${now}, ${now}, ${expiresAt},
      ${opts.userAgent ?? null}, ${opts.ip ?? null}
    )
  `;

  return { rawToken, tokenHash, expiresAt };
}

export async function revokeSessionByHash(tokenHash: string, sqlOverride?: SqlClient): Promise<void> {
  const db = sqlOverride ?? getSql();
  await db`UPDATE sessions SET revoked_at = ${nowMs()} WHERE token_hash = ${tokenHash}`;
}

export async function findOrCreateVerifiedEmailUser(
  email: string,
  name?: string | null,
  sqlOverride?: SqlClient
): Promise<{ id: string; email: string; name: string | null }> {
  const db = sqlOverride ?? getSql();
  const norm = email.trim().toLowerCase();
  const now = nowMs();
  const existing = await db`SELECT id, email, name FROM users WHERE email = ${norm} LIMIT 1`;
  if (existing[0]) {
    const u = existing[0] as { id: string; email: string; name: string | null };
    await db`
      UPDATE users SET email_verified_at = COALESCE(email_verified_at, ${now}),
                       name = COALESCE(${name ?? null}, name)
      WHERE id = ${u.id}
    `;
    return u;
  }
  const id = newId();
  await db`
    INSERT INTO users (id, email, name, email_verified_at, created_at)
    VALUES (${id}, ${norm}, ${name ?? null}, ${now}, ${now})
  `;
  return { id, email: norm, name: name ?? null };
}

export async function upsertGithubVerifiedUser(
  profile: { githubId: string; verifiedPrimaryEmail: string; name?: string | null },
  sqlOverride?: SqlClient
): Promise<{ id: string; email: string; name: string | null }> {
  const db = sqlOverride ?? getSql();
  const norm = profile.verifiedPrimaryEmail.trim().toLowerCase();
  const now = nowMs();

  const byGh = await db`
    SELECT id, email, name FROM users WHERE github_id = ${profile.githubId} LIMIT 1
  `;
  if (byGh[0]) {
    const u = byGh[0] as { id: string; email: string; name: string | null };
    await db`
      UPDATE users
      SET name = COALESCE(${profile.name ?? null}, name),
          email_verified_at = COALESCE(email_verified_at, ${now})
      WHERE id = ${u.id}
    `;
    return u;
  }

  // Only link by email because verifiedPrimaryEmail is verified by GitHub
  const byEmail = await db`
    SELECT id, email, name FROM users WHERE email = ${norm} LIMIT 1
  `;
  if (byEmail[0]) {
    const u = byEmail[0] as { id: string; email: string; name: string | null };
    await db`
      UPDATE users
      SET github_id = ${profile.githubId},
          name = COALESCE(${profile.name ?? null}, name),
          email_verified_at = COALESCE(email_verified_at, ${now})
      WHERE id = ${u.id}
    `;
    return u;
  }

  const id = newId();
  await db`
    INSERT INTO users (id, email, name, github_id, email_verified_at, created_at)
    VALUES (${id}, ${norm}, ${profile.name ?? null}, ${profile.githubId}, ${now}, ${now})
  `;
  return { id, email: norm, name: profile.name ?? null };
}

export async function createMagicLinkRecord(
  email: string,
  tokenHash: string,
  expiresAt: number,
  sqlOverride?: SqlClient
): Promise<void> {
  const db = sqlOverride ?? getSql();
  await db`
    INSERT INTO magic_links (token_hash, email, expires_at, created_at)
    VALUES (${tokenHash}, ${email.trim().toLowerCase()}, ${expiresAt}, ${nowMs()})
  `;
}

export async function consumeMagicLinkRecord(
  tokenHash: string,
  sqlOverride?: SqlClient
): Promise<{ email: string } | null> {
  const db = sqlOverride ?? getSql();
  const now = nowMs();
  const rows = await db`
    UPDATE magic_links
    SET used_at = ${now}
    WHERE token_hash = ${tokenHash}
      AND used_at IS NULL
      AND expires_at > ${now}
    RETURNING email
  `;
  const row = rows[0] as { email: string } | undefined;
  return row ?? null;
}
