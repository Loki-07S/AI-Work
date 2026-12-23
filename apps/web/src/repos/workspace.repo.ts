import { newId, nowMs, withTenantTx, type SqlClient } from "@/lib/db";

export async function getDashboardRepo(
  orgId: string,
  opts: { projectId?: string; q?: string } = {},
  sqlOverride?: SqlClient
) {
  return withTenantTx(
    orgId,
    async (tx) => {
      const q = opts.q?.trim() ?? "";
      const projectId = opts.projectId?.trim() ?? "";

      const [projects, tasks, searchResults] = await Promise.all([
        tx`
          SELECT id, name, root_path, created_at, updated_at
          FROM projects
          WHERE org_id = ${orgId}
          ORDER BY updated_at DESC
        `,
        projectId
          ? tx`
              SELECT t.id, t.project_id, t.title, t.title_source, t.status, t.source,
                     t.created_by_user_id, t.created_at, t.updated_at,
                     p.name AS project_name,
                     COUNT(DISTINCT e.id)::int AS event_count,
                     COUNT(DISTINCT CASE WHEN e.type = 'FILE_EDIT' THEN e.id END)::int AS file_edit_count,
                     COUNT(DISTINCT c.id)::int AS checkpoint_count
              FROM tasks t
              JOIN projects p ON p.id = t.project_id
              LEFT JOIN events e ON e.task_id = t.id AND e.org_id = ${orgId}
              LEFT JOIN checkpoints c ON c.task_id = t.id AND c.org_id = ${orgId}
              WHERE t.org_id = ${orgId} AND t.project_id = ${projectId} AND t.status != 'merged'
              GROUP BY t.id, p.name
              ORDER BY t.updated_at DESC
              LIMIT 100
            `
          : tx`
              SELECT t.id, t.project_id, t.title, t.title_source, t.status, t.source,
                     t.created_by_user_id, t.created_at, t.updated_at,
                     p.name AS project_name,
                     COUNT(DISTINCT e.id)::int AS event_count,
                     COUNT(DISTINCT CASE WHEN e.type = 'FILE_EDIT' THEN e.id END)::int AS file_edit_count,
                     COUNT(DISTINCT c.id)::int AS checkpoint_count
              FROM tasks t
              JOIN projects p ON p.id = t.project_id
              LEFT JOIN events e ON e.task_id = t.id AND e.org_id = ${orgId}
              LEFT JOIN checkpoints c ON c.task_id = t.id AND c.org_id = ${orgId}
              WHERE t.org_id = ${orgId} AND t.status != 'merged'
              GROUP BY t.id, p.name
              ORDER BY t.updated_at DESC
              LIMIT 100
            `,
        q
          ? tx`
              SELECT e.id, e.task_id, e.project_id, e.type, e.ts, e.agent, e.summary, e.payload_json,
                     t.title AS task_title, p.name AS project_name
              FROM events e
              JOIN tasks t ON t.id = e.task_id
              JOIN projects p ON p.id = e.project_id
              WHERE e.org_id = ${orgId}
                AND (
                  e.summary ILIKE ${`%${q}%`}
                  OR e.payload_json ILIKE ${`%${q}%`}
                  OR t.title ILIKE ${`%${q}%`}
                )
              ORDER BY e.ts DESC
              LIMIT 50
            `
          : Promise.resolve([] as readonly object[]),
      ]);

      return { projects, tasks, searchResults };
    },
    sqlOverride
  );
}

function sliceEventsByTurns<T extends { type: string }>(
  rawEvents: readonly T[],
  turnLimit: number
): { events: T[]; hasMore: boolean } {
  let turns = 0;
  let cutIndex = -1;
  for (let i = 0; i < rawEvents.length; i++) {
    if (rawEvents[i].type === "USER_PROMPT") {
      turns++;
      if (turns > turnLimit) {
        cutIndex = i;
        break;
      }
    }
  }
  if (cutIndex >= 0) {
    return { events: rawEvents.slice(0, cutIndex), hasMore: true };
  }
  return { events: [...rawEvents], hasMore: false };
}

export async function getTaskDetailRepo(
  orgId: string,
  taskId: string,
  opts: {
    limit: number;
    offset?: number;
    cursorTs?: number;
    cursorId?: string;
    eventsOnly: boolean;
    byTurn?: boolean;
    turnLimit?: number;
  },
  sqlOverride?: SqlClient
) {
  return withTenantTx(
    orgId,
    async (tx) => {
      const taskRows = await tx`
        SELECT t.*, p.name AS project_name, p.root_path AS project_root_path, p.sync_level AS project_sync_level
        FROM tasks t
        JOIN projects p ON p.id = t.project_id
        WHERE t.id = ${taskId} AND t.org_id = ${orgId} AND t.deleted_at IS NULL
        LIMIT 1
      `;
      if (!taskRows[0]) return null;

      const hasCursor = opts.cursorTs != null && Boolean(opts.cursorId);

      if (opts.eventsOnly) {
        if (opts.byTurn) {
          const turnLimit = Math.min(Math.max(1, opts.turnLimit ?? 5), 25);
          const rawEvents = hasCursor
            ? await tx`
                SELECT id, task_id, type, ts, agent, summary, payload_json, is_derived
                FROM events
                WHERE task_id = ${taskId} AND org_id = ${orgId}
                  AND (ts > ${opts.cursorTs!} OR (ts = ${opts.cursorTs!} AND id > ${opts.cursorId!}))
                ORDER BY ts ASC, id ASC
                LIMIT 500
              `
            : await tx`
                SELECT id, task_id, type, ts, agent, summary, payload_json, is_derived
                FROM events
                WHERE task_id = ${taskId} AND org_id = ${orgId}
                ORDER BY ts ASC, id ASC
                LIMIT 500
              `;
          const sliced = sliceEventsByTurns(
            rawEvents as unknown as Array<{ type: string; ts: number; id: string }>,
            turnLimit
          );
          const last = sliced.events[sliced.events.length - 1];
          return {
            eventsOnly: true as const,
            events: sliced.events,
            hasMore: sliced.hasMore,
            nextCursor: sliced.hasMore && last ? `${last.ts}:${last.id}` : null,
          };
        }

        const rawEvents = hasCursor
          ? await tx`
              SELECT id, task_id, type, ts, agent, summary, payload_json, is_derived
              FROM events
              WHERE task_id = ${taskId} AND org_id = ${orgId}
                AND (ts > ${opts.cursorTs!} OR (ts = ${opts.cursorTs!} AND id > ${opts.cursorId!}))
              ORDER BY ts ASC, id ASC
              LIMIT ${opts.limit + 1}
            `
          : await tx`
              SELECT id, task_id, type, ts, agent, summary, payload_json, is_derived
              FROM events
              WHERE task_id = ${taskId} AND org_id = ${orgId}
              ORDER BY ts ASC, id ASC
              LIMIT ${opts.limit + 1}
            `;
        const hasMore = rawEvents.length > opts.limit;
        const events = hasMore ? rawEvents.slice(0, opts.limit) : rawEvents;
        const last = events[events.length - 1] as { ts: number; id: string } | undefined;
        return {
          eventsOnly: true as const,
          events,
          hasMore,
          nextCursor: hasMore && last ? `${last.ts}:${last.id}` : null,
        };
      }

      const task = taskRows[0] as { id: string; project_id: string; title: string };
      const eventFetchLimit = opts.byTurn ? 500 : opts.limit + 1;
      const [agentRuns, rawEvents, checkpoints, fileRows, peerTasks, contributors, decisionRows, intelligenceStatusRows, intelligenceJobs, summaryRows] = await Promise.all([
        tx`
          SELECT r.*, d.name AS device_name, d.os AS device_os,
                 COALESCE(u.display_name, u.name, CASE WHEN m.user_id IS NULL THEN 'Former member' ELSE split_part(u.email, '@', 1) END) AS author_label
          FROM agent_runs r
          LEFT JOIN devices d ON d.id = r.device_id
          LEFT JOIN users u ON u.id = r.user_id
          LEFT JOIN memberships m ON m.org_id = ${orgId} AND m.user_id = r.user_id
          WHERE r.task_id = ${taskId} AND r.org_id = ${orgId}
          ORDER BY r.started_at ASC
        `,
        tx`
          SELECT id, task_id, type, ts, agent, summary, payload_json, is_derived
          FROM events
          WHERE task_id = ${taskId} AND org_id = ${orgId}
          ORDER BY ts ASC, id ASC
          LIMIT ${eventFetchLimit}
        `,
        tx`SELECT * FROM checkpoints WHERE task_id = ${taskId} AND org_id = ${orgId} ORDER BY created_at DESC`,
        tx`SELECT task_id, payload_json FROM events WHERE project_id = ${task.project_id} AND org_id = ${orgId} AND type IN ('FILE_EDIT', 'FILE_READ')`,
        tx`SELECT id, title, status, source FROM tasks WHERE project_id = ${task.project_id} AND org_id = ${orgId} AND id != ${taskId} AND status != 'merged' AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 40`,
        tx`
          SELECT DISTINCT r.user_id,
                 COALESCE(u.display_name, u.name, CASE WHEN m.user_id IS NULL THEN 'Former member' ELSE split_part(u.email, '@', 1) END) AS label,
                 CASE WHEN m.user_id IS NULL THEN true ELSE false END AS is_former_member
          FROM agent_runs r
          LEFT JOIN users u ON u.id = r.user_id
          LEFT JOIN memberships m ON m.org_id = ${orgId} AND m.user_id = r.user_id
          WHERE r.task_id = ${taskId} AND r.org_id = ${orgId} AND r.user_id IS NOT NULL
        `,
        tx`
          SELECT * FROM decisions
          WHERE task_id = ${taskId} AND org_id = ${orgId}
          ORDER BY updated_at DESC
        `.catch(() => []),
        tx`
          SELECT * FROM task_intelligence_status
          WHERE task_id = ${taskId} AND org_id = ${orgId}
          LIMIT 1
        `.catch(() => []),
        tx`
          SELECT id, job_type, status, attempts, max_attempts, model, provider, prompt_version, tokens_used, last_error, created_at, updated_at, completed_at
          FROM intelligence_jobs
          WHERE task_id = ${taskId} AND org_id = ${orgId}
          ORDER BY updated_at DESC
          LIMIT 20
        `.catch(() => []),
        tx`
          SELECT task_id, events_hash, summary_text, cited_event_ids_json, model, prompt_version, next_steps_json, outcome_status, created_at, updated_at
          FROM task_summaries
          WHERE task_id = ${taskId} AND org_id = ${orgId}
          LIMIT 1
        `.catch(() => []),
      ]);

      let events: unknown[];
      let hasMore: boolean;
      if (opts.byTurn) {
        const sliced = sliceEventsByTurns(
          rawEvents as unknown as Array<{ type: string; ts: number; id: string }>,
          Math.min(Math.max(1, opts.turnLimit ?? 10), 50)
        );
        events = sliced.events;
        hasMore = sliced.hasMore;
      } else {
        hasMore = rawEvents.length > opts.limit;
        events = hasMore ? (rawEvents as unknown[]).slice(0, opts.limit) : (rawEvents as unknown[]);
      }
      const allEvents = hasMore
        ? await tx`
            SELECT id, task_id, type, ts, agent, summary, payload_json, is_derived
            FROM events
            WHERE task_id = ${taskId} AND org_id = ${orgId}
            ORDER BY ts ASC, id ASC
          `
        : events;
      const last = events[events.length - 1] as { ts: number; id: string } | undefined;
      return {
        eventsOnly: false as const,
        task: taskRows[0],
        agentRuns,
        events,
        allEvents,
        hasMore,
        nextCursor: hasMore && last ? `${last.ts}:${last.id}` : null,
        checkpoints,
        fileRows,
        peerTasks,
        contributors,
        decisionRows,
        intelligenceStatus: intelligenceStatusRows[0] ?? null,
        intelligenceJobs,
        persistedSummary: summaryRows[0] ?? null,
      };
    },
    sqlOverride
  );
}

export async function getTaskOwnerRepo(orgId: string, taskId: string, sqlOverride?: SqlClient) {
  return withTenantTx(
    orgId,
    async (tx) => {
      const rows = await tx`
        SELECT id, created_by_user_id FROM tasks WHERE id = ${taskId} AND org_id = ${orgId} LIMIT 1
      `;
      return (rows[0] as { id: string; created_by_user_id: string | null } | undefined) ?? null;
    },
    sqlOverride
  );
}

export async function renameTaskRepo(
  orgId: string,
  taskId: string,
  title: string,
  sqlOverride?: SqlClient
): Promise<boolean> {
  return withTenantTx(
    orgId,
    async (tx) => {
      const res = await tx`
        UPDATE tasks
        SET title = ${title}, title_source = 'manual', updated_at = ${nowMs()}
        WHERE id = ${taskId} AND org_id = ${orgId}
      `;
      return (res.count ?? 0) > 0;
    },
    sqlOverride
  );
}

export async function deleteTaskRepo(
  orgId: string,
  taskId: string,
  sqlOverride?: SqlClient
): Promise<boolean> {
  return withTenantTx(
    orgId,
    async (tx) => {
      await tx`DELETE FROM events WHERE task_id = ${taskId} AND org_id = ${orgId}`;
      await tx`DELETE FROM checkpoints WHERE task_id = ${taskId} AND org_id = ${orgId}`;
      await tx`DELETE FROM agent_runs WHERE task_id = ${taskId} AND org_id = ${orgId}`;
      const res = await tx`DELETE FROM tasks WHERE id = ${taskId} AND org_id = ${orgId}`;
      return (res.count ?? 0) > 0;
    },
    sqlOverride
  );
}

export async function deleteProjectRepo(
  orgId: string,
  projectId: string,
  sqlOverride?: SqlClient
): Promise<boolean> {
  return withTenantTx(
    orgId,
    async (tx) => {
      await tx`DELETE FROM events WHERE project_id = ${projectId} AND org_id = ${orgId}`;
      await tx`DELETE FROM checkpoints WHERE project_id = ${projectId} AND org_id = ${orgId}`;
      await tx`DELETE FROM agent_runs WHERE project_id = ${projectId} AND org_id = ${orgId}`;
      await tx`DELETE FROM tasks WHERE project_id = ${projectId} AND org_id = ${orgId}`;
      const res = await tx`DELETE FROM projects WHERE id = ${projectId} AND org_id = ${orgId}`;
      return (res.count ?? 0) > 0;
    },
    sqlOverride
  );
}

export async function detachRunRepo(
  orgId: string,
  taskId: string,
  runId: string,
  actorUserId: string,
  canDetachAny: boolean,
  sqlOverride?: SqlClient
): Promise<{ ok: true; restoredTaskId: string } | { ok: false; status: 400 | 403 | 404; error: string }> {
  return withTenantTx(
    orgId,
    async (tx) => {
      const runs = await tx`
        SELECT id, user_id, task_id, project_id, agent, started_at, ended_at FROM agent_runs
        WHERE id = ${runId} AND task_id = ${taskId} AND org_id = ${orgId}
        LIMIT 1
        FOR UPDATE
      `;
      const run = runs[0] as
        | {
            id: string;
            user_id: string | null;
            task_id: string;
            project_id: string;
            agent: string;
            started_at: number;
            ended_at: number | null;
          }
        | undefined;
      if (!run) return { ok: false, status: 404, error: "Run not found on this task" };
      if (!canDetachAny && run.user_id && run.user_id !== actorUserId) {
        return { ok: false, status: 403, error: "Forbidden" };
      }

      const evRows = await tx`
        SELECT payload_json FROM events
        WHERE org_id = ${orgId} AND task_id = ${taskId} AND agent_run_id = ${runId} AND type = 'TASK_ATTACHED'
        ORDER BY ts DESC
        LIMIT 1
      `;
      const rawPayload = (evRows[0] as { payload_json?: string } | undefined)?.payload_json;
      let fromTaskId: string | null = null;
      if (rawPayload) {
        try {
          const p = JSON.parse(rawPayload) as { fromTaskId?: string };
          if (typeof p.fromTaskId === "string") fromTaskId = p.fromTaskId;
        } catch {
          /* ignore */
        }
      }

      const ts = nowMs();
      if (fromTaskId) {
        await tx`
          UPDATE tasks SET status = 'open', updated_at = ${ts}
          WHERE id = ${fromTaskId} AND org_id = ${orgId} AND status = 'merged'
        `;
      } else {
        const countRows = await tx`
          SELECT COUNT(*)::int AS cnt FROM agent_runs WHERE task_id = ${taskId} AND org_id = ${orgId}
        `;
        if (Number((countRows[0] as { cnt: number } | undefined)?.cnt ?? 0) <= 1) {
          return { ok: false, status: 400, error: "Cannot detach the only run on a task" };
        }
        const promptRows = await tx`
          SELECT summary FROM events
          WHERE agent_run_id = ${runId} AND org_id = ${orgId} AND type = 'USER_PROMPT'
          ORDER BY ts ASC
          LIMIT 1
        `;
        const firstPrompt = String((promptRows[0] as { summary?: string } | undefined)?.summary ?? "").trim();
        const newTitle = (firstPrompt || `${run.agent} session ${runId.slice(0, 8)}`).slice(0, 80);
        fromTaskId = newId();
        await tx`
          INSERT INTO tasks (id, org_id, project_id, created_by_user_id, title, title_source, status, source, created_at, updated_at)
          VALUES (${fromTaskId}, ${orgId}, ${run.project_id}, ${run.user_id ?? actorUserId}, ${newTitle}, ${firstPrompt ? "prompt" : "auto"}, 'open', 'auto', ${ts}, ${ts})
        `;
      }
      const restoredTaskId: string = fromTaskId;
      await tx`
        UPDATE agent_runs SET task_id = ${restoredTaskId}, updated_at = ${ts}
        WHERE id = ${runId} AND task_id = ${taskId} AND org_id = ${orgId}
      `;
      await tx`
        UPDATE events SET task_id = ${restoredTaskId}, updated_at = ${ts}
        WHERE agent_run_id = ${runId} AND org_id = ${orgId} AND type != 'TASK_ATTACHED'
      `;
      const cpWindowStart = Number(run.started_at) - 5000;
      const cpWindowEnd = Number(run.ended_at ?? run.started_at) + 15000;
      await tx`
        UPDATE checkpoints SET task_id = ${restoredTaskId}, updated_at = ${ts}
        WHERE task_id = ${taskId}
          AND org_id = ${orgId}
          AND (
            agent_run_id = ${runId}
            OR (agent_run_id IS NULL AND created_at >= ${cpWindowStart} AND created_at <= ${cpWindowEnd})
          )
      `;
      const movedEventRows = await tx`
        SELECT id FROM events
        WHERE agent_run_id = ${runId} AND task_id = ${restoredTaskId} AND org_id = ${orgId}
      `;
      const movedEventIds = new Set(
        (movedEventRows as unknown as Array<{ id: string }>).map((e) => String(e.id))
      );
      if (movedEventIds.size > 0) {
        const remainingEventRows = await tx`
          SELECT id FROM events WHERE task_id = ${taskId} AND org_id = ${orgId}
        `;
        const remainingEventIds = new Set(
          (remainingEventRows as unknown as Array<{ id: string }>).map((e) => String(e.id))
        );
        const taskDecisions = await tx`
          SELECT id, source_event_ids_json FROM decisions
          WHERE task_id = ${taskId} AND org_id = ${orgId}
        `;
        for (const d of taskDecisions as unknown as Array<{ id: string; source_event_ids_json: string | null }>) {
          let cited: string[] = [];
          try {
            const parsed = JSON.parse(d.source_event_ids_json ?? "[]");
            if (Array.isArray(parsed)) cited = parsed.map(String);
          } catch {
            cited = [];
          }
          const citesMoved = cited.some((id) => movedEventIds.has(id));
          const citesRemaining = cited.some((id) => remainingEventIds.has(id));
          if (citesMoved && !citesRemaining) {
            await tx`
              UPDATE decisions SET task_id = ${restoredTaskId}, updated_at = ${ts}
              WHERE id = ${d.id} AND org_id = ${orgId}
            `;
          }
        }
      }
      return { ok: true, restoredTaskId };
    },
    sqlOverride
  );
}
