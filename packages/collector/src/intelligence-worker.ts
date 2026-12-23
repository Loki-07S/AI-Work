import { randomUUID } from "node:crypto";
import { nowMs } from "@aiwork/core";
import {
  claimNextDueIntelligenceJob,
  computeTaskEventsHashFromDb,
  getMeta,
  listEventsAfterCursorForTask,
  listEventsForTask,
  reconcileUnprocessedTasks,
  recoverStaleIntelligenceJobs,
  refreshTaskIntelligencePendingCount,
  renewIntelligenceJobLease,
  type IntelligenceJobRow,
  type SqliteDb,
} from "@aiwork/db";
import {
  createDefaultLlmCaller,
  extractDecisionsForTask,
  getDailyDecisionTokenBudget,
  getDailyDecisionTokensUsed,
  reverifyExistingDecisionsForTask,
  type LlmCaller,
} from "./decisions.js";
import {
  buildEnhancedTaskGlance,
  generateTaskSummary,
  SUMMARY_PROMPT_VERSION,
} from "./summary.js";

export const WORKER_PROMPT_VERSION = "intel-v2";

export type PrivacyDecision =
  | { allowed: true }
  | {
      allowed: false;
      reason:
        | "remote_task"
        | "private_task"
        | "local_only_no_llm_consent"
        | "external_llm_disabled"
        | "llm_disabled";
    };

function parseOptFlag(val: string | undefined): "allow" | "deny" | "unset" {
  const norm = String(val ?? "").trim().toLowerCase();
  if (!norm) return "unset";
  if (["1", "true", "yes"].includes(norm)) return "allow";
  if (["0", "false", "no"].includes(norm)) return "deny";
  return "unset";
}

export function checkExternalLlmPrivacy(
  client: SqliteDb,
  projectId: string,
  taskId: string,
  opts: { hasLlmCaller?: boolean } = {}
): PrivacyDecision {
  const task = client.sqlite
    .prepare(`SELECT is_private, is_remote FROM tasks WHERE id = ?`)
    .get(taskId) as { is_private: number; is_remote: number } | undefined;
  if (!task || task.is_remote) {
    return { allowed: false, reason: "remote_task" };
  }

  // More restrictive setting at either project meta or env level always wins
  const metaAllowExternal = parseOptFlag(getMeta(client, "allow_external_llm") ?? undefined);
  const envAllowLocal = parseOptFlag(process.env.AIWORK_ALLOW_LOCAL_LLM);
  const envLlmEnabled = parseOptFlag(process.env.AIWORK_LLM_ENABLED);

  if (envLlmEnabled === "deny") {
    return { allowed: false, reason: "llm_disabled" };
  }
  if (metaAllowExternal === "deny") {
    return { allowed: false, reason: "external_llm_disabled" };
  }

  // Private tasks require explicit, audited authorization (never overridden by local/project opt-in)
  if (task.is_private) {
    const allowedFlag = getMeta(client, "allow_private_external_llm") === "1";
    const auditRecord = getMeta(client, "private_external_llm_audit");
    if (!allowedFlag || !auditRecord) {
      return { allowed: false, reason: "private_task" };
    }
  }

  // Distinguish cloud sync level from external LLM processing consent
  const proj = client.sqlite
    .prepare(`SELECT sync_level FROM projects WHERE id = ?`)
    .get(projectId) as { sync_level: string } | undefined;
  const syncLevel = proj?.sync_level ?? "metadata_only";
  if (syncLevel === "local_only") {
    if (envAllowLocal === "deny") {
      return { allowed: false, reason: "local_only_no_llm_consent" };
    }
    if (envAllowLocal !== "allow" && metaAllowExternal !== "allow") {
      return { allowed: false, reason: "local_only_no_llm_consent" };
    }
  }

  const hasEnvKey = Boolean(process.env.GEMINI_API_KEY?.trim() || process.env.ANTHROPIC_API_KEY?.trim());
  if (!opts.hasLlmCaller && !hasEnvKey) {
    return { allowed: false, reason: "llm_disabled" };
  }

  return { allowed: true };
}

export type WorkerRunOptions = {
  caller?: LlmCaller;
  summaryFetch?: typeof fetch;
  backoffBaseMs?: number;
  minProviderIntervalMs?: number;
  leaseMs?: number;
  leaseOwner?: string;
  now?: number;
};

let lastProviderCallAt = 0;

function markJobSucceeded(
  client: SqliteDb,
  job: IntelligenceJobRow,
  meta: {
    model?: string | null;
    provider?: string | null;
    promptVersion?: string | null;
    tokensUsed?: number;
    cursorTs?: number | null;
    cursorId?: string | null;
  }
): void {
  const ts = nowMs();
  const upd = client.sqlite
    .prepare(
      `UPDATE intelligence_jobs
       SET status = 'succeeded', model = ?, provider = ?, prompt_version = ?,
           tokens_used = ?, last_error = NULL, lease_owner = NULL, lease_expires_at = NULL,
           completed_at = ?, updated_at = ?
       WHERE id = ? AND status = 'running' AND (lease_owner IS NULL OR lease_owner = ?)`
    )
    .run(
      meta.model ?? null,
      meta.provider ?? null,
      meta.promptVersion ?? null,
      meta.tokensUsed ?? 0,
      ts,
      ts,
      job.id,
      job.leaseOwner ?? ""
    );
  if (upd.changes !== 1) return;

  client.sqlite
    .prepare(
      `INSERT INTO task_intelligence_status
       (task_id, project_id, status, last_events_hash, last_processed_event_ts, last_processed_event_id, last_model, last_prompt_version, last_updated_at, last_error, pending_jobs_count, updated_at)
       VALUES (?, ?, 'succeeded', ?, ?, ?, ?, ?, ?, NULL, 0, ?)
       ON CONFLICT(task_id) DO UPDATE SET
         status = 'succeeded',
         last_events_hash = excluded.last_events_hash,
         last_processed_event_ts = COALESCE(excluded.last_processed_event_ts, task_intelligence_status.last_processed_event_ts),
         last_processed_event_id = COALESCE(excluded.last_processed_event_id, task_intelligence_status.last_processed_event_id),
         last_model = COALESCE(excluded.last_model, task_intelligence_status.last_model),
         last_prompt_version = COALESCE(excluded.last_prompt_version, task_intelligence_status.last_prompt_version),
         last_updated_at = excluded.last_updated_at,
         last_error = NULL,
         updated_at = excluded.updated_at`
    )
    .run(
      job.taskId,
      job.projectId,
      job.eventsHash,
      meta.cursorTs ?? null,
      meta.cursorId ?? null,
      meta.model ?? null,
      meta.promptVersion ?? null,
      ts,
      ts
    );

  refreshTaskIntelligencePendingCount(client, job.projectId, job.taskId);
}

function markJobSkipped(client: SqliteDb, job: IntelligenceJobRow, reason: string): void {
  const ts = nowMs();
  const upd = client.sqlite
    .prepare(
      `UPDATE intelligence_jobs
       SET status = 'skipped', last_error = ?, lease_owner = NULL, lease_expires_at = NULL,
           completed_at = ?, updated_at = ?
       WHERE id = ? AND status = 'running' AND (lease_owner IS NULL OR lease_owner = ?)`
    )
    .run(reason, ts, ts, job.id, job.leaseOwner ?? "");
  if (upd.changes !== 1) return;

  const statusVal = reason === "llm_disabled" ? "disabled" : "idle";
  client.sqlite
    .prepare(
      `INSERT INTO task_intelligence_status (task_id, project_id, status, last_error, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(task_id) DO UPDATE SET
         status = CASE WHEN task_intelligence_status.pending_jobs_count <= 1 THEN excluded.status ELSE task_intelligence_status.status END,
         last_error = excluded.last_error,
         updated_at = excluded.updated_at`
    )
    .run(job.taskId, job.projectId, statusVal, reason, ts);

  refreshTaskIntelligencePendingCount(client, job.projectId, job.taskId);
}

function markJobRetryOrFailed(
  client: SqliteDb,
  job: IntelligenceJobRow,
  errMsg: string,
  backoffBaseMs: number
): "pending" | "failed" {
  const ts = nowMs();
  if (job.attempts < job.maxAttempts) {
    const delay = Math.min(15 * 60_000, backoffBaseMs * Math.pow(2, Math.max(0, job.attempts - 1)));
    const nextRunAt = ts + delay;
    const upd = client.sqlite
      .prepare(
        `UPDATE intelligence_jobs
         SET status = 'pending', next_run_at = ?, last_error = ?,
             lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
         WHERE id = ? AND status = 'running' AND (lease_owner IS NULL OR lease_owner = ?)`
      )
      .run(nextRunAt, errMsg.slice(0, 500), ts, job.id, job.leaseOwner ?? "");
    if (upd.changes !== 1) return "pending";
    client.sqlite
      .prepare(
        `INSERT INTO task_intelligence_status (task_id, project_id, status, last_error, updated_at)
         VALUES (?, ?, 'pending', ?, ?)
         ON CONFLICT(task_id) DO UPDATE SET status = 'pending', last_error = excluded.last_error, updated_at = excluded.updated_at`
      )
      .run(job.taskId, job.projectId, errMsg.slice(0, 500), ts);
    refreshTaskIntelligencePendingCount(client, job.projectId, job.taskId);
    return "pending";
  }

  const upd = client.sqlite
    .prepare(
      `UPDATE intelligence_jobs
       SET status = 'failed', last_error = ?, lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
       WHERE id = ? AND status = 'running' AND (lease_owner IS NULL OR lease_owner = ?)`
    )
    .run(errMsg.slice(0, 500), ts, job.id, job.leaseOwner ?? "");
  if (upd.changes !== 1) return "failed";
  client.sqlite
    .prepare(
      `INSERT INTO task_intelligence_status (task_id, project_id, status, last_error, updated_at)
       VALUES (?, ?, 'failed', ?, ?)
       ON CONFLICT(task_id) DO UPDATE SET status = 'failed', last_error = excluded.last_error, updated_at = excluded.updated_at`
    )
    .run(job.taskId, job.projectId, errMsg.slice(0, 500), ts);
  refreshTaskIntelligencePendingCount(client, job.projectId, job.taskId);
  return "failed";
}

export async function processNextIntelligenceJob(
  client: SqliteDb,
  opts: WorkerRunOptions = {}
): Promise<{ ran: boolean; jobId?: string; jobType?: string; outcome?: string }> {
  const now = opts.now ?? nowMs();
  const leaseMs = opts.leaseMs ?? 60_000;
  const leaseOwner = opts.leaseOwner ?? `${process.pid}-${randomUUID().slice(0, 8)}`;
  const job = claimNextDueIntelligenceJob(client, now, { leaseOwner, leaseMs });
  if (!job) return { ran: false };

  const heartbeatIntervalMs = Math.max(40, Math.floor(leaseMs / 3));
  const heartbeat = setInterval(() => {
    try {
      renewIntelligenceJobLease(client, job.id, leaseOwner, leaseMs);
    } catch {
      /* db may be closing */
    }
  }, heartbeatIntervalMs);
  heartbeat.unref?.();

  try {
    const events = listEventsForTask(client, job.taskId, 1000);
    const lastEv = events.length > 0 ? events[events.length - 1] : null;
    const currentHash = computeTaskEventsHashFromDb(client, job.taskId);

    if (job.jobType === "outcome_update") {
      const { glance } = buildEnhancedTaskGlance(events);
      // Persist deterministic outcome_status if a summary row exists
      client.sqlite
        .prepare(`UPDATE task_summaries SET outcome_status = ? WHERE task_id = ?`)
        .run(glance.outcomeStatus, job.taskId);
      markJobSucceeded(client, job, {
        promptVersion: WORKER_PROMPT_VERSION,
        cursorTs: lastEv ? Number(lastEv.ts) : null,
        cursorId: lastEv?.id ?? null,
      });
      return { ran: true, jobId: job.id, jobType: job.jobType, outcome: "succeeded" };
    }

    // Privacy & LLM-disabled gate for all external LLM job types
    const privacy = checkExternalLlmPrivacy(client, job.projectId, job.taskId, {
      hasLlmCaller: Boolean(opts.caller || opts.summaryFetch),
    });
    if (!privacy.allowed) {
      markJobSkipped(client, job, privacy.reason);
      return { ran: true, jobId: job.id, jobType: job.jobType, outcome: `skipped:${privacy.reason}` };
    }

    // Daily token budget check
    if (getDailyDecisionTokensUsed(client) >= getDailyDecisionTokenBudget()) {
      const tomorrowUtc = new Date();
      tomorrowUtc.setUTCHours(24, 0, 0, 0);
      client.sqlite
        .prepare(
          `UPDATE intelligence_jobs SET status = 'pending', next_run_at = ?, last_error = 'daily_token_budget_exceeded', updated_at = ? WHERE id = ?`
        )
        .run(tomorrowUtc.getTime(), nowMs(), job.id);
      refreshTaskIntelligencePendingCount(client, job.projectId, job.taskId);
      return { ran: true, jobId: job.id, jobType: job.jobType, outcome: "deferred:budget" };
    }

    // Provider rate-limit spacing
    const minInterval = opts.minProviderIntervalMs ?? 500;
    const elapsed = Date.now() - lastProviderCallAt;
    if (lastProviderCallAt > 0 && elapsed < minInterval) {
      await new Promise((r) => setTimeout(r, minInterval - elapsed));
    }
    lastProviderCallAt = Date.now();

    if (job.jobType === "summary_generate") {
      const res = await generateTaskSummary(client, job.taskId, {
        fetchImpl: opts.summaryFetch,
      });
      if (res) {
        client.sqlite
          .prepare(`UPDATE task_summaries SET prompt_version = ?, next_steps_json = ? WHERE task_id = ?`)
          .run(res.promptVersion ?? SUMMARY_PROMPT_VERSION, JSON.stringify(res.suggestedNextSteps ?? []), job.taskId);
      }
      markJobSucceeded(client, job, {
        model: res?.model ?? null,
        promptVersion: res?.promptVersion ?? SUMMARY_PROMPT_VERSION,
        cursorTs: lastEv ? Number(lastEv.ts) : null,
        cursorId: lastEv?.id ?? null,
      });
      return { ran: true, jobId: job.id, jobType: job.jobType, outcome: "succeeded" };
    }

    if (job.jobType === "decision_extract" || job.jobType === "decision_reverify") {
      // Composite (ts, id) cursor check for incremental processing awareness
      const statusRow = client.sqlite
        .prepare(`SELECT last_processed_event_ts, last_processed_event_id, last_events_hash FROM task_intelligence_status WHERE task_id = ?`)
        .get(job.taskId) as
        | { last_processed_event_ts: number | null; last_processed_event_id: string | null; last_events_hash: string | null }
        | undefined;
      if (statusRow?.last_events_hash === currentHash && job.jobType === "decision_extract") {
        // Check if decisions already extracted for this hash
        const hasSameHash = Boolean(
          client.sqlite
            .prepare(`SELECT 1 FROM decisions WHERE task_id = ? AND task_events_hash = ? LIMIT 1`)
            .get(job.taskId, currentHash)
        );
        if (hasSameHash) {
          markJobSucceeded(client, job, {
            promptVersion: WORKER_PROMPT_VERSION,
            cursorTs: lastEv ? Number(lastEv.ts) : null,
            cursorId: lastEv?.id ?? null,
          });
          return { ran: true, jobId: job.id, jobType: job.jobType, outcome: "succeeded:unchanged" };
        }
      }

      // Verify composite cursor sees same-timestamp events cleanly
      if (statusRow?.last_processed_event_ts != null && statusRow.last_processed_event_id) {
        listEventsAfterCursorForTask(
          client,
          job.taskId,
          statusRow.last_processed_event_ts,
          statusRow.last_processed_event_id
        );
      }

      const caller = opts.caller ?? createDefaultLlmCaller() ?? undefined;
      let reverifyTokens = 0;
      if (job.jobType === "decision_reverify" && caller) {
        const rev = await reverifyExistingDecisionsForTask(
          client,
          job.taskId,
          events as unknown as import("@aiwork/core").TimelineEventInput[],
          caller
        );
        reverifyTokens = rev.tokensUsed;
      }
      const res = await extractDecisionsForTask(client, job.taskId, {
        caller,
        force: job.jobType === "decision_reverify",
      });
      markJobSucceeded(client, job, {
        tokensUsed: res.tokensUsed + reverifyTokens,
        promptVersion: WORKER_PROMPT_VERSION,
        cursorTs: lastEv ? Number(lastEv.ts) : null,
        cursorId: lastEv?.id ?? null,
      });
      return { ran: true, jobId: job.id, jobType: job.jobType, outcome: "succeeded" };
    }

    markJobSkipped(client, job, `unknown_job_type:${job.jobType}`);
    return { ran: true, jobId: job.id, jobType: job.jobType, outcome: "skipped" };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const state = markJobRetryOrFailed(client, job, msg, opts.backoffBaseMs ?? 10_000);
    return { ran: true, jobId: job.id, jobType: job.jobType, outcome: state };
  } finally {
    clearInterval(heartbeat);
  }
}

export async function runIntelligenceStartupMaintenance(
  client: SqliteDb,
  projectId: string,
  opts: { staleMs?: number; idleFallbackMs?: number } = {}
): Promise<{ recovered: number; reconciled: number }> {
  const recovered = recoverStaleIntelligenceJobs(client, opts.staleMs);
  const reconciled = reconcileUnprocessedTasks(client, projectId, { idleFallbackMs: opts.idleFallbackMs });
  return { recovered, reconciled };
}
