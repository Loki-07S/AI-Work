import { can } from "@aiwork/authz";
import { buildTaskGlance, type TimelineEventInput } from "@aiwork/core";
import { getSql, newId, nowMs, withTenantTx, type SqlClient } from "@/lib/db";
import type { TenantContext } from "@/lib/tenant";
import {
  deleteProjectRepo,
  deleteTaskRepo,
  detachRunRepo,
  getDashboardRepo,
  getTaskDetailRepo,
  getTaskOwnerRepo,
  renameTaskRepo,
} from "@/repos/workspace.repo";
import { ServiceError } from "./org.service";

const STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "what", "how", "why",
  "are", "was", "were", "does", "into", "about", "your", "have", "will", "can",
  "file", "files", "code", "work", "folder", "explain", "summarize", "check",
]);

function wordsOf(s: string): Set<string> {
  return new Set((s.toLowerCase().match(/[a-z0-9_]{3,}/g) ?? []).filter((w) => !STOPWORDS.has(w)));
}

export async function getDashboardService(
  ctx: TenantContext,
  opts: { projectId?: string; q?: string } = {},
  sqlOverride?: SqlClient
) {
  if (!can(ctx.role, "org:view")) {
    throw new ServiceError(403, "Forbidden");
  }
  return getDashboardRepo(ctx.orgId, opts, sqlOverride);
}

export async function getTaskDetailService(
  ctx: TenantContext,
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
  if (!can(ctx.role, "org:view")) {
    throw new ServiceError(403, "Forbidden");
  }
  const res = await getTaskDetailRepo(ctx.orgId, taskId, opts, sqlOverride);
  if (!res) throw new ServiceError(404, "Task not found");
  if (res.eventsOnly) {
    return {
      events: res.events,
      hasMore: res.hasMore,
      nextCursor: res.nextCursor,
    };
  }

  const filesByTask = new Map<string, Set<string>>();
  for (const r of res.fileRows as unknown as Array<{ task_id: string; payload_json: string }>) {
    try {
      const p = JSON.parse(r.payload_json) as { path?: string };
      if (!p.path) continue;
      const set = filesByTask.get(r.task_id) ?? new Set<string>();
      set.add(p.path.replace(/\\/g, "/").toLowerCase());
      filesByTask.set(r.task_id, set);
    } catch {
      /* ignore */
    }
  }
  const task = res.task as { id: string; title: string };
  const myFiles = filesByTask.get(taskId) ?? new Set<string>();
  const myWords = wordsOf(task.title);

  const relatedTasks = (res.peerTasks as unknown as Array<{ id: string; title: string; status: string; source: string }>)
    .map((other) => {
      const otherFiles = filesByTask.get(other.id) ?? new Set<string>();
      const sharedFiles = [...myFiles].filter((f) => otherFiles.has(f));
      const otherWords = wordsOf(other.title);
      const sharedKeywords = [...myWords].filter((w) => otherWords.has(w));
      const score = sharedFiles.length * 3 + sharedKeywords.length;
      return {
        taskId: other.id,
        title: other.title,
        status: other.status,
        source: other.source,
        sharedFiles,
        sharedKeywords,
        score,
      };
    })
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3);

  const glance = buildTaskGlance(
    res.allEvents as unknown as TimelineEventInput[],
    {
      runs: res.agentRuns as unknown as Array<{
        author_label?: string;
        agent?: string;
        started_at?: number;
        ended_at?: number | null;
      }>,
      checkpoints: res.checkpoints as unknown as Array<{
        id: string;
        git_commit: string;
        label?: string | null;
        created_at: number;
      }>,
      syncLevel: (res.task as { project_sync_level?: string }).project_sync_level,
    }
  );

  const decisionsVisibleToTeam =
    ["1", "true", "yes"].includes(String(process.env.DECISIONS_VISIBLE_TO_TEAM ?? "").trim().toLowerCase());
  const rawDecisions = (res.decisionRows ?? []) as unknown as Array<{
    id: string;
    kind: string;
    text: string;
    status: string;
    confidence: number;
    verified: boolean;
    verdict: string;
    source_event_ids_json: string;
    evidence_json: string | null;
    author_user_id: string | null;
    category?: string | null;
    rationale?: string | null;
    rationale_type?: string | null;
    review_status?: string | null;
    prompt_version?: string | null;
    superseded_by?: string | null;
    superseded_at?: number | null;
  }>;
  const decisions = rawDecisions
    .filter((d) => {
      if (!decisionsVisibleToTeam && d.author_user_id && d.author_user_id !== ctx.userId) {
        return false;
      }
      return true;
    })
    .map((d) => {
      let sourceEventIds: string[] = [];
      try {
        const parsed = JSON.parse(d.source_event_ids_json ?? "[]");
        if (Array.isArray(parsed)) sourceEventIds = parsed.map(String);
      } catch {
        /* ignore */
      }
      return {
        id: d.id,
        kind: d.kind === "rejected_approach" ? "rejected_approach" : "decision",
        text: d.text,
        status: d.status,
        confidence: Number(d.confidence ?? 0.5),
        verified: Boolean(d.verified),
        verdict: d.verdict ?? "pending",
        sourceEventIds,
        evidence: d.evidence_json ?? null,
        category: d.category ?? null,
        rationale: d.rationale ?? null,
        rationaleType: d.rationale_type ?? null,
        reviewStatus: d.review_status ?? "unreviewed",
        promptVersion: d.prompt_version ?? null,
        supersededBy: d.superseded_by ?? null,
        supersededAt: d.superseded_at != null ? Number(d.superseded_at) : null,
      };
    })
    .sort((a, b) => {
      const aSup = a.supersededBy ? 1 : 0;
      const bSup = b.supersededBy ? 1 : 0;
      if (aSup !== bSup) return aSup - bSup;
      const rank = (s: string) => (s === "confirmed" ? 0 : s === "edited" ? 1 : s === "proposed" ? 2 : 3);
      const ra = rank(a.status);
      const rb = rank(b.status);
      if (ra !== rb) return ra - rb;
      return b.confidence - a.confidence;
    });

  return {
    task: res.task,
    agentRuns: res.agentRuns,
    events: res.events,
    hasMore: res.hasMore,
    nextCursor: res.nextCursor,
    checkpoints: res.checkpoints,
    relatedTasks,
    contributors: res.contributors,
    decisions,
    glance,
    intelligenceStatus: res.intelligenceStatus ?? null,
    intelligenceJobs: res.intelligenceJobs ?? [],
    persistedSummary: res.persistedSummary ?? null,
  };
}

export async function renameTaskService(
  ctx: TenantContext,
  taskId: string,
  title: string,
  sqlOverride?: SqlClient
) {
  const db = sqlOverride ?? getSql();
  const task = await getTaskOwnerRepo(ctx.orgId, taskId, db);
  if (!task) throw new ServiceError(404, "Task not found");

  const allowed =
    can(ctx.role, "task:rename_any") ||
    can(ctx.role, "task:rename_own", {
      actorUserId: ctx.userId,
      resourceOwnerUserId: task.created_by_user_id,
    });
  if (!allowed) throw new ServiceError(403, "Forbidden");

  await renameTaskRepo(ctx.orgId, taskId, title, db);
  return { ok: true, id: taskId, title, title_source: "manual" };
}

export async function deleteTaskService(
  ctx: TenantContext,
  taskId: string,
  sqlOverride?: SqlClient
) {
  const db = sqlOverride ?? getSql();
  const task = await getTaskOwnerRepo(ctx.orgId, taskId, db);
  if (!task) throw new ServiceError(404, "Task not found");

  const allowed =
    can(ctx.role, "task:delete_any") ||
    can(ctx.role, "task:delete_own", {
      actorUserId: ctx.userId,
      resourceOwnerUserId: task.created_by_user_id,
    });
  if (!allowed) throw new ServiceError(403, "Forbidden");

  await deleteTaskRepo(ctx.orgId, taskId, db);
  return { ok: true };
}

export async function deleteProjectService(
  ctx: TenantContext,
  projectId: string,
  sqlOverride?: SqlClient
) {
  if (!can(ctx.role, "project:delete")) {
    throw new ServiceError(403, "Forbidden");
  }
  const ok = await deleteProjectRepo(ctx.orgId, projectId, sqlOverride);
  if (!ok) throw new ServiceError(404, "Project not found");
  return { ok: true };
}

export async function detachRunService(
  ctx: TenantContext,
  taskId: string,
  runId: string,
  sqlOverride?: SqlClient
) {
  const canDetachAny = can(ctx.role, "task:rename_any");
  const res = await detachRunRepo(ctx.orgId, taskId, runId, ctx.userId, canDetachAny, sqlOverride);
  if (!res.ok) throw new ServiceError(res.status, res.error);
  return res;
}

export async function mergeTasksService(
  ctx: TenantContext,
  sourceTaskId: string,
  targetTaskId: string,
  sqlOverride?: SqlClient
) {
  if (!can(ctx.role, "task:rename_any") && !can(ctx.role, "task:rename_own")) {
    throw new ServiceError(403, "Forbidden");
  }
  if (sourceTaskId === targetTaskId) {
    throw new ServiceError(400, "Cannot merge a task into itself");
  }

  return withTenantTx(
    ctx.orgId,
    async (tx) => {
      const rows = await tx`
        SELECT id, project_id, title, created_by_user_id
        FROM tasks
        WHERE id IN (${sourceTaskId}, ${targetTaskId}) AND org_id = ${ctx.orgId}
      `;
      const source = rows.find((r) => r.id === sourceTaskId);
      const target = rows.find((r) => r.id === targetTaskId);
      if (!source || !target) throw new ServiceError(404, "Task not found");
      if (source.project_id !== target.project_id) {
        throw new ServiceError(400, "Cannot merge tasks across different projects");
      }

      if (!can(ctx.role, "task:rename_any")) {
        const ownSrc = can(ctx.role, "task:rename_own", {
          actorUserId: ctx.userId,
          resourceOwnerUserId: source.created_by_user_id as string | null,
        });
        const ownTgt = can(ctx.role, "task:rename_own", {
          actorUserId: ctx.userId,
          resourceOwnerUserId: target.created_by_user_id as string | null,
        });
        if (!ownSrc || !ownTgt) throw new ServiceError(403, "Forbidden");
      }

      const ts = nowMs();
      await tx`UPDATE agent_runs SET task_id = ${targetTaskId}, updated_at = ${ts} WHERE task_id = ${sourceTaskId} AND org_id = ${ctx.orgId}`;
      await tx`UPDATE events SET task_id = ${targetTaskId}, updated_at = ${ts} WHERE task_id = ${sourceTaskId} AND org_id = ${ctx.orgId}`;
      await tx`UPDATE checkpoints SET task_id = ${targetTaskId}, updated_at = ${ts} WHERE task_id = ${sourceTaskId} AND org_id = ${ctx.orgId}`;
      await tx`UPDATE decisions SET task_id = ${targetTaskId}, updated_at = ${ts} WHERE task_id = ${sourceTaskId} AND org_id = ${ctx.orgId}`;
      await tx`UPDATE tasks SET status = 'merged', updated_at = ${ts} WHERE id = ${sourceTaskId} AND org_id = ${ctx.orgId}`;
      await tx`UPDATE tasks SET updated_at = ${ts} WHERE id = ${targetTaskId} AND org_id = ${ctx.orgId}`;

      const latestRuns = await tx`
        SELECT id, agent FROM agent_runs WHERE task_id = ${targetTaskId} AND org_id = ${ctx.orgId} ORDER BY started_at DESC LIMIT 1
      `;
      const latestRun = latestRuns[0] as { id: string; agent: string } | undefined;
      const mergeEventId = newId();
      const summary = `Merged task "${String(source.title)}" (${sourceTaskId.slice(0, 10)})`;
      await tx`
        INSERT INTO events (
          id, org_id, project_id, task_id, agent_run_id, type, ts, agent,
          generation_id, parent_event_id, dedupe_key, summary,
          payload_json, raw_payload, is_derived, updated_at
        ) VALUES (
          ${mergeEventId}, ${ctx.orgId}, ${String(target.project_id)}, ${targetTaskId},
          ${latestRun?.id ?? "system"}, 'TASK_MERGED', ${ts},
          ${latestRun?.agent ?? "system"}, NULL, NULL,
          ${`merge-${mergeEventId}`}, ${summary},
          ${JSON.stringify({ sourceTaskId, sourceTitle: source.title, targetTaskId })},
          NULL, 1, ${ts}
        )
      `;
      return { ok: true, sourceTaskId, targetTaskId, mergeEventId };
    },
    sqlOverride
  );
}

export async function updateTaskService(
  ctx: TenantContext,
  taskId: string,
  patch: { title?: string; status?: "open" | "done" },
  sqlOverride?: SqlClient
) {
  const db = sqlOverride ?? getSql();
  const task = await getTaskOwnerRepo(ctx.orgId, taskId, db);
  if (!task) throw new ServiceError(404, "Task not found");

  if (patch.title !== undefined) {
    const allowed =
      can(ctx.role, "task:rename_any") ||
      can(ctx.role, "task:rename_own", {
        actorUserId: ctx.userId,
        resourceOwnerUserId: task.created_by_user_id,
      });
    if (!allowed) throw new ServiceError(403, "Forbidden");
    await renameTaskRepo(ctx.orgId, taskId, patch.title, db);
  }

  if (patch.status !== undefined) {
    const nextStatus = patch.status;
    const allowed = can(ctx.role, "task:mark_done", {
      actorUserId: ctx.userId,
      resourceOwnerUserId: task.created_by_user_id,
    });
    if (!allowed) throw new ServiceError(403, "Forbidden");
    await withTenantTx(
      ctx.orgId,
      async (tx) => {
        await tx`
          UPDATE tasks SET status = ${nextStatus}, updated_at = ${nowMs()}
          WHERE id = ${taskId} AND org_id = ${ctx.orgId}
        `;
      },
      db
    );
  }

  return { ok: true, id: taskId, ...patch };
}

export async function purgeTaskCloudService(
  ctx: TenantContext,
  taskId: string,
  sqlOverride?: SqlClient
) {
  const db = sqlOverride ?? getSql();
  const task = await getTaskOwnerRepo(ctx.orgId, taskId, db);
  if (!task) throw new ServiceError(404, "Task not found");

  if (
    !can(ctx.role, "task:set_private", {
      actorUserId: ctx.userId,
      resourceOwnerUserId: task.created_by_user_id,
    })
  ) {
    throw new ServiceError(403, "Forbidden");
  }

  await withTenantTx(
    ctx.orgId,
    async (tx) => {
      await tx`DELETE FROM events WHERE task_id = ${taskId} AND org_id = ${ctx.orgId}`;
      await tx`DELETE FROM checkpoints WHERE task_id = ${taskId} AND org_id = ${ctx.orgId}`;
      await tx`DELETE FROM agent_runs WHERE task_id = ${taskId} AND org_id = ${ctx.orgId}`;
      await tx`DELETE FROM tasks WHERE id = ${taskId} AND org_id = ${ctx.orgId}`;
    },
    db
  );
  return { ok: true, purgedTaskId: taskId };
}
