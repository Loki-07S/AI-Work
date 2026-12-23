import { NextRequest, NextResponse } from "next/server";
import { can } from "@aiwork/authz";
import { handleApiError } from "@/lib/http";
import { newId, nowMs, withTenantTx } from "@/lib/db";
import { authErrorResponse, resolveTenantContext } from "@/lib/tenant";

export async function GET(
  req: NextRequest,
  context: { params: { id: string } }
) {
  const res = await resolveTenantContext(req);
  if (!res.ok) return authErrorResponse(res);
  if (!can(res.ctx.role, "task:view")) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  try {
    const data = await withTenantTx(res.ctx.orgId, async (tx) => {
      const taskRows = await tx`
        SELECT id, project_id, title, status
        FROM tasks
        WHERE id = ${context.params.id} AND org_id = ${res.ctx.orgId} AND deleted_at IS NULL
        LIMIT 1
      `;
      if (!taskRows[0]) return null;

      const [statusRows, jobs, summaryRows, decisions] = await Promise.all([
        tx`
          SELECT * FROM task_intelligence_status
          WHERE task_id = ${context.params.id} AND org_id = ${res.ctx.orgId}
          LIMIT 1
        `.catch(() => []),
        tx`
          SELECT id, job_type, status, attempts, max_attempts, model, provider, prompt_version, tokens_used, last_error, created_at, updated_at, completed_at
          FROM intelligence_jobs
          WHERE task_id = ${context.params.id} AND org_id = ${res.ctx.orgId}
          ORDER BY updated_at DESC
          LIMIT 25
        `.catch(() => []),
        tx`
          SELECT task_id, events_hash, summary_text, cited_event_ids_json, model, prompt_version, next_steps_json, outcome_status, created_at, updated_at
          FROM task_summaries
          WHERE task_id = ${context.params.id} AND org_id = ${res.ctx.orgId}
          LIMIT 1
        `.catch(() => []),
        tx`
          SELECT * FROM decisions
          WHERE task_id = ${context.params.id} AND org_id = ${res.ctx.orgId}
          ORDER BY updated_at DESC
        `.catch(() => []),
      ]);

      return {
        task: taskRows[0],
        status: statusRows[0] ?? null,
        jobs,
        summary: summaryRows[0] ?? null,
        decisions,
      };
    });

    if (!data) {
      return NextResponse.json({ error: "Task not found" }, { status: 404 });
    }
    return NextResponse.json(data);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(
  req: NextRequest,
  context: { params: { id: string } }
) {
  const res = await resolveTenantContext(req);
  if (!res.ok) return authErrorResponse(res);

  try {
    const out = await withTenantTx(res.ctx.orgId, async (tx) => {
      const taskRows = await tx`
        SELECT id, project_id, created_by_user_id
        FROM tasks
        WHERE id = ${context.params.id} AND org_id = ${res.ctx.orgId} AND deleted_at IS NULL
        LIMIT 1
      `;
      const task = taskRows[0] as
        | { id: string; project_id: string; created_by_user_id: string | null }
        | undefined;
      if (!task) return { code: 404 as const };

      let isContributor = task.created_by_user_id === res.ctx.userId;
      if (!isContributor && !can(res.ctx.role, "intelligence:retry_any")) {
        const runRows = await tx`
          SELECT 1 FROM agent_runs
          WHERE task_id = ${task.id} AND org_id = ${res.ctx.orgId} AND user_id = ${res.ctx.userId}
          LIMIT 1
        `;
        isContributor = runRows.length > 0;
      }

      const allowed =
        can(res.ctx.role, "intelligence:retry_any") ||
        can(res.ctx.role, "intelligence:retry_own", {
          actorUserId: res.ctx.userId,
          resourceOwnerUserId: isContributor
            ? res.ctx.userId
            : (task.created_by_user_id ?? "__unowned__"),
        });
      if (!allowed) return { code: 403 as const };

      const ts = nowMs();
      const requeued = await tx`
        UPDATE intelligence_jobs
        SET status = 'pending', attempts = 0, last_error = NULL,
            debounce_until = ${ts}, next_run_at = ${ts}, updated_at = ${ts}
        WHERE task_id = ${task.id} AND org_id = ${res.ctx.orgId} AND status IN ('failed', 'skipped')
        RETURNING id
      `.catch(() => []);

      if (requeued.length === 0) {
        const jobId = newId();
        const hash = `retry-${ts}`;
        await tx`
          INSERT INTO intelligence_jobs (
            id, org_id, project_id, task_id, job_type, events_hash, dedupe_key,
            status, attempts, max_attempts, debounce_until, next_run_at, created_at, updated_at
          ) VALUES (
            ${jobId}, ${res.ctx.orgId}, ${task.project_id}, ${task.id}, 'decision_extract', ${hash},
            ${`${task.id}:decision_extract:${hash}`}, 'pending', 0, 4, ${ts}, ${ts}, ${ts}, ${ts}
          )
          ON CONFLICT (org_id, task_id, job_type, events_hash) DO NOTHING
        `.catch(() => undefined);
      }

      await tx`
        INSERT INTO task_intelligence_status (
          task_id, org_id, project_id, status, last_error, pending_jobs_count, updated_at
        ) VALUES (
          ${task.id}, ${res.ctx.orgId}, ${task.project_id}, 'pending', NULL, 1, ${ts}
        )
        ON CONFLICT (task_id) DO UPDATE SET
          status = 'pending',
          last_error = NULL,
          pending_jobs_count = GREATEST(task_intelligence_status.pending_jobs_count, 1),
          updated_at = ${ts}
      `.catch(() => undefined);

      return { code: 200 as const, requeuedCount: requeued.length };
    });

    if (out.code === 404) {
      return NextResponse.json({ error: "Task not found" }, { status: 404 });
    }
    if (out.code === 403) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }
    return NextResponse.json({ ok: true, requeuedCount: out.requeuedCount });
  } catch (err) {
    return handleApiError(err);
  }
}
