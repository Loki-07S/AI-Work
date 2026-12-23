"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { can, type Role } from "@aiwork/authz";
import {
  buildTaskGlance,
  buildTurnGroups,
  type DisplayTimelineRow,
  type KeyMoment,
  type TaskGlance,
} from "@aiwork/core";
import {
  agentChipClass,
  agentLabel,
  formatExactDateTime,
  formatTimeRange,
  initialsFor,
} from "@/lib/format";

type RunRow = {
  id: string;
  agent: string;
  git_branch: string | null;
  started_at: number;
  ended_at: number | null;
  author_label: string;
  device_name: string | null;
};

type EventRow = {
  id: string;
  task_id: string;
  agent_run_id: string;
  type: string;
  ts: number;
  agent: string;
  summary: string | null;
  payload_json: string;
};

type CheckpointRow = {
  id: string;
  git_commit: string;
  git_branch: string | null;
  dirty: number;
  label: string | null;
  kind?: string | null;
  stats_json?: string | null;
  user_id?: string | null;
  created_at: number;
};

type FilterChip = "all" | "edits" | "commands" | "errors" | "reads";

export default function TaskDetailPage() {
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const taskId = params?.id ?? "";

  const [myRole, setMyRole] = useState<Role>("member");
  const [myUserId, setMyUserId] = useState("");
  const [task, setTask] = useState<Record<string, unknown> | null>(null);
  const [runs, setRuns] = useState<RunRow[]>([]);
  const [events, setEvents] = useState<EventRow[]>([]);
  const [serverGlance, setServerGlance] = useState<TaskGlance | null>(null);
  const [checkpoints, setCheckpoints] = useState<CheckpointRow[]>([]);
  const [contributors, setContributors] = useState<Array<{ user_id: string; label: string; is_former_member: boolean }>>([]);
  const [peerTasks, setPeerTasks] = useState<Array<{ id: string; title: string }>>([]);
  const [hasMoreEvents, setHasMoreEvents] = useState(false);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [renameDraft, setRenameDraft] = useState("");
  const [renaming, setRenaming] = useState(false);
  const [mergeTargetId, setMergeTargetId] = useState("");
  const [copiedContinue, setCopiedContinue] = useState(false);

  // Phase 2 UI state
  const [showAll, setShowAll] = useState(false);
  const [filterChip, setFilterChip] = useState<FilterChip>("all");
  const [expandedTurns, setExpandedTurns] = useState<Record<number, boolean>>({});
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [aiSummary, setAiSummary] = useState<{ text: string; citedEventIds: string[] } | null>(null);
  const [intelligenceStatus, setIntelligenceStatus] = useState<{
    status: string;
    last_updated_at?: number | null;
    last_error?: string | null;
    last_model?: string | null;
    last_prompt_version?: string | null;
    pending_jobs_count?: number;
  } | null>(null);
  const [intelligenceJobs, setIntelligenceJobs] = useState<
    Array<{
      id: string;
      job_type: string;
      status: string;
      attempts: number;
      max_attempts: number;
      model?: string | null;
      provider?: string | null;
      prompt_version?: string | null;
      last_error?: string | null;
      updated_at: number;
    }>
  >([]);
  const [retryingIntel, setRetryingIntel] = useState(false);
  const [retryMsg, setRetryMsg] = useState<string | null>(null);
  const [expandedEvidence, setExpandedEvidence] = useState<Record<string, boolean>>({});
  const [tableDecisions, setTableDecisions] = useState<
    Array<{
      id: string;
      kind: string;
      text: string;
      status: string;
      confidence: number;
      verified: boolean;
      verdict: string;
      sourceEventIds: string[];
      evidence: string | null;
      category?: string | null;
      rationale?: string | null;
      rationaleType?: string | null;
      reviewStatus?: string;
      promptVersion?: string | null;
      supersededBy?: string | null;
      supersededAt?: number | null;
    }>
  >([]);
  const [showLowConfidence, setShowLowConfidence] = useState(false);
  const [editingDecisionId, setEditingDecisionId] = useState<string | null>(null);
  const [decisionDraft, setDecisionDraft] = useState("");
  const [reviewingDecisionId, setReviewingDecisionId] = useState<string | null>(null);
  const [decisionError, setDecisionError] = useState<string | null>(null);
  const [detachingRunId, setDetachingRunId] = useState<string | null>(null);
  const [showFullObjective, setShowFullObjective] = useState(false);

  const loadTask = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [meRes, taskRes, profRes] = await Promise.all([
        fetch("/api/auth/me", { credentials: "include" }),
        fetch(`/api/tasks/${encodeURIComponent(taskId)}?byTurn=1&turnLimit=10`, { credentials: "include" }),
        fetch("/api/profile", { credentials: "include" }).catch(() => null),
      ]);
      if (meRes.status === 401 || taskRes.status === 401) {
        window.location.href = "/login";
        return;
      }
      const meData = await meRes.json();
      setMyRole((meData.activeOrg?.role ?? "member") as Role);
      setMyUserId(meData.user?.id ?? "");

      if (profRes && profRes.ok) {
        const pData = await profRes.json().catch(() => null);
        if (pData?.user?.show_all_events != null) {
          setShowAll(Boolean(pData.user.show_all_events));
        }
      }

      const data = await taskRes.json();
      if (!taskRes.ok) {
        setError(data.error ?? "Task not found");
        return;
      }
      setTask(data.task);
      setRenameDraft(String(data.task.title ?? ""));
      setRuns(data.agentRuns ?? []);
      setEvents(data.events ?? []);
      setServerGlance(data.glance ?? null);
      setCheckpoints(data.checkpoints ?? []);
      setContributors(data.contributors ?? []);
      setTableDecisions(data.decisions ?? []);
      setIntelligenceStatus(data.intelligenceStatus ?? null);
      setIntelligenceJobs(data.intelligenceJobs ?? []);
      if (data.persistedSummary?.summary_text && !aiSummary) {
        let cited: string[] = [];
        try {
          cited = JSON.parse(data.persistedSummary.cited_event_ids_json ?? "[]");
        } catch {
          /* ignore */
        }
        setAiSummary({ text: String(data.persistedSummary.summary_text), citedEventIds: cited });
      }
      setHasMoreEvents(Boolean(data.hasMore));
      setNextCursor(data.nextCursor ?? null);

      // Load optional cached AI summary asynchronously (never blocks)
      if (String(data.task.project_sync_level ?? "metadata_only") === "full") {
        fetch(`/api/tasks/${encodeURIComponent(taskId)}/summary`, { credentials: "include" })
          .then((r) => (r.ok ? r.json() : null))
          .then((s) => {
            if (s?.summary?.text) setAiSummary(s.summary);
          })
          .catch(() => {});
      }

      // Load same-project tasks for merge picker
      const pRes = await fetch(
        `/api/projects/${encodeURIComponent(String(data.task.project_id))}/tasks?limit=50`,
        { credentials: "include" }
      );
      if (pRes.ok) {
        const pData = await pRes.json();
        setPeerTasks(
          (pData.items ?? []).filter((t: { id: string }) => t.id !== taskId)
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [taskId]);

  useEffect(() => {
    if (taskId) void loadTask();
  }, [taskId, loadTask]);

  const loadMore = useCallback(async () => {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    setLoadMoreError(null);
    try {
      const res = await fetch(
        `/api/tasks/${encodeURIComponent(taskId)}?eventsOnly=1&byTurn=1&turnLimit=5&cursor=${encodeURIComponent(nextCursor)}`,
        { credentials: "include" }
      );
      if (!res.ok) {
        setLoadMoreError("Failed to load more turns");
        return;
      }
      const d = await res.json();
      setEvents((prev) => {
        const seen = new Set(prev.map((e) => e.id));
        const fresh = (d.events ?? []).filter((e: EventRow) => !seen.has(e.id));
        return [...prev, ...fresh];
      });
      setHasMoreEvents(Boolean(d.hasMore));
      setNextCursor(d.nextCursor ?? null);
    } catch {
      setLoadMoreError("Failed to load more turns");
    } finally {
      setLoadingMore(false);
    }
  }, [taskId, nextCursor, loadingMore]);

  useEffect(() => {
    if (loading || !hasMoreEvents || loadingMore || loadMoreError) return;
    const el = sentinelRef.current;
    if (!el) return;
    const obs = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) {
          void loadMore();
        }
      },
      { rootMargin: "200px" }
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, [loading, hasMoreEvents, loadingMore, loadMoreError, loadMore]);

  const syncLevel = String(task?.project_sync_level ?? "metadata_only");
  const isFull = syncLevel === "full";
  const authorId = (task?.created_by_user_id as string | null) ?? null;
  const isTaskDoer =
    Boolean(myUserId) &&
    (authorId === myUserId ||
      runs.some((r) => (r as { user_id?: string | null }).user_id === myUserId));

  const canModify =
    can(myRole, "task:rename_any") ||
    (Boolean(myUserId) &&
      can(myRole, "task:rename_own", {
        actorUserId: myUserId,
        resourceOwnerUserId: isTaskDoer ? myUserId : (authorId ?? "__unowned__"),
      }));

  const glance = useMemo(
    () => serverGlance ?? buildTaskGlance(events, { runs, checkpoints, syncLevel }),
    [serverGlance, events, runs, checkpoints, syncLevel]
  );

  const turnGroups = useMemo(
    () => buildTurnGroups(events, { syncLevel, showAll }),
    [events, syncLevel, showAll]
  );

  const filteredTurns = useMemo(() => {
    if (filterChip === "all") return turnGroups;
    return turnGroups
      .map((t) => {
        const rows = t.rows.filter((r) => {
          if (filterChip === "edits") return r.type === "FILE_EDIT";
          if (filterChip === "commands") {
            return r.type === "COMMAND" || r.type === "SHELL_CMD" || r.type === "TEST";
          }
          if (filterChip === "errors") {
            return (
              r.type === "ERROR" ||
              r.testBadge === "failed" ||
              (r.type === "TOOL_CALL" && r.signal === "high")
            );
          }
          if (filterChip === "reads") {
            return r.type === "FILE_READ" || r.collapsedKind === "reads";
          }
          return true;
        });
        return { ...t, rows };
      })
      .filter((t) => t.rows.length > 0);
  }, [turnGroups, filterChip]);

  const decisions = useMemo(() => {
    if (tableDecisions.length > 0) return tableDecisions;
    return events
      .filter((e) => e.type === "DECISION")
      .map((e) => {
        try {
          const p = JSON.parse(e.payload_json) as {
            text?: string;
            confidence?: number | null;
            source_event_ids?: string[];
            kind?: string;
            status?: string;
          };
          return {
            id: e.id,
            kind: p.kind ?? "decision",
            text: p.text ?? e.summary ?? "",
            status: p.status ?? "proposed",
            confidence: p.confidence ?? 0.6,
            verified: false,
            verdict: "pending",
            sourceEventIds: Array.isArray(p.source_event_ids) ? p.source_event_ids : [],
            evidence: null,
            category: null as string | null,
            rationale: null as string | null,
            rationaleType: null as string | null,
            reviewStatus: "unreviewed",
            promptVersion: null as string | null,
            supersededBy: null as string | null,
            supersededAt: null as number | null,
            isLegacyEvent: true,
          };
        } catch {
          return {
            id: e.id,
            kind: "decision",
            text: e.summary ?? "",
            status: "proposed",
            confidence: 0.5,
            verified: false,
            verdict: "pending",
            sourceEventIds: [],
            evidence: null,
            category: null as string | null,
            rationale: null as string | null,
            rationaleType: null as string | null,
            reviewStatus: "unreviewed",
            promptVersion: null as string | null,
            supersededBy: null as string | null,
            supersededAt: null as number | null,
            isLegacyEvent: true,
          };
        }
      });
  }, [tableDecisions, events]);

  const primaryDecisions = useMemo(
    () =>
      decisions.filter(
        (d) =>
          d.status === "confirmed" ||
          d.status === "edited" ||
          (d.confidence >= 0.6 && d.verdict !== "partial")
      ),
    [decisions]
  );
  const lowConfidenceDecisions = useMemo(
    () =>
      decisions.filter(
        (d) => d.status === "proposed" && (d.confidence < 0.6 || d.verdict === "partial")
      ),
    [decisions]
  );

  async function handleDecisionReview(
    decisionId: string,
    action: "confirm" | "reject" | "edit",
    text?: string
  ) {
    if (reviewingDecisionId) return;
    setDecisionError(null);
    setReviewingDecisionId(decisionId);
    try {
      const res = await fetch(`/api/decisions/${encodeURIComponent(decisionId)}`, {
        method: "PATCH",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action, text }),
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        setDecisionError(errData.error ?? `Failed to update decision (${res.status})`);
        return;
      }
      setTableDecisions((prev) =>
        action === "reject"
          ? prev.filter((d) => d.id !== decisionId)
          : prev.map((d) =>
              d.id === decisionId
                ? {
                    ...d,
                    status: action === "confirm" ? "confirmed" : "edited",
                    reviewStatus: "accepted",
                    text: action === "edit" && text ? text : d.text,
                  }
                : d
            )
      );
      setEditingDecisionId(null);
    } catch {
      setDecisionError("Network error while updating decision");
    } finally {
      setReviewingDecisionId(null);
    }
  }

  async function handleRetryIntelligence() {
    setRetryingIntel(true);
    setRetryMsg(null);
    try {
      const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/intelligence`, {
        method: "POST",
        credentials: "include",
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        setRetryMsg(d.error ?? "Failed to queue retry");
        return;
      }
      setRetryMsg(d.requeuedCount > 0 ? `Re-queued ${d.requeuedCount} job(s)` : "Queued new intelligence job");
      const refresh = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/intelligence`, {
        credentials: "include",
      });
      if (refresh.ok) {
        const refData = await refresh.json();
        setIntelligenceStatus(refData.status ?? null);
        setIntelligenceJobs(refData.jobs ?? []);
      }
    } catch {
      setRetryMsg("Failed to queue retry");
    } finally {
      setRetryingIntel(false);
    }
  }

  async function toggleShowAll() {
    const next = !showAll;
    setShowAll(next);
    fetch("/api/profile", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ showAllEvents: next }),
    }).catch(() => {});
  }

  function jumpToMoment(km: KeyMoment) {
    setExpandedTurns((prev) => ({ ...prev, [km.turnIndex]: true }));
    setTimeout(() => {
      const el =
        document.getElementById(`ev-${km.eventId}`) ??
        document.getElementById(`turn-${km.turnIndex}`);
      el?.scrollIntoView({ behavior: "smooth", block: "center" });
    }, 50);
  }

  async function saveRename(e: React.FormEvent) {
    e.preventDefault();
    if (!renameDraft.trim()) return;
    const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ title: renameDraft.trim() }),
    });
    if (res.ok) {
      setRenaming(false);
      await loadTask();
    }
  }

  async function toggleDone() {
    if (!task) return;
    const next = task.status === "done" ? "open" : "done";
    const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ status: next }),
    });
    if (res.ok) await loadTask();
  }

  async function handleMerge() {
    if (!mergeTargetId) return;
    const res = await fetch("/api/tasks/merge", {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ sourceTaskId: taskId, targetTaskId: mergeTargetId }),
    });
    if (res.ok) {
      router.push(`/tasks/${encodeURIComponent(mergeTargetId)}`);
    }
  }

  if (loading) {
    return <div className="m" style={{ padding: "32px 0" }}>Loading task…</div>;
  }
  if (error || !task) {
    return (
      <div className="card" style={{ borderColor: "#fecaca", background: "#fef2f2", color: "#991b1b" }}>
        {error ?? "Task not found"}
      </div>
    );
  }

  const continueCmd = `aiwork task continue ${taskId.slice(0, 10)}`;

  function timelineChipClass(type: string): string {
    switch (type) {
      case "USER_PROMPT":
        return "chip prm";
      case "FILE_EDIT":
      case "FILE_READ":
      case "DECISION":
        return "chip edt";
      case "TEST":
        return "chip tst";
      case "SHELL_CMD":
      case "COMMAND":
        return "chip cmd";
      case "CHECKPOINT":
      case "STOP":
      case "TASK_COMPLETED":
        return "chip done";
      case "ERROR":
      case "RESTORE":
        return "chip err";
      default:
        return "chip";
    }
  }

  function renderTimelineRow(ev: DisplayTimelineRow) {
    if (ev.collapsedEvents && ev.collapsedEvents.length > 0) {
      const isOpen = Boolean(expandedGroups[ev.id]);
      return (
        <div key={ev.id} className="ev">
          <button
            type="button"
            onClick={() => setExpandedGroups((p) => ({ ...p, [ev.id]: !p[ev.id] }))}
            className="btn"
            style={{ padding: "3px 10px", fontSize: 12 }}
          >
            {ev.displayLabel} ({isOpen ? "hide" : "expand"})
          </button>
          {isOpen && (
            <div style={{ marginTop: 8, paddingLeft: 12, borderLeft: "2px solid var(--ln)" }}>
              {ev.collapsedEvents.map((sub) => renderTimelineRow(sub))}
            </div>
          )}
        </div>
      );
    }

    let diffText: string | null = null;
    if (isFull && ev.type === "FILE_EDIT") {
      try {
        const p = JSON.parse(ev.payloadJson) as { diff?: string };
        if (p.diff) diffText = p.diff.slice(0, 2000);
      } catch {
        /* ignore */
      }
    }
    let attachedRunId: string | null = null;
    if (ev.type === "TASK_ATTACHED") {
      try {
        const p = JSON.parse(ev.payloadJson) as { runId?: string };
        if (typeof p.runId === "string") attachedRunId = p.runId;
      } catch {
        /* ignore */
      }
    }
    const contentHidden =
      !isFull &&
      ["USER_PROMPT", "RESPONSE", "AGENT_RESPONSE", "THOUGHT", "SHELL_CMD", "COMMAND"].includes(ev.type);

    return (
      <div
        key={ev.id}
        id={`ev-${ev.eventIds[0] ?? ev.id}`}
        className={ev.testBadge === "failed" || ev.type === "ERROR" ? "ev bad" : "ev"}
      >
        <span className={timelineChipClass(ev.type)}>{ev.displayLabel}</span>
        {ev.reverted && (
          <span className="chip err" style={{ marginLeft: 6 }}>
            reverted
          </span>
        )}
        {ev.testBadge && (
          <span
            className={ev.testBadge === "passed" ? "chip done" : "chip err"}
            style={{ marginLeft: 6 }}
          >
            {ev.testBadge}
          </span>
        )}
        <span className="m">
          {agentLabel(ev.agent)} ·{" "}
          {formatExactDateTime(ev.ts)}
        </span>
        {ev.outsidePaths && ev.outsidePaths.length > 0 && (
          <div className="m" style={{ marginTop: 4 }}>
            Outside paths ({ev.outsidePaths.length}):{" "}
            <span className="mono">{ev.outsidePaths.slice(0, 8).join(", ")}</span>
          </div>
        )}
        {attachedRunId && (
          <button
            type="button"
            disabled={detachingRunId !== null}
            onClick={async () => {
              if (detachingRunId !== null) return;
              setDetachingRunId(attachedRunId);
              try {
                const r = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/detach`, {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  credentials: "include",
                  body: JSON.stringify({ runId: attachedRunId }),
                });
                if (r.ok) {
                  await loadTask();
                } else {
                  const errData = await r.json().catch(() => ({}));
                  setError(errData.error ?? "Failed to detach run");
                }
              } finally {
                setDetachingRunId(null);
              }
            }}
            className="btn"
            style={{ marginLeft: 8, padding: "2px 8px", fontSize: 11 }}
          >
            {detachingRunId === attachedRunId ? "Detaching…" : "Detach run"}
          </button>
        )}

        {contentHidden ? (
          <div className="lock" style={{ marginTop: 6 }}>
            Not shared by this project&apos;s settings
          </div>
        ) : (
          ev.summary && (
            <div style={{ marginTop: 4, whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
              {ev.summary}
            </div>
          )
        )}

        {diffText && (
          <details style={{ marginTop: 6 }}>
            <summary style={{ cursor: "pointer", fontWeight: 600, color: "var(--acc)", fontSize: 12 }}>
              View diff
            </summary>
            <pre className="out">{diffText}</pre>
          </details>
        )}
      </div>
    );
  }

  return (
    <>
      <a
        href={`/projects/${encodeURIComponent(String(task.project_id))}`}
        className="back"
      >
        ← {String(task.project_name)}
      </a>

      <div className="hd">
        <div style={{ flex: 1, minWidth: 0 }}>
          {renaming ? (
            <form onSubmit={saveRename} className="bar" style={{ marginBottom: 4 }}>
              <input
                aria-label="Task title"
                value={renameDraft}
                onChange={(e) => setRenameDraft(e.target.value)}
                className="in"
                style={{ flex: 1, fontSize: 18, fontWeight: 700 }}
              />
              <button type="submit" className="btn pri">
                Save
              </button>
              <button type="button" onClick={() => setRenaming(false)} className="btn">
                Cancel
              </button>
            </form>
          ) : (
            <h1>{String(task.title)}</h1>
          )}
          <div className="sub">
            Created {formatExactDateTime(task.created_at as number)} · Updated{" "}
            {formatExactDateTime(task.updated_at as number)} ·{" "}
            <span className="mono">{syncLevel}</span>
          </div>
        </div>
        <span className={task.status === "done" ? "chip done" : "chip open"}>
          {String(task.status)}
        </span>
      </div>

      <div className="bar">
        <button
          type="button"
          onClick={() => {
            navigator.clipboard?.writeText(continueCmd);
            setCopiedContinue(true);
            setTimeout(() => setCopiedContinue(false), 1500);
          }}
          className="btn mono"
        >
          {copiedContinue ? "Copied!" : continueCmd}
        </button>
        {canModify && (
          <>
            <button type="button" onClick={() => setRenaming(true)} className="btn">
              Rename
            </button>
            <button type="button" onClick={() => void toggleDone()} className="btn pri">
              {task.status === "done" ? "Reopen" : "Mark done"}
            </button>
            {peerTasks.length > 0 && (
              <>
                <select
                  aria-label="Target task to merge into"
                  value={mergeTargetId}
                  onChange={(e) => setMergeTargetId(e.target.value)}
                  className="in"
                >
                  <option value="">Merge into…</option>
                  {peerTasks.map((pt) => (
                    <option key={pt.id} value={pt.id}>
                      {pt.title.slice(0, 45)}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  disabled={!mergeTargetId}
                  onClick={() => void handleMerge()}
                  className="btn"
                >
                  Merge
                </button>
              </>
            )}
          </>
        )}
      </div>

      {/* At a Glance Header */}
      <div className="card" style={{ marginBottom: 16 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, marginBottom: 10 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <h2 style={{ margin: 0 }}>At a glance</h2>
            <span className="chip">Recorded Facts</span>
          </div>
          <span
            className={
              glance.outcomeStatus === "blocked" || (glance.outcome.includes("failed") && !glance.outcome.includes("passed"))
                ? "chip err"
                : glance.outcomeStatus === "completed" || glance.outcome.includes("passed")
                  ? "chip done"
                  : "chip open"
            }
          >
            {glance.outcomeStatus ? `${glance.outcomeStatus.replace("_", " ")} · ${glance.outcome}` : glance.outcome}
          </span>
        </div>

        {glance.objective?.text && (
          <div style={{ marginBottom: 10 }}>
            <div className="m">Objective (from prompt)</div>
            <div style={{ whiteSpace: showFullObjective ? "pre-wrap" : undefined }}>
              {showFullObjective && glance.objective.fullText
                ? glance.objective.fullText
                : glance.objective.fullText
                  ? `${glance.objective.text}…`
                  : glance.objective.text}
            </div>
            {glance.objective.fullText && (
              <button
                type="button"
                className="btn"
                style={{ marginTop: 4, padding: "2px 8px", fontSize: 11 }}
                onClick={() => setShowFullObjective((v) => !v)}
              >
                {showFullObjective ? "Show less" : "Show full prompt"}
              </button>
            )}
          </div>
        )}

        <div className="grid g3" style={{ marginBottom: 12 }}>
          <div>
            <div className="m">Counts</div>
            <b>{glance.countsSummary}</b>
          </div>
          <div>
            <div className="m">Duration &amp; Agents</div>
            <b>
              {(() => {
                const mins = Math.max(1, Math.round(glance.durationMs / 60_000));
                if (mins < 60) return `${mins} min`;
                const h = Math.floor(mins / 60);
                const m = mins % 60;
                return m > 0 ? `${h}h ${m}m` : `${h}h`;
              })()}{" "}
              · {glance.agents.join(", ") || "—"}
            </b>
          </div>
          <div>
            <div className="m">People</div>
            <b>{glance.people.join(", ") || "—"}</b>
          </div>
        </div>

        {glance.topFiles.length > 0 && (
          <div style={{ marginBottom: 10 }}>
            <div className="m" style={{ marginBottom: 4 }}>Top files</div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
              {glance.topFiles.map((f) => (
                <span key={f.path} className="chip mono">
                  {f.path} · {f.edits}
                </span>
              ))}
            </div>
          </div>
        )}

        {glance.whatWasTried.length > 0 && (
          <div style={{ marginBottom: 10 }}>
            <div className="m" style={{ marginBottom: 4 }}>What was tried</div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
              {glance.whatWasTried.map((w) => (
                <span key={w} className="chip cmd">
                  {w}
                </span>
              ))}
            </div>
          </div>
        )}

        {glance.recordedFacts?.problems?.length > 0 && (
          <div style={{ marginBottom: 10 }}>
            <div className="m" style={{ marginBottom: 4 }}>Unresolved blockers &amp; errors</div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
              {glance.recordedFacts.problems.map((p, idx) => (
                <span key={`${p.eventId}-${idx}`} className="chip err">
                  {p.label}
                </span>
              ))}
            </div>
          </div>
        )}

        {isFull && aiSummary && (
          <div style={{ borderTop: "1px solid var(--ln)", paddingTop: 10, marginTop: 10 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 4 }}>
              <span className="chip edt">AI-Generated Interpretation</span>
              <span className="m">Verify against {aiSummary.citedEventIds.length} cited event(s)</span>
            </div>
            <div>{aiSummary.text}</div>
          </div>
        )}
      </div>


      <div className="grid g2">
        <div className="card">
          <h2>Contributors</h2>
          {contributors.length === 0 ? (
            <div className="m">No attributed contributors yet.</div>
          ) : (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 12, alignItems: "center" }}>
              {contributors.map((c) => {
                const label = c.is_former_member ? "Former member" : c.label;
                return (
                  <a
                    key={c.user_id}
                    href={`/members/${encodeURIComponent(c.user_id)}`}
                    style={{ display: "inline-flex", alignItems: "center", gap: 8, fontWeight: 500 }}
                  >
                    <span className="av">{initialsFor(label)}</span>
                    <span>{label}</span>
                  </a>
                );
              })}
            </div>
          )}
        </div>

        <div className="card">
          <h2>Agent runs ({runs.length})</h2>
          {runs.length === 0 ? (
            <div className="m">No runs recorded.</div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {runs.map((r) => (
                <div key={r.id} className="m" style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                  <b style={{ color: "var(--ink)" }}>{r.author_label}</b> ·{" "}
                  <span className={agentChipClass(r.agent)}>
                    {agentLabel(r.agent)}
                  </span>
                  {r.git_branch ? ` · ${r.git_branch}` : ""} ·{" "}
                  {formatTimeRange(r.started_at, r.ended_at)}
                  {r.device_name ? ` · ${r.device_name}` : ""}
                  {runs.length > 1 && canModify && (
                    <button
                      type="button"
                      className="btn"
                      disabled={detachingRunId !== null}
                      style={{ marginLeft: 4, padding: "1px 8px", fontSize: 11 }}
                      onClick={async () => {
                        if (detachingRunId !== null) return;
                        setDetachingRunId(r.id);
                        try {
                          const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/detach`, {
                            method: "POST",
                            headers: { "content-type": "application/json" },
                            credentials: "include",
                            body: JSON.stringify({ runId: r.id }),
                          });
                          if (res.ok) {
                            await loadTask();
                          } else {
                            const errData = await res.json().catch(() => ({}));
                            setError(errData.error ?? "Failed to detach run");
                          }
                        } finally {
                          setDetachingRunId(null);
                        }
                      }}
                    >
                      {detachingRunId === r.id ? "Detaching…" : "Detach run"}
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      <div className="grid g2">
        <div className="card">
          <h2>Checkpoints ({checkpoints.length})</h2>
          {checkpoints.length === 0 ? (
            <div className="m">No checkpoints.</div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              {checkpoints.map((cp) => {
                const kind = cp.kind ?? "commit";
                let fileCount = 0;
                if (cp.stats_json) {
                  try {
                    const st = JSON.parse(cp.stats_json) as { totalChanged?: number };
                    fileCount = Number(st.totalChanged ?? 0);
                  } catch {
                    /* ignore */
                  }
                }
                const isTeammate = Boolean(cp.user_id && myUserId && cp.user_id !== myUserId);
                const restoreCmdStr = `aiwork restore ${cp.id.slice(0, 10)} --dry-run`;
                return (
                  <div key={cp.id} style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
                    <span className="mono" title={`Checkpoint ID: ${cp.id}`}>{cp.id.slice(0, 10)}</span>
                    <span className={kind === "tests_passed" ? "chip ok" : kind === "pre_restore" ? "chip cmd" : "chip"}>
                      {kind}
                    </span>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      {cp.label || kind}{" "}
                      <span className="m mono">· {cp.git_commit.slice(0, 7)}</span>
                      {fileCount > 0 && <span className="m"> · {fileCount} file(s)</span>}
                      <div className="m">
                        {formatExactDateTime(cp.created_at)} ·{" "}
                        {isTeammate ? "only on their machine" : "local"}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn"
                      style={{ padding: "3px 8px", fontSize: 11 }}
                      title={
                        isTeammate
                          ? "Snapshot exists only on teammate's machine — run on their machine or fetch commit"
                          : `Copy ${restoreCmdStr}`
                      }
                      onClick={() => {
                        void navigator.clipboard?.writeText(restoreCmdStr);
                      }}
                    >
                      Copy restore
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="card">
          <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 8, marginBottom: 8 }}>
            <h2 style={{ margin: 0 }}>
              Decisions ({decisions.length}){" "}
              {decisions.length > 0 && <span className="chip edt">AI-Generated Interpretation</span>}
            </h2>
            {canModify && (
              <button
                type="button"
                className="btn"
                style={{ padding: "3px 10px", fontSize: 12 }}
                disabled={retryingIntel}
                onClick={() => void handleRetryIntelligence()}
              >
                {retryingIntel ? "Queueing…" : "Retry intelligence"}
              </button>
            )}
          </div>

          <div className="m" style={{ marginBottom: 10, fontSize: 12, display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
            <span>
              Worker status:{" "}
              <span className={intelligenceStatus?.status === "failed" ? "chip err" : intelligenceStatus?.status === "succeeded" ? "chip ok" : "chip"}>
                {intelligenceStatus?.status ?? "idle"}
              </span>
            </span>
            {intelligenceStatus?.last_updated_at && (
              <span>Last updated: {formatExactDateTime(intelligenceStatus.last_updated_at)}</span>
            )}
            {intelligenceStatus?.last_error && (
              <span style={{ color: "var(--err, #f87171)" }}>Error: {intelligenceStatus.last_error}</span>
            )}
            {retryMsg && <span>{retryMsg}</span>}
          </div>

          {intelligenceJobs.length > 0 && (
            <details style={{ marginBottom: 12 }}>
              <summary className="m" style={{ cursor: "pointer", fontSize: 12 }}>
                Background jobs ({intelligenceJobs.length}) —{" "}
                {intelligenceJobs.filter((j) => j.status === "failed").length} failed,{" "}
                {intelligenceJobs.filter((j) => j.status === "pending" || j.status === "running").length} active
              </summary>
              <div style={{ display: "flex", flexDirection: "column", gap: 4, marginTop: 6 }}>
                {intelligenceJobs.map((j) => (
                  <div key={j.id} className="m" style={{ fontSize: 11, display: "flex", flexWrap: "wrap", gap: 8 }}>
                    <span className="mono">{j.job_type}</span>
                    <span className={j.status === "failed" ? "chip err" : j.status === "succeeded" ? "chip ok" : "chip"}>
                      {j.status}
                    </span>
                    <span>attempts {j.attempts}/{j.max_attempts}</span>
                    {j.model && <span className="mono">{j.model}</span>}
                    {j.last_error && <span style={{ color: "var(--err, #f87171)" }}>{j.last_error}</span>}
                  </div>
                ))}
              </div>
            </details>
          )}

          {decisionError && (
            <div className="m" style={{ color: "var(--err, #f87171)", marginBottom: 8, fontSize: 12 }}>
              {decisionError}
            </div>
          )}

          {decisions.length === 0 ? (
            <div className="m">No decisions extracted.</div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              {[
                ...primaryDecisions,
                ...(showLowConfidence ? lowConfidenceDecisions : []),
              ].map((d) => {
                let evObj: { note?: string; verificationNotes?: string; model?: string; provider?: string; promptVersion?: string } | null = null;
                if (d.evidence) {
                  try {
                    evObj = JSON.parse(d.evidence);
                  } catch {
                    evObj = { note: d.evidence };
                  }
                }
                const hasWeakEvidence = d.verdict === "partial" || d.verdict === "unsupported";
                return (
                <div
                  key={d.id}
                  style={{
                    borderBottom: "1px solid var(--ln)",
                    paddingBottom: 10,
                    opacity: d.supersededBy || d.reviewStatus === "rejected" ? 0.72 : 1,
                  }}
                >
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center", marginBottom: 4 }}>
                    <span className={d.verdict === "supported" ? "chip ok" : d.verdict === "unsupported" ? "chip err" : "chip edt"}>
                      verdict: {d.verdict}
                    </span>
                    <span className={d.reviewStatus === "accepted" ? "chip ok" : d.reviewStatus === "rejected" ? "chip err" : "chip"}>
                      review: {d.reviewStatus ?? "unreviewed"}
                    </span>
                    {d.category && <span className="chip">{d.category}</span>}
                    {d.kind === "rejected_approach" && (
                      <span className="chip err">rejected approach</span>
                    )}
                    {d.supersededBy && (
                      <span className="chip err">superseded by {d.supersededBy.slice(0, 8)}</span>
                    )}
                    <span className="m" style={{ fontSize: 11 }}>
                      {Math.round(d.confidence * 100)}%
                    </span>
                  </div>
                  {editingDecisionId === d.id ? (
                    <div style={{ display: "flex", gap: 6, marginTop: 4 }}>
                      <input
                        className="inp"
                        value={decisionDraft}
                        onChange={(e) => setDecisionDraft(e.target.value)}
                        style={{ flex: 1 }}
                      />
                      <button
                        type="button"
                        className="btn pri"
                        disabled={reviewingDecisionId !== null}
                        onClick={() => void handleDecisionReview(d.id, "edit", decisionDraft)}
                      >
                        {reviewingDecisionId === d.id ? "Saving…" : "Save"}
                      </button>
                      <button
                        type="button"
                        className="btn"
                        onClick={() => setEditingDecisionId(null)}
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <b>{d.text}</b>
                  )}
                  {d.rationale && (
                    <div className="m" style={{ marginTop: 4, fontSize: 12 }}>
                      Rationale ({d.rationaleType ?? "inferred"}): {d.rationale}
                    </div>
                  )}
                  {hasWeakEvidence && (
                    <div className="m" style={{ marginTop: 4, fontSize: 11, color: "#fbbf24" }}>
                      Warning: This claim has {d.verdict} evidence; verify cited events before relying on it.
                    </div>
                  )}
                  <div className="m" style={{ marginTop: 4, display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
                    <span>{d.sourceEventIds.length} cited event(s)</span>
                    <button
                      type="button"
                      className="btn"
                      style={{ padding: "2px 8px", fontSize: 11 }}
                      onClick={() =>
                        setExpandedEvidence((prev) => ({ ...prev, [d.id]: !prev[d.id] }))
                      }
                    >
                      {expandedEvidence[d.id] ? "Hide evidence" : "Inspect evidence"}
                    </button>
                    {!("isLegacyEvent" in d && d.isLegacyEvent) && canModify && editingDecisionId !== d.id && (
                      <>
                        {d.reviewStatus !== "accepted" && (
                          <button
                            type="button"
                            className="btn"
                            disabled={reviewingDecisionId !== null}
                            style={{ padding: "2px 8px", fontSize: 11 }}
                            onClick={() => void handleDecisionReview(d.id, "confirm")}
                          >
                            Accept
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn"
                          disabled={reviewingDecisionId !== null}
                          style={{ padding: "2px 8px", fontSize: 11 }}
                          onClick={() => {
                            setEditingDecisionId(d.id);
                            setDecisionDraft(d.text);
                          }}
                        >
                          Edit
                        </button>
                        {d.reviewStatus !== "rejected" && (
                          <button
                            type="button"
                            className="btn"
                            disabled={reviewingDecisionId !== null}
                            style={{ padding: "2px 8px", fontSize: 11 }}
                            onClick={() => void handleDecisionReview(d.id, "reject")}
                          >
                            Reject
                          </button>
                        )}
                      </>
                    )}
                  </div>
                  {expandedEvidence[d.id] && (
                    <div className="m" style={{ marginTop: 6, padding: 8, border: "1px solid var(--ln)", borderRadius: 6, fontSize: 11 }}>
                      <div>Citations: {d.sourceEventIds.length > 0 ? d.sourceEventIds.join(", ") : "none"}</div>
                      {evObj?.verificationNotes && <div>Verification: {evObj.verificationNotes}</div>}
                      {evObj?.note && <div>Evidence note: {evObj.note}</div>}
                      {(evObj?.model || d.promptVersion) && (
                        <div>Provenance: {[evObj?.provider, evObj?.model, d.promptVersion].filter(Boolean).join(" · ")}</div>
                      )}
                    </div>
                  )}
                </div>
              );})}
              {lowConfidenceDecisions.length > 0 && (
                <button
                  type="button"
                  className="btn"
                  style={{ alignSelf: "flex-start", padding: "4px 10px", fontSize: 12 }}
                  onClick={() => setShowLowConfidence((v) => !v)}
                >
                  {showLowConfidence
                    ? "Hide low-confidence proposed"
                    : `Show ${lowConfidenceDecisions.length} low-confidence proposed`}
                </button>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Turn-based Timeline */}
      <div className="card">
        <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 10, marginBottom: 14 }}>
          <h2 style={{ margin: 0 }}>Timeline ({filteredTurns.length} turns)</h2>
          <div className="bar" style={{ margin: 0 }}>
            {(
              [
                ["all", "All"],
                ["edits", "Edits"],
                ["commands", "Commands & tests"],
                ["errors", "Errors"],
                ["reads", "Reads"],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setFilterChip(key)}
                className={filterChip === key ? "btn pri" : "btn"}
                style={{ padding: "4px 10px", fontSize: 12 }}
              >
                {label}
              </button>
            ))}
            <button
              type="button"
              onClick={() => void toggleShowAll()}
              className={showAll ? "btn pri" : "btn"}
              style={{ padding: "4px 10px", fontSize: 12 }}
            >
              {showAll ? "Show all: ON" : "Show all"}
            </button>
          </div>
        </div>

        {filteredTurns.length === 0 ? (
          <div className="m">No matching turns recorded.</div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            {filteredTurns.map((turn) => {
              const isExpanded =
                filterChip !== "all" || Boolean(expandedTurns[turn.index] ?? turn.index === 0);
              return (
                <div
                  key={turn.id}
                  id={`turn-${turn.index}`}
                  style={{
                    border: "1px solid var(--ln)",
                    borderRadius: 10,
                    padding: "12px 16px",
                  }}
                >
                  <button
                    type="button"
                    onClick={() =>
                      setExpandedTurns((p) => ({ ...p, [turn.index]: !isExpanded }))
                    }
                    style={{
                      width: "100%",
                      background: "none",
                      border: 0,
                      padding: 0,
                      textAlign: "left",
                      cursor: "pointer",
                      color: "inherit",
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "flex-start",
                      gap: 12,
                    }}
                  >
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <b style={{ display: "block" }}>{turn.promptText}</b>
                      <div className="m" style={{ marginTop: 2 }}>
                        {turn.outcome} · {formatExactDateTime(turn.ts)}
                      </div>
                    </div>
                    <span className="chip">{isExpanded ? "Hide" : `${turn.rows.length} rows`}</span>
                  </button>

                  {isExpanded && (
                    <div className="tl" style={{ marginTop: 14 }}>
                      {turn.rows.map((ev) => renderTimelineRow(ev))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {hasMoreEvents && (
          <div
            ref={sentinelRef}
            className="m"
            style={{ display: "flex", alignItems: "center", justifyContent: "center", padding: "14px 0" }}
          >
            {loadingMore ? (
              <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                <span className="h-4 w-4 animate-spin rounded-full border-2 border-mist border-t-ink" />
                Loading more turns…
              </span>
            ) : loadMoreError ? (
              <button type="button" onClick={() => void loadMore()} className="btn">
                {loadMoreError} — Retry
              </button>
            ) : (
              <span>Scroll for more turns</span>
            )}
          </div>
        )}
      </div>
    </>
  );
}
