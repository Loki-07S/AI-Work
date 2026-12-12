import { recordAudit } from "@/lib/audit";
import { getSql, nowMs, type SqlClient } from "@/lib/db";

export type ProfileUserRow = {
  id: string;
  email: string;
  name: string | null;
  display_name: string | null;
  avatar_url: string | null;
  github_id: string | null;
  email_verified_at: number | null;
  timezone: string;
  theme: "system" | "light" | "dark";
  show_all_events: boolean;
  private_by_default: boolean;
  deleted_at: number | null;
  created_at: number;
};

export async function getProfileRepo(
  userId: string,
  currentSessionHash: string,
  sqlOverride?: SqlClient
) {
  const db = sqlOverride ?? getSql();
  const now = nowMs();

  const [users, sessions, tokens, companies] = await Promise.all([
    db`
      SELECT id, email, name, display_name, avatar_url, github_id, email_verified_at,
             COALESCE(timezone, 'UTC') AS timezone,
             COALESCE(theme, 'system') AS theme,
             COALESCE(show_all_events, false) AS show_all_events,
             COALESCE(private_by_default, false) AS private_by_default,
             deleted_at, created_at
      FROM users
      WHERE id = ${userId} AND deleted_at IS NULL
      LIMIT 1
    `,
    db`
      SELECT token_hash, active_org_id, created_at, last_seen_at, expires_at, user_agent, ip
      FROM sessions
      WHERE user_id = ${userId} AND revoked_at IS NULL AND expires_at > ${now}
      ORDER BY last_seen_at DESC
    `,
    db`
      SELECT t.id, t.name, t.org_id, o.name AS org_name, t.last_used_at, t.created_at
      FROM api_tokens t
      LEFT JOIN organizations o ON o.id = t.org_id
      WHERE t.user_id = ${userId} AND t.revoked_at IS NULL
      ORDER BY t.created_at DESC
    `,
    db`
      SELECT o.id, o.name, o.slug, m.role, m.created_at AS joined_at,
             (SELECT COUNT(*)::int FROM memberships m2 WHERE m2.org_id = o.id AND m2.role = 'owner') AS owner_count
      FROM memberships m
      JOIN organizations o ON o.id = m.org_id
      WHERE m.user_id = ${userId} AND o.deleted_at IS NULL
      ORDER BY m.created_at ASC
    `,
  ]);

  const user = (users[0] as ProfileUserRow | undefined) ?? null;
  if (!user) return null;

  const mappedSessions = (
    sessions as unknown as Array<{
      token_hash: string;
      active_org_id: string | null;
      created_at: number;
      last_seen_at: number;
      expires_at: number;
      user_agent: string | null;
      ip: string | null;
    }>
  ).map((s) => ({
    id: s.token_hash,
    isCurrent: s.token_hash === currentSessionHash,
    activeOrgId: s.active_org_id,
    createdAt: s.created_at,
    lastSeenAt: s.last_seen_at,
    expiresAt: s.expires_at,
    userAgent: s.user_agent,
    ip: s.ip,
  }));

  return {
    user,
    sessions: mappedSessions,
    tokens,
    companies,
  };
}

export async function updateProfileRepo(
  userId: string,
  patch: {
    displayName?: string;
    timezone?: string;
    theme?: "system" | "light" | "dark";
    showAllEvents?: boolean;
    privateByDefault?: boolean;
  },
  sqlOverride?: SqlClient
) {
  const db = sqlOverride ?? getSql();
  const rows = await db`
    UPDATE users
    SET
      display_name = COALESCE(${patch.displayName ?? null}, display_name),
      timezone = COALESCE(${patch.timezone ?? null}, timezone),
      theme = COALESCE(${patch.theme ?? null}, theme),
      show_all_events = COALESCE(${patch.showAllEvents ?? null}, show_all_events),
      private_by_default = COALESCE(${patch.privateByDefault ?? null}, private_by_default)
    WHERE id = ${userId} AND deleted_at IS NULL
    RETURNING id, email, name, display_name, avatar_url, github_id, email_verified_at,
              timezone, theme, show_all_events, private_by_default, created_at
  `;
  return rows[0] ?? null;
}

export async function revokeSessionRepo(
  userId: string,
  sessionId: string,
  sqlOverride?: SqlClient
) {
  const db = sqlOverride ?? getSql();
  const now = nowMs();
  const rows = await db`
    UPDATE sessions
    SET revoked_at = ${now}
    WHERE user_id = ${userId} AND token_hash = ${sessionId} AND revoked_at IS NULL
    RETURNING token_hash
  `;
  return rows.length > 0;
}

export async function revokeOtherSessionsRepo(
  userId: string,
  currentSessionHash: string,
  sqlOverride?: SqlClient
) {
  const db = sqlOverride ?? getSql();
  const now = nowMs();
  const rows = await db`
    UPDATE sessions
    SET revoked_at = ${now}
    WHERE user_id = ${userId} AND token_hash != ${currentSessionHash} AND revoked_at IS NULL
    RETURNING token_hash
  `;
  return rows.length;
}

export async function revokeUserTokenRepo(
  userId: string,
  tokenId: string,
  sqlOverride?: SqlClient
) {
  const db = sqlOverride ?? getSql();
  const now = nowMs();
  const rows = await db`
    UPDATE api_tokens
    SET revoked_at = ${now}
    WHERE id = ${tokenId} AND user_id = ${userId} AND revoked_at IS NULL
    RETURNING id, org_id
  `;
  return (rows[0] as { id: string; org_id: string } | undefined) ?? null;
}

export async function exportUserDataRepo(userId: string, sqlOverride?: SqlClient) {
  const db = sqlOverride ?? getSql();
  const [users, tasks, events] = await Promise.all([
    db`
      SELECT id, email, name, display_name, timezone, theme, show_all_events, private_by_default, created_at
      FROM users
      WHERE id = ${userId}
      LIMIT 1
    `,
    db`
      SELECT id, org_id, project_id, title, status, source, created_at, updated_at
      FROM tasks
      WHERE created_by_user_id = ${userId} AND deleted_at IS NULL
      ORDER BY created_at DESC
    `,
    db`
      SELECT id, org_id, project_id, task_id, type, ts, agent, summary, payload_json
      FROM events
      WHERE user_id = ${userId}
      ORDER BY ts DESC
      LIMIT 2000
    `,
  ]);

  const decisions = (events as unknown as Array<{ type: string }>).filter(
    (e) => e.type === "DECISION"
  );

  return {
    exportedAt: new Date().toISOString(),
    user: users[0] ?? null,
    tasks,
    events,
    decisions,
  };
}

export async function listUserOrgsWithOwnerCheckRepo(
  userId: string,
  sqlOverride?: SqlClient
) {
  const db = sqlOverride ?? getSql();
  return db`
    SELECT m.org_id, m.role,
           (SELECT COUNT(*)::int FROM memberships m2 WHERE m2.org_id = m.org_id AND m2.role = 'owner') AS owner_count
    FROM memberships m
    JOIN organizations o ON o.id = m.org_id
    WHERE m.user_id = ${userId} AND o.deleted_at IS NULL
  ` as unknown as Promise<Array<{ org_id: string; role: string; owner_count: number }>>;
}

export async function deleteAccountRepo(
  userId: string,
  orgIds: string[],
  ip: string | null,
  sqlOverride?: SqlClient
) {
  const db = sqlOverride ?? getSql();
  const now = nowMs();

  await db.begin(async (tx) => {
    const q = tx as unknown as SqlClient;
    for (const orgId of orgIds) {
      await recordAudit(q, {
        orgId,
        actorUserId: userId,
        action: "account.deleted",
        targetType: "user",
        targetId: userId,
        ip,
      });
    }
    await q`DELETE FROM memberships WHERE user_id = ${userId}`;
    await q`UPDATE sessions SET revoked_at = ${now} WHERE user_id = ${userId} AND revoked_at IS NULL`;
    await q`UPDATE api_tokens SET revoked_at = ${now} WHERE user_id = ${userId} AND revoked_at IS NULL`;
    await q`
      UPDATE users
      SET name = 'Former member',
          display_name = 'Former member',
          avatar_url = NULL,
          github_id = NULL,
          email = ${`deleted-${userId}@deleted.local`},
          deleted_at = ${now}
      WHERE id = ${userId}
    `;
  });
}
