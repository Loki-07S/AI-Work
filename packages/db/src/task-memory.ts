import { buildTaskGlance, type TimelineEventInput } from "@aiwork/core";
import { listDecisionsForTask, type DecisionRow } from "./decisions.js";
import { getMeta, listCheckpoints, listEventsForTask, resolveTaskId } from "./queries.js";
import type { SqliteDb } from "./sqlite.js";

export function isTaskPrivateForMcp(client: SqliteDb, taskId: string): boolean {
  const row = client.sqlite
    .prepare(`SELECT is_private FROM tasks WHERE id = ?`)
    .get(taskId) as { is_private: number } | undefined;
  if (!row || !row.is_private) return false;
  return getMeta(client, "allow_private_mcp") !== "1";
}

export type McpTaskMemoryResult =
  | {
      found: false;
      taskId: string;
      error: string;
    }
  | {
      found: true;
      privateBlocked: true;
      taskId: string;
      error: string;
    }
  | {
      found: true;
      privateBlocked: false;
      taskId: string;
      title: string;
      status: string;
      outcomeStatus: string;
      objective: string;
      latestPrompt: string | null;
      verifiedDecisions: DecisionRow[];
      unverifiedOrPendingDecisions: DecisionRow[];
      rejectedApproaches: DecisionRow[];
      supersededDecisions: DecisionRow[];
      unresolvedBlockers: unknown[];
      sourceEventRefs: Array<{
        id: string;
        type: string;
        ts: number;
        agent: string;
        summary: string | null;
      }>;
      handoffContext: {
        topFiles: unknown[];
        activeDurationMs: number;
        recentCheckpoints: Array<{
          id: string;
          kind: string | null;
          label: string | null;
          gitCommit: string;
          createdAt: number;
        }>;
        nextSteps: unknown[];
      };
    };

export function buildMcpTaskMemory(
  client: SqliteDb,
  projectId: string,
  rawTaskId: string
): McpTaskMemoryResult {
  const taskId = resolveTaskId(client, projectId, rawTaskId) ?? rawTaskId;
  const task = client.sqlite
    .prepare(`SELECT id, title, status, is_private FROM tasks WHERE id = ? AND project_id = ?`)
    .get(taskId, projectId) as
    | { id: string; title: string; status: string; is_private: number }
    | undefined;

  if (!task) {
    return { found: false, taskId, error: `Task not found: ${rawTaskId}` };
  }

  if (task.is_private && getMeta(client, "allow_private_mcp") !== "1") {
    return {
      found: true,
      privateBlocked: true,
      taskId: task.id,
      error: "Private task memory is blocked in MCP without explicit authorization (allow_private_mcp).",
    };
  }

  const events = listEventsForTask(client, task.id, 500, { order: "desc" });
  const glance = buildTaskGlance(events as unknown as TimelineEventInput[]);
  const latestPromptEv = [...events].reverse().find((e) => e.type === "USER_PROMPT");
  let latestPrompt: string | null = null;
  if (latestPromptEv?.payloadJson) {
    try {
      const p = JSON.parse(latestPromptEv.payloadJson) as { text?: unknown };
      if (typeof p.text === "string" && p.text.trim()) {
        const t = p.text.trim();
        latestPrompt = t.length > 2000 ? `${t.slice(0, 2000)}…` : t;
      }
    } catch {
      /* ignore */
    }
  }

  const summaryRow = client.sqlite
    .prepare(`SELECT summary_text, outcome_status, next_steps_json FROM task_summaries WHERE task_id = ?`)
    .get(task.id) as
    | { summary_text?: string; outcome_status?: string | null; next_steps_json?: string | null }
    | undefined;

  let digestObj: { objective?: string; summary?: string } = {};
  if (summaryRow?.summary_text) {
    try {
      const parsed = JSON.parse(summaryRow.summary_text) as { objective?: string; summary?: string };
      if (parsed && typeof parsed === "object") digestObj = parsed;
    } catch {
      digestObj = { summary: summaryRow.summary_text };
    }
  }
  let nextSteps: unknown[] = [];
  if (summaryRow?.next_steps_json) {
    try {
      const parsed = JSON.parse(summaryRow.next_steps_json);
      if (Array.isArray(parsed)) nextSteps = parsed;
    } catch {
      /* ignore */
    }
  }

  const allDecisions = listDecisionsForTask(client, task.id, {
    includeRejected: true,
    includeSuperseded: true,
  });

  const verifiedDecisions = allDecisions.filter(
    (d) =>
      d.kind === "decision" &&
      !d.supersededBy &&
      d.status !== "rejected" &&
      d.verdict === "supported"
  );
  const unverifiedOrPendingDecisions = allDecisions.filter(
    (d) =>
      d.kind === "decision" &&
      !d.supersededBy &&
      d.status !== "rejected" &&
      (d.verdict === "partial" || d.verdict === "pending")
  );
  const rejectedApproaches = allDecisions.filter(
    (d) => d.kind === "rejected_approach" && !d.supersededBy && d.status !== "rejected"
  );
  const supersededDecisions = allDecisions.filter((d) => Boolean(d.supersededBy));

  const citedIds = new Set<string>();
  for (const d of allDecisions) {
    for (const id of d.sourceEventIds) citedIds.add(id);
  }
  const sourceEventRefs = events
    .filter((e) => citedIds.has(e.id))
    .map((e) => ({
      id: e.id,
      type: e.type,
      ts: e.ts,
      agent: e.agent,
      summary: e.summary ?? null,
    }));

  const checkpoints = listCheckpoints(client, task.id, { includeTurn: false })
    .slice(0, 5)
    .map((c) => ({
      id: c.id,
      kind: c.kind ?? null,
      label: c.label ?? null,
      gitCommit: c.gitCommit,
      createdAt: c.createdAt,
    }));

  const unresolvedBlockers = glance.recordedFacts?.problems ?? [];

  return {
    found: true,
    privateBlocked: false,
    taskId: task.id,
    title: task.title,
    status: task.status,
    outcomeStatus: summaryRow?.outcome_status ?? glance.outcomeStatus ?? "unknown",
    objective: digestObj.objective ?? digestObj.summary ?? glance.objective?.text ?? task.title,
    latestPrompt,
    verifiedDecisions,
    unverifiedOrPendingDecisions,
    rejectedApproaches,
    supersededDecisions,
    unresolvedBlockers,
    sourceEventRefs,
    handoffContext: {
      topFiles: glance.topFiles ?? [],
      activeDurationMs: glance.durationMs ?? 0,
      recentCheckpoints: checkpoints,
      nextSteps,
    },
  };
}
