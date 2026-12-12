import { newId, nowMs } from "@aiwork/core";
import type { SqliteDb } from "./sqlite.js";

export type DecisionKind = "decision" | "rejected_approach";
export type DecisionStatus = "proposed" | "confirmed" | "edited" | "rejected";
export type DecisionVerdict = "supported" | "partial" | "unsupported" | "pending";

export type DecisionRow = {
  id: string;
  projectId: string;
  taskId: string;
  kind: DecisionKind;
  text: string;
  status: DecisionStatus;
  confidence: number;
  verified: boolean;
  verdict: DecisionVerdict;
  sourceEventIds: string[];
  evidence: string | null;
  authorUserId: string | null;
  isRemote: boolean;
  taskEventsHash: string | null;
  createdAt: number;
  updatedAt: number;
};

export function isDecisionsVisibleToTeam(): boolean {
  const raw = String(process.env.DECISIONS_VISIBLE_TO_TEAM ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

function parseIds(json: string | null | undefined): string[] {
  if (!json) return [];
  try {
    const arr = JSON.parse(json);
    return Array.isArray(arr) ? arr.map(String) : [];
  } catch {
    return [];
  }
}

function mapDecisionRow(r: Record<string, unknown>): DecisionRow {
  return {
    id: String(r.id),
    projectId: String(r.project_id),
    taskId: String(r.task_id),
    kind: (r.kind === "rejected_approach" ? "rejected_approach" : "decision") as DecisionKind,
    text: String(r.text),
    status: (["proposed", "confirmed", "edited", "rejected"].includes(String(r.status))
      ? String(r.status)
      : "proposed") as DecisionStatus,
    confidence: Number(r.confidence ?? 0.5),
    verified: Boolean(Number(r.verified ?? 0)),
    verdict: (["supported", "partial", "unsupported", "pending"].includes(String(r.verdict))
      ? String(r.verdict)
      : "pending") as DecisionVerdict,
    sourceEventIds: parseIds(r.source_event_ids_json as string | undefined),
    evidence: r.evidence_json ? String(r.evidence_json) : null,
    authorUserId: r.author_user_id ? String(r.author_user_id) : null,
    isRemote: Boolean(Number(r.is_remote ?? 0)),
    taskEventsHash: r.task_events_hash ? String(r.task_events_hash) : null,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}

export function rankDecisions(rows: DecisionRow[]): DecisionRow[] {
  const rank = (s: DecisionStatus) =>
    s === "confirmed" ? 0 : s === "edited" ? 1 : s === "proposed" ? 2 : 3;
  return [...rows].sort((a, b) => {
    const ra = rank(a.status);
    const rb = rank(b.status);
    if (ra !== rb) return ra - rb;
    if (b.confidence !== a.confidence) return b.confidence - a.confidence;
    return b.updatedAt - a.updatedAt;
  });
}

export function listDecisionsForTask(
  client: SqliteDb,
  taskId: string,
  opts: { includeRejected?: boolean; viewerUserId?: string | null } = {}
): DecisionRow[] {
  const rows = client.sqlite
    .prepare(`SELECT * FROM decisions WHERE task_id = ?`)
    .all(taskId) as Array<Record<string, unknown>>;
  const teamVisible = isDecisionsVisibleToTeam();
  const mapped = rows
    .map(mapDecisionRow)
    .filter((d) => {
      if (!teamVisible && d.isRemote) {
        if (!opts.viewerUserId || d.authorUserId !== opts.viewerUserId) return false;
      }
      if (!opts.includeRejected && d.status === "rejected") return false;
      return true;
    });
  return rankDecisions(mapped);
}

export function getDecisionById(client: SqliteDb, decisionId: string): DecisionRow | null {
  const row = client.sqlite
    .prepare(`SELECT * FROM decisions WHERE id = ?`)
    .get(decisionId) as Record<string, unknown> | undefined;
  return row ? mapDecisionRow(row) : null;
}

export function resolveDecisionId(client: SqliteDb, idOrPrefix: string): string | null {
  const exact = client.sqlite
    .prepare(`SELECT id FROM decisions WHERE id = ? LIMIT 1`)
    .get(idOrPrefix) as { id: string } | undefined;
  if (exact) return exact.id;
  const matches = client.sqlite
    .prepare(`SELECT id FROM decisions WHERE id LIKE ? LIMIT 2`)
    .all(`${idOrPrefix}%`) as Array<{ id: string }>;
  return matches.length === 1 ? matches[0].id : null;
}

export function createDecisionRow(
  client: SqliteDb,
  input: {
    id?: string;
    projectId: string;
    taskId: string;
    kind?: DecisionKind;
    text: string;
    status?: DecisionStatus;
    confidence?: number;
    verified?: boolean;
    verdict?: DecisionVerdict;
    sourceEventIds?: string[];
    evidence?: string | null;
    authorUserId?: string | null;
    isRemote?: boolean;
    taskEventsHash?: string | null;
  }
): DecisionRow {
  const id = input.id ?? newId();
  const ts = nowMs();
  client.sqlite
    .prepare(
      `INSERT INTO decisions (
         id, project_id, task_id, kind, text, status, confidence, verified, verdict,
         source_event_ids_json, evidence_json, author_user_id, is_remote, task_events_hash,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         text = excluded.text,
         status = excluded.status,
         confidence = excluded.confidence,
         verified = excluded.verified,
         verdict = excluded.verdict,
         source_event_ids_json = excluded.source_event_ids_json,
         evidence_json = excluded.evidence_json,
         updated_at = excluded.updated_at`
    )
    .run(
      id,
      input.projectId,
      input.taskId,
      input.kind ?? "decision",
      input.text,
      input.status ?? "proposed",
      input.confidence ?? 0.5,
      input.verified ? 1 : 0,
      input.verdict ?? "pending",
      JSON.stringify(input.sourceEventIds ?? []),
      input.evidence ?? null,
      input.authorUserId ?? null,
      input.isRemote ? 1 : 0,
      input.taskEventsHash ?? null,
      ts,
      ts
    );
  return getDecisionById(client, id)!;
}

export function updateDecisionReview(
  client: SqliteDb,
  decisionId: string,
  action: "confirm" | "reject" | "edit",
  editedText?: string
): DecisionRow | null {
  const existing = getDecisionById(client, decisionId);
  if (!existing) return null;
  const nextStatus: DecisionStatus =
    action === "confirm" ? "confirmed" : action === "reject" ? "rejected" : "edited";
  const nextText =
    action === "edit" && editedText && editedText.trim() ? editedText.trim() : existing.text;
  const ts = nowMs();
  client.sqlite
    .prepare(`UPDATE decisions SET status = ?, text = ?, updated_at = ? WHERE id = ?`)
    .run(nextStatus, nextText, ts, decisionId);
  return getDecisionById(client, decisionId);
}
