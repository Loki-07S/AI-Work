import { withTenantTx, type SqlClient } from "@/lib/db";

export async function getTeamOverviewRepo(orgId: string, sqlOverride?: SqlClient) {
  return withTenantTx(
    orgId,
    async (tx) => {
      const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
      const [projects, members, recentActivity] = await Promise.all([
        tx`
          SELECT p.id, p.name, p.sync_level, p.git_remote, p.updated_at,
                 COUNT(DISTINCT CASE WHEN t.deleted_at IS NULL AND t.status NOT IN ('merged','done') THEN t.id END)::int AS task_count,
                 COUNT(DISTINCT CASE WHEN r.started_at >= ${sevenDaysAgo} THEN r.user_id END)::int AS active_members
          FROM projects p
          LEFT JOIN tasks t ON t.project_id = p.id AND t.org_id = ${orgId}
          LEFT JOIN agent_runs r ON r.project_id = p.id AND r.org_id = ${orgId}
          WHERE p.org_id = ${orgId} AND p.archived_at IS NULL
          GROUP BY p.id
          ORDER BY p.updated_at DESC
        `,
        tx`
          SELECT m.user_id, m.role, u.email, u.name, u.display_name, u.avatar_url,
                 MAX(e.ts) AS last_active_at,
                 COUNT(DISTINCT CASE
                   WHEN t.deleted_at IS NULL AND t.status != 'merged'
                     AND (t.created_by_user_id = m.user_id OR r.user_id = m.user_id OR e.user_id = m.user_id)
                   THEN t.id
                 END)::int AS task_count
          FROM memberships m
          JOIN users u ON u.id = m.user_id
          LEFT JOIN events e ON e.org_id = ${orgId} AND e.user_id = m.user_id
          LEFT JOIN agent_runs r ON r.org_id = ${orgId} AND r.user_id = m.user_id
          LEFT JOIN tasks t ON t.org_id = ${orgId} AND (t.created_by_user_id = m.user_id OR t.id = r.task_id OR t.id = e.task_id)
          WHERE m.org_id = ${orgId}
          GROUP BY m.user_id, m.role, u.email, u.name, u.display_name, u.avatar_url
          ORDER BY last_active_at DESC NULLS LAST
        `,
        tx`
          SELECT e.id, e.project_id, e.task_id, e.type, e.ts, e.agent, e.summary, e.user_id,
                 p.name AS project_name, t.title AS task_title,
                 COALESCE(u.display_name, u.name, CASE WHEN m.user_id IS NULL THEN 'Former member' ELSE split_part(u.email, '@', 1) END) AS author_label
          FROM events e
          JOIN projects p ON p.id = e.project_id
          JOIN tasks t ON t.id = e.task_id
          LEFT JOIN users u ON u.id = e.user_id
          LEFT JOIN memberships m ON m.org_id = ${orgId} AND m.user_id = e.user_id
          WHERE e.org_id = ${orgId}
            AND t.deleted_at IS NULL
            AND p.sync_level != 'local_only'
            AND e.type IN ('USER_PROMPT', 'DECISION', 'TEST', 'CHECKPOINT', 'TASK_MERGED')
          ORDER BY e.ts DESC
          LIMIT 20
        `,
      ]);
      return { projects, members, recentActivity };
    },
    sqlOverride
  );
}

export type SearchOrgFilters = {
  q?: string;
  projectId?: string;
  userId?: string;
  agent?: string;
  branch?: string;
  file?: string;
  type?: string;
  from?: number;
  to?: number;
  limit?: number;
};

export async function searchOrgRepo(
  orgId: string,
  filters: SearchOrgFilters,
  sqlOverride?: SqlClient
) {
  return withTenantTx(
    orgId,
    async (tx) => {
      const limit = Math.min(Math.max(1, filters.limit ?? 50), 100);
      const q = filters.q?.trim() ?? "";
      return tx`
        SELECT e.id, e.project_id, e.task_id, e.type, e.ts, e.agent, e.summary,
               e.payload_json, e.user_id, p.name AS project_name, p.sync_level,
               t.title AS task_title, r.git_branch,
               COALESCE(u.display_name, u.name, CASE WHEN m.user_id IS NULL THEN 'Former member' ELSE split_part(u.email, '@', 1) END) AS author_label
        FROM events e
        JOIN projects p ON p.id = e.project_id
        JOIN tasks t ON t.id = e.task_id
        LEFT JOIN agent_runs r ON r.id = e.agent_run_id
        LEFT JOIN users u ON u.id = e.user_id
        LEFT JOIN memberships m ON m.org_id = ${orgId} AND m.user_id = e.user_id
        WHERE e.org_id = ${orgId}
          AND t.deleted_at IS NULL
          AND p.sync_level != 'local_only'
          ${q ? tx`AND e.search_tsv @@ plainto_tsquery('english', ${q})` : tx``}
          ${filters.projectId ? tx`AND e.project_id = ${filters.projectId}` : tx``}
          ${filters.userId ? tx`AND e.user_id = ${filters.userId}` : tx``}
          ${filters.agent ? tx`AND e.agent = ${filters.agent}` : tx``}
          ${filters.branch ? tx`AND r.git_branch = ${filters.branch}` : tx``}
          ${filters.file ? tx`AND e.payload_json ILIKE ${`%${filters.file}%`}` : tx``}
          ${filters.type ? tx`AND e.type = ${filters.type}` : tx``}
          ${filters.from != null ? tx`AND e.ts >= ${filters.from}` : tx``}
          ${filters.to != null ? tx`AND e.ts <= ${filters.to}` : tx``}
        ORDER BY e.ts DESC
        LIMIT ${limit}
      `;
    },
    sqlOverride
  );
}

export async function getMemberTasksRepo(
  orgId: string,
  targetUserId: string,
  sqlOverride?: SqlClient
) {
  return withTenantTx(
    orgId,
    async (tx) => {
      const [userRows, tasks] = await Promise.all([
        tx`
          SELECT u.id, u.email, u.name, u.display_name, u.avatar_url,
                 CASE WHEN m.user_id IS NULL THEN true ELSE false END AS is_former_member,
                 m.role
          FROM users u
          LEFT JOIN memberships m ON m.org_id = ${orgId} AND m.user_id = u.id
          WHERE u.id = ${targetUserId}
          LIMIT 1
        `,
        tx`
          SELECT DISTINCT t.id, t.project_id, t.title, t.status, t.created_at, t.updated_at,
                 p.name AS project_name, p.sync_level
          FROM tasks t
          JOIN projects p ON p.id = t.project_id
          LEFT JOIN agent_runs r ON r.task_id = t.id AND r.org_id = ${orgId}
          WHERE t.org_id = ${orgId}
            AND t.deleted_at IS NULL
            AND p.sync_level != 'local_only'
            AND (t.created_by_user_id = ${targetUserId} OR r.user_id = ${targetUserId})
          ORDER BY t.updated_at DESC
          LIMIT 100
        `,
      ]);
      return { member: userRows[0] ?? null, tasks };
    },
    sqlOverride
  );
}
