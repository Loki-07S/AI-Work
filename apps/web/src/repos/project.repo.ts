import { sanitizeEventForSyncLevel, type SyncLevel } from "@aiwork/sync/sync-levels";
import { newId, nowMs, withTenantTx, type SqlClient } from "@/lib/db";

export async function resolveProjectRepo(
  orgId: string,
  userId: string,
  args: {
    remoteNormalized?: string | null;
    name: string;
    rootPath?: string;
    defaultBranch?: string | null;
    createIfMissing?: boolean;
  },
  sqlOverride?: SqlClient
) {
  return withTenantTx(
    orgId,
    async (tx) => {
      const remote = args.remoteNormalized?.trim().toLowerCase() || null;
      if (remote) {
        const existingRemote = await tx`
          SELECT p.id, p.name, p.sync_level, p.default_branch, p.archived_at, p.git_remote
          FROM project_remotes pr
          JOIN projects p ON p.id = pr.project_id
          WHERE pr.org_id = ${orgId} AND pr.remote_normalized = ${remote}
          LIMIT 1
        `;
        if (existingRemote[0]) {
          return { created: false, project: existingRemote[0] };
        }
        const existingProj = await tx`
          SELECT id, name, sync_level, default_branch, archived_at, git_remote
          FROM projects
          WHERE org_id = ${orgId} AND git_remote = ${remote}
          ORDER BY created_at ASC
          LIMIT 1
        `;
        if (existingProj[0]) {
          await tx`
            INSERT INTO project_remotes (id, org_id, project_id, remote_normalized, created_at)
            VALUES (${newId()}, ${orgId}, ${existingProj[0].id}, ${remote}, ${nowMs()})
            ON CONFLICT (org_id, remote_normalized) DO NOTHING
          `;
          return { created: false, project: existingProj[0] };
        }
      }

      if (args.createIfMissing === false) {
        return { created: false, project: null };
      }

      const now = nowMs();
      const candidateId = newId();
      if (remote) {
        // Concurrency-safe get-or-create using ON CONFLICT (org_id, remote_normalized)
        const insertedRemote = await tx`
          INSERT INTO project_remotes (id, org_id, project_id, remote_normalized, created_at)
          VALUES (${newId()}, ${orgId}, ${candidateId}, ${remote}, ${now})
          ON CONFLICT (org_id, remote_normalized) DO NOTHING
          RETURNING project_id
        `;
        if (!insertedRemote[0]) {
          const winner = await tx`
            SELECT p.id, p.name, p.sync_level, p.default_branch, p.archived_at, p.git_remote
            FROM project_remotes pr
            JOIN projects p ON p.id = pr.project_id
            WHERE pr.org_id = ${orgId} AND pr.remote_normalized = ${remote}
            LIMIT 1
          `;
          return { created: false, project: winner[0] ?? null };
        }
      }

      await tx`
        INSERT INTO projects (
          id, org_id, owner_user_id, created_by, name, root_path,
          git_remote, sync_level, default_branch, created_at, updated_at
        ) VALUES (
          ${candidateId}, ${orgId}, ${userId}, ${userId}, ${args.name},
          ${args.rootPath ?? ""}, ${remote}, 'metadata_only',
          ${args.defaultBranch ?? null}, ${now}, ${now}
        )
        ON CONFLICT (id) DO NOTHING
      `;

      const created = await tx`
        SELECT id, name, sync_level, default_branch, archived_at, git_remote
        FROM projects WHERE id = ${candidateId} AND org_id = ${orgId}
        LIMIT 1
      `;
      return { created: true, project: created[0] };
    },
    sqlOverride
  );
}

export async function listProjectsRepo(orgId: string, sqlOverride?: SqlClient) {
  return withTenantTx(
    orgId,
    async (tx) => {
      return tx`
        SELECT p.id, p.name, p.git_remote, p.sync_level, p.default_branch,
               p.archived_at, p.created_at, p.updated_at,
               COUNT(DISTINCT CASE WHEN t.deleted_at IS NULL AND t.status != 'merged' THEN t.id END)::int AS task_count,
               COUNT(DISTINCT r.user_id)::int AS active_member_count
        FROM projects p
        LEFT JOIN tasks t ON t.project_id = p.id AND t.org_id = ${orgId}
        LEFT JOIN agent_runs r ON r.project_id = p.id AND r.org_id = ${orgId}
        WHERE p.org_id = ${orgId}
        GROUP BY p.id
        ORDER BY p.updated_at DESC
      `;
    },
    sqlOverride
  );
}

export async function getProjectDetailRepo(
  orgId: string,
  projectId: string,
  sqlOverride?: SqlClient
) {
  return withTenantTx(
    orgId,
    async (tx) => {
      const projRows = await tx`
        SELECT id, name, root_path, git_remote, sync_level, default_branch,
               archived_at, created_by, created_at, updated_at
        FROM projects
        WHERE id = ${projectId} AND org_id = ${orgId}
        LIMIT 1
      `;
      if (!projRows[0]) return null;
      const remotes = await tx`
        SELECT id, remote_normalized, created_at
        FROM project_remotes
        WHERE project_id = ${projectId} AND org_id = ${orgId}
        ORDER BY created_at ASC
      `;
      return { project: projRows[0], remotes };
    },
    sqlOverride
  );
}

export async function updateProjectRepo(
  orgId: string,
  projectId: string,
  patch: {
    name?: string;
    syncLevel?: SyncLevel;
    defaultBranch?: string | null;
    archivedAt?: number | null;
  },
  sqlOverride?: SqlClient
) {
  return withTenantTx(
    orgId,
    async (tx) => {
      const rows = await tx`
        SELECT id, name, sync_level, default_branch, archived_at
        FROM projects WHERE id = ${projectId} AND org_id = ${orgId} LIMIT 1
      `;
      if (!rows[0]) return null;
      const cur = rows[0] as {
        id: string;
        name: string;
        sync_level: SyncLevel;
        default_branch: string | null;
        archived_at: number | null;
      };
      const nextName = patch.name ?? cur.name;
      const nextLevel = patch.syncLevel ?? cur.sync_level;
      const nextBranch =
        patch.defaultBranch !== undefined ? patch.defaultBranch : cur.default_branch;
      const nextArchived =
        patch.archivedAt !== undefined ? patch.archivedAt : cur.archived_at;

      await tx`
        UPDATE projects
        SET name = ${nextName},
            sync_level = ${nextLevel},
            default_branch = ${nextBranch},
            archived_at = ${nextArchived},
            updated_at = ${nowMs()}
        WHERE id = ${projectId} AND org_id = ${orgId}
      `;
      return {
        id: projectId,
        name: nextName,
        sync_level: nextLevel,
        default_branch: nextBranch,
        archived_at: nextArchived,
      };
    },
    sqlOverride
  );
}

export async function purgeProjectExcludedFieldsRepo(
  orgId: string,
  projectId: string,
  targetLevel: SyncLevel,
  sqlOverride?: SqlClient
): Promise<number> {
  return withTenantTx(
    orgId,
    async (tx) => {
      if (targetLevel === "full") return 0;
      if (targetLevel === "local_only") {
        const res = await tx`DELETE FROM events WHERE project_id = ${projectId} AND org_id = ${orgId}`;
        await tx`DELETE FROM checkpoints WHERE project_id = ${projectId} AND org_id = ${orgId}`;
        await tx`DELETE FROM agent_runs WHERE project_id = ${projectId} AND org_id = ${orgId}`;
        await tx`DELETE FROM tasks WHERE project_id = ${projectId} AND org_id = ${orgId}`;
        return res.count ?? 0;
      }

      const evRows = await tx`
        SELECT id, type, summary, payload_json, redactions, redaction_version
        FROM events WHERE project_id = ${projectId} AND org_id = ${orgId}
      `;
      for (const ev of evRows) {
        const clean = sanitizeEventForSyncLevel(ev as Record<string, unknown>, "metadata_only");
        const summary = String(clean.summary ?? "");
        await tx`
          UPDATE events
          SET summary = ${summary},
              payload_json = ${String(clean.payload_json ?? "{}")},
              raw_payload = NULL,
              search_tsv = to_tsvector('english', coalesce(${summary}, ''))
          WHERE id = ${ev.id} AND org_id = ${orgId}
        `;
      }
      return evRows.length;
    },
    sqlOverride
  );
}

export async function addProjectRemoteRepo(
  orgId: string,
  projectId: string,
  remoteNormalized: string,
  sqlOverride?: SqlClient
) {
  return withTenantTx(
    orgId,
    async (tx) => {
      const proj = await tx`SELECT id FROM projects WHERE id = ${projectId} AND org_id = ${orgId} LIMIT 1`;
      if (!proj[0]) return null;
      const id = newId();
      await tx`
        INSERT INTO project_remotes (id, org_id, project_id, remote_normalized, created_at)
        VALUES (${id}, ${orgId}, ${projectId}, ${remoteNormalized}, ${nowMs()})
        ON CONFLICT (org_id, remote_normalized) DO NOTHING
      `;
      const row = await tx`
        SELECT id, project_id, remote_normalized, created_at
        FROM project_remotes
        WHERE org_id = ${orgId} AND remote_normalized = ${remoteNormalized}
        LIMIT 1
      `;
      return row[0] ?? null;
    },
    sqlOverride
  );
}

export async function removeProjectRemoteRepo(
  orgId: string,
  projectId: string,
  remoteId: string,
  sqlOverride?: SqlClient
): Promise<boolean> {
  return withTenantTx(
    orgId,
    async (tx) => {
      const res = await tx`
        DELETE FROM project_remotes
        WHERE id = ${remoteId} AND project_id = ${projectId} AND org_id = ${orgId}
      `;
      return (res.count ?? 0) > 0;
    },
    sqlOverride
  );
}

export async function getProjectActivityRepo(
  orgId: string,
  projectId: string,
  opts: { cursor?: number; limit?: number } = {},
  sqlOverride?: SqlClient
) {
  return withTenantTx(
    orgId,
    async (tx) => {
      const limit = Math.min(Math.max(1, opts.limit ?? 30), 100);
      const cursor = opts.cursor ?? Number.MAX_SAFE_INTEGER;
      const rows = await tx`
        SELECT e.id, e.task_id, e.type, e.ts, e.agent, e.summary, e.user_id,
               t.title AS task_title, t.status AS task_status,
               COALESCE(u.display_name, u.name, CASE WHEN m.user_id IS NULL THEN 'Former member' ELSE split_part(u.email, '@', 1) END) AS author_label
        FROM events e
        JOIN tasks t ON t.id = e.task_id
        LEFT JOIN users u ON u.id = e.user_id
        LEFT JOIN memberships m ON m.org_id = ${orgId} AND m.user_id = e.user_id
        WHERE e.org_id = ${orgId}
          AND e.project_id = ${projectId}
          AND t.deleted_at IS NULL
          AND e.ts < ${cursor}
          AND e.type IN ('USER_PROMPT', 'DECISION', 'TEST', 'CHECKPOINT', 'TASK_MERGED')
        ORDER BY e.ts DESC
        LIMIT ${limit + 1}
      `;
      const hasMore = rows.length > limit;
      const items = hasMore ? rows.slice(0, limit) : rows;
      const nextCursor = hasMore ? (items[items.length - 1] as { ts: number }).ts : null;
      return { items, nextCursor, hasMore };
    },
    sqlOverride
  );
}

export async function getProjectFilesRepo(
  orgId: string,
  projectId: string,
  limit = 100,
  sqlOverride?: SqlClient
) {
  return withTenantTx(
    orgId,
    async (tx) => {
      return tx`
        SELECT e.id, e.task_id, e.ts, e.type, e.summary, e.payload_json, e.user_id,
               t.title AS task_title,
               COALESCE(u.display_name, u.name, CASE WHEN m.user_id IS NULL THEN 'Former member' ELSE split_part(u.email, '@', 1) END) AS author_label
        FROM events e
        JOIN tasks t ON t.id = e.task_id
        LEFT JOIN users u ON u.id = e.user_id
        LEFT JOIN memberships m ON m.org_id = ${orgId} AND m.user_id = e.user_id
        WHERE e.org_id = ${orgId}
          AND e.project_id = ${projectId}
          AND t.deleted_at IS NULL
          AND e.type IN ('FILE_EDIT', 'FILE_READ')
        ORDER BY e.ts DESC
        LIMIT ${limit}
      `;
    },
    sqlOverride
  );
}

export type ProjectTasksFilter = {
  userId?: string;
  agent?: string;
  status?: string;
  branch?: string;
  from?: number;
  to?: number;
  cursorUpdatedAt?: number;
  cursorId?: string;
  limit?: number;
};

export async function listProjectTasksRepo(
  orgId: string,
  projectId: string,
  filters: ProjectTasksFilter = {},
  sqlOverride?: SqlClient
) {
  return withTenantTx(
    orgId,
    async (tx) => {
      const limit = Math.min(Math.max(1, filters.limit ?? 25), 100);
      const hasCursor = filters.cursorUpdatedAt != null && filters.cursorId;
      const rows = await tx`
        SELECT t.id, t.project_id, t.title, t.status, t.source, t.created_by_user_id,
               t.created_at, t.updated_at,
               u.avatar_url AS author_avatar_url,
               COALESCE(u.display_name, u.name, CASE WHEN m.user_id IS NULL THEN 'Former member' ELSE split_part(u.email, '@', 1) END) AS author_label,
               CASE WHEN m.user_id IS NULL THEN true ELSE false END AS is_former_member,
               (SELECT r1.agent FROM agent_runs r1 WHERE r1.task_id = t.id AND r1.org_id = ${orgId} ORDER BY r1.started_at DESC LIMIT 1) AS primary_agent,
               COALESCE((SELECT ARRAY_AGG(DISTINCT ra1.agent) FROM agent_runs ra1 WHERE ra1.task_id = t.id AND ra1.org_id = ${orgId}), ARRAY[]::text[]) AS agents,
               (SELECT r2.git_branch FROM agent_runs r2 WHERE r2.task_id = t.id AND r2.org_id = ${orgId} AND r2.git_branch IS NOT NULL ORDER BY r2.started_at DESC LIMIT 1) AS git_branch,
               COUNT(DISTINCT r.user_id)::int AS contributor_count
        FROM tasks t
        LEFT JOIN users u ON u.id = t.created_by_user_id
        LEFT JOIN memberships m ON m.org_id = ${orgId} AND m.user_id = t.created_by_user_id
        LEFT JOIN agent_runs r ON r.task_id = t.id AND r.org_id = ${orgId}
        WHERE t.org_id = ${orgId}
          AND t.project_id = ${projectId}
          AND t.deleted_at IS NULL
          AND t.status != 'merged'
          ${filters.userId ? tx`AND (t.created_by_user_id = ${filters.userId} OR EXISTS (SELECT 1 FROM agent_runs rf WHERE rf.task_id = t.id AND rf.org_id = ${orgId} AND rf.user_id = ${filters.userId}))` : tx``}
          ${filters.agent ? tx`AND EXISTS (SELECT 1 FROM agent_runs ra WHERE ra.task_id = t.id AND ra.org_id = ${orgId} AND ra.agent = ${filters.agent})` : tx``}
          ${filters.status ? tx`AND t.status = ${filters.status}` : tx``}
          ${filters.branch ? tx`AND EXISTS (SELECT 1 FROM agent_runs rb WHERE rb.task_id = t.id AND rb.org_id = ${orgId} AND rb.git_branch = ${filters.branch})` : tx``}
          ${filters.from != null ? tx`AND t.updated_at >= ${filters.from}` : tx``}
          ${filters.to != null ? tx`AND t.updated_at <= ${filters.to}` : tx``}
          ${hasCursor ? tx`AND (t.updated_at < ${filters.cursorUpdatedAt!} OR (t.updated_at = ${filters.cursorUpdatedAt!} AND t.id < ${filters.cursorId!}))` : tx``}
        GROUP BY t.id, u.avatar_url, u.display_name, u.name, u.email, m.user_id
        ORDER BY t.updated_at DESC, t.id DESC
        LIMIT ${limit + 1}
      `;
      const hasMore = rows.length > limit;
      const items = hasMore ? rows.slice(0, limit) : rows;
      const last = items[items.length - 1] as { updated_at: number; id: string } | undefined;
      return {
        items,
        hasMore,
        nextCursor: hasMore && last ? `${last.updated_at}:${last.id}` : null,
      };
    },
    sqlOverride
  );
}
