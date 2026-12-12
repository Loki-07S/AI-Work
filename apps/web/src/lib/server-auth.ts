import { cookies } from "next/headers";
import { hashToken } from "./crypto";
import { getSql, nowMs } from "./db";
import { SESSION_COOKIE_NAME } from "./tenant";

export type NavMe = {
  user: {
    id: string;
    email: string;
    name?: string | null;
    displayName?: string | null;
    avatarUrl?: string | null;
  };
  activeOrg: { id: string; name: string; role: "owner" | "admin" | "member" } | null;
  orgs: Array<{ id: string; name: string; slug?: string; role: "owner" | "admin" | "member" }>;
};

export async function getServerNavMe(): Promise<NavMe | null> {
  const raw = cookies().get(SESSION_COOKIE_NAME)?.value;
  if (!raw) return null;

  try {
    const tokenHash = hashToken(raw);
    const db = getSql();
    const now = nowMs();

    const rows = await db`
      SELECT u.id AS user_id, u.email, u.name, u.display_name, u.avatar_url, s.active_org_id,
             o.id AS org_id, o.name AS org_name, o.slug AS org_slug, m.role
      FROM sessions s
      JOIN users u ON u.id = s.user_id
      LEFT JOIN memberships m ON m.user_id = u.id
      LEFT JOIN organizations o ON o.id = m.org_id AND o.deleted_at IS NULL
      WHERE s.token_hash = ${tokenHash}
        AND s.revoked_at IS NULL
        AND s.expires_at > ${now}
      ORDER BY m.created_at ASC
    `;

    const first = rows[0] as
      | {
          user_id: string;
          email: string;
          name: string | null;
          display_name: string | null;
          avatar_url: string | null;
          active_org_id: string | null;
        }
      | undefined;
    if (!first) return null;

    const orgs: NavMe["orgs"] = [];
    for (const r of rows as unknown as Array<{
      org_id: string | null;
      org_name: string | null;
      org_slug: string | null;
      role: "owner" | "admin" | "member" | null;
    }>) {
      if (r.org_id && r.org_name && r.role) {
        orgs.push({
          id: r.org_id,
          name: r.org_name,
          slug: r.org_slug ?? undefined,
          role: r.role,
        });
      }
    }

    const activeOrg =
      orgs.find((o) => o.id === first.active_org_id) ?? orgs[0] ?? null;

    return {
      user: {
        id: first.user_id,
        email: first.email,
        name: first.name,
        displayName: first.display_name,
        avatarUrl: first.avatar_url,
      },
      activeOrg: activeOrg
        ? { id: activeOrg.id, name: activeOrg.name, role: activeOrg.role }
        : null,
      orgs,
    };
  } catch {
    return null;
  }
}
