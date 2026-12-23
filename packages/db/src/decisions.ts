import { newId, nowMs } from "@aiwork/core";
import type { SqliteDb } from "./sqlite.js";

export type DecisionKind = "decision" | "rejected_approach";
export type DecisionStatus = "proposed" | "confirmed" | "edited" | "rejected";
export type DecisionVerdict = "supported" | "partial" | "unsupported" | "pending";
export type DecisionCategory =
  | "architecture"
  | "implementation"
  | "debugging"
  | "trade_off"
  | "rejected_approach"
  | null;
export type RationaleType = "explicit" | "inferred" | null;
export type DecisionReviewStatus = "unreviewed" | "accepted" | "rejected";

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
  category: DecisionCategory;
  rationale: string | null;
  rationaleType: RationaleType;
  reviewStatus: DecisionReviewStatus;
  promptVersion: string | null;
  supersededBy: string | null;
  supersededAt: number | null;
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
  const catRaw = r.category ? String(r.category) : null;
  const category: DecisionCategory =
    catRaw === "architecture" ||
    catRaw === "implementation" ||
    catRaw === "debugging" ||
    catRaw === "trade_off" ||
    catRaw === "rejected_approach"
      ? catRaw
      : null;
  const rtRaw = r.rationale_type ? String(r.rationale_type) : null;
  const rationaleType: RationaleType = rtRaw === "explicit" || rtRaw === "inferred" ? rtRaw : null;
  const rsRaw = String(r.review_status ?? "unreviewed");
  const reviewStatus: DecisionReviewStatus =
    rsRaw === "accepted" || rsRaw === "rejected" ? rsRaw : "unreviewed";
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
    category,
    rationale: r.rationale ? String(r.rationale) : null,
    rationaleType,
    reviewStatus,
    promptVersion: r.prompt_version ? String(r.prompt_version) : null,
    supersededBy: r.superseded_by ? String(r.superseded_by) : null,
    supersededAt: r.superseded_at != null ? Number(r.superseded_at) : null,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}

export function rankDecisions(rows: DecisionRow[]): DecisionRow[] {
  const rank = (s: DecisionStatus) =>
    s === "confirmed" ? 0 : s === "edited" ? 1 : s === "proposed" ? 2 : 3;
  return [...rows].sort((a, b) => {
    const aSup = a.supersededBy ? 1 : 0;
    const bSup = b.supersededBy ? 1 : 0;
    if (aSup !== bSup) return aSup - bSup;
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
  opts: { includeRejected?: boolean; includeSuperseded?: boolean; viewerUserId?: string | null } = {}
): DecisionRow[] {
  const rows = client.sqlite
    .prepare(`SELECT * FROM decisions WHERE task_id = ?`)
    .all(taskId) as Array<Record<string, unknown>>;
  const teamVisible = isDecisionsVisibleToTeam();
  const includeSuperseded = opts.includeSuperseded ?? true;
  const mapped = rows
    .map(mapDecisionRow)
    .filter((d) => {
      if (!teamVisible && d.isRemote) {
        if (!opts.viewerUserId || d.authorUserId !== opts.viewerUserId) return false;
      }
      if (!opts.includeRejected && d.status === "rejected") return false;
      if (!includeSuperseded && d.supersededBy) return false;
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
    category?: DecisionCategory;
    rationale?: string | null;
    rationaleType?: RationaleType;
    reviewStatus?: DecisionReviewStatus;
    promptVersion?: string | null;
    supersededBy?: string | null;
    supersededAt?: number | null;
  }
): DecisionRow {
  const id = input.id ?? newId();
  const ts = nowMs();
  client.sqlite
    .prepare(
      `INSERT INTO decisions (
         id, project_id, task_id, kind, text, status, confidence, verified, verdict,
         source_event_ids_json, evidence_json, author_user_id, is_remote, task_events_hash,
         category, rationale, rationale_type, review_status, prompt_version, superseded_by, superseded_at,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         text = excluded.text,
         status = excluded.status,
         confidence = excluded.confidence,
         verified = excluded.verified,
         verdict = excluded.verdict,
         source_event_ids_json = excluded.source_event_ids_json,
         evidence_json = excluded.evidence_json,
         category = COALESCE(excluded.category, decisions.category),
         rationale = COALESCE(excluded.rationale, decisions.rationale),
         rationale_type = COALESCE(excluded.rationale_type, decisions.rationale_type),
         review_status = excluded.review_status,
         prompt_version = COALESCE(excluded.prompt_version, decisions.prompt_version),
         superseded_by = COALESCE(excluded.superseded_by, decisions.superseded_by),
         superseded_at = COALESCE(excluded.superseded_at, decisions.superseded_at),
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
      input.category ?? null,
      input.rationale ?? null,
      input.rationaleType ?? null,
      input.reviewStatus ?? "unreviewed",
      input.promptVersion ?? null,
      input.supersededBy ?? null,
      input.supersededAt ?? null,
      ts,
      ts
    );
  return getDecisionById(client, id)!;
}

export function supersedeDecision(
  client: SqliteDb,
  oldDecisionId: string,
  newDecisionId: string,
  ts = nowMs()
): DecisionRow | null {
  if (oldDecisionId === newDecisionId) return null;
  const existing = getDecisionById(client, oldDecisionId);
  if (!existing) return null;
  client.sqlite
    .prepare(
      `UPDATE decisions
       SET superseded_by = ?, superseded_at = ?, updated_at = ?
       WHERE id = ? AND superseded_by IS NULL`
    )
    .run(newDecisionId, ts, ts, oldDecisionId);
  return getDecisionById(client, oldDecisionId);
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
  const nextReviewStatus: DecisionReviewStatus =
    action === "reject" ? "rejected" : "accepted";
  const nextText =
    action === "edit" && editedText && editedText.trim() ? editedText.trim() : existing.text;
  const ts = nowMs();
  client.sqlite
    .prepare(`UPDATE decisions SET status = ?, review_status = ?, text = ?, updated_at = ? WHERE id = ?`)
    .run(nextStatus, nextReviewStatus, nextText, ts, decisionId);
  return getDecisionById(client, decisionId);
}
