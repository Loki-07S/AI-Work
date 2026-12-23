const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function formatExactDateTime(ts: number | string | null | undefined): string {
  if (ts == null) return "—";
  const d = new Date(Number(ts));
  if (Number.isNaN(d.getTime())) return "—";
  const day = d.getDate();
  const month = MONTHS[d.getMonth()];
  const year = d.getFullYear();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${day} ${month} ${year}, ${hh}:${mm}`;
}

export function formatTimeRange(startMs: number | string, endMs?: number | string | null): string {
  const s = new Date(Number(startMs));
  if (Number.isNaN(s.getTime())) return "—";
  const sPart = `${s.getDate()} ${MONTHS[s.getMonth()]} ${String(s.getHours()).padStart(2, "0")}:${String(s.getMinutes()).padStart(2, "0")}`;
  if (endMs == null) return sPart;
  const e = new Date(Number(endMs));
  if (Number.isNaN(e.getTime())) return sPart;
  const ePart = `${String(e.getHours()).padStart(2, "0")}:${String(e.getMinutes()).padStart(2, "0")}`;
  return `${sPart} to ${ePart}`;
}

export function formatRelativeTime(ts: number | string | null | undefined): string {
  if (ts == null) return "never";
  const diffSec = Math.max(0, Math.floor((Date.now() - Number(ts)) / 1000));
  if (diffSec < 60) return "just now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins} m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs} h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 30) return `${days} d ago`;
  return formatExactDateTime(ts);
}

export function initialsFor(name: string | null | undefined): string {
  const s = (name ?? "?").trim();
  if (!s) return "?";
  const parts = s.split(/\s+/);
  if (parts.length >= 2) {
    return `${parts[0][0] ?? ""}${parts[1][0] ?? ""}`.toUpperCase();
  }
  return s.slice(0, 2).toUpperCase();
}

export function safeAvatarUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && parsed.hostname === "avatars.githubusercontent.com"
      ? parsed.toString()
      : null;
  } catch {
    return null;
  }
}

export type TimelineInputEvent = {
  id: string;
  task_id: string;
  agent_run_id?: string | null;
  type: string;
  ts: number | string;
  agent: string;
  summary: string | null;
  payload_json: string;
  is_derived?: number;
};

export type MergedTimelineEvent = TimelineInputEvent & {
  displayLabel: string;
  testBadge?: "passed" | "failed" | null;
};

function parseObj(raw: string): Record<string, unknown> {
  try {
    const p = JSON.parse(raw);
    return p && typeof p === "object" && !Array.isArray(p) ? (p as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function displayEventLabel(type: string): string {
  if (type === "STOP" || type === "AGENT_STOP") return "Agent run stopped";
  if (type === "TASK_DONE") return "Task completed";
  return type;
}

export function mergeTimelineRows(events: TimelineInputEvent[]): MergedTimelineEvent[] {
  const out: MergedTimelineEvent[] = [];
  for (let i = 0; i < events.length; i++) {
    const cur = events[i];
    const next = events[i + 1];
    const curIsCmd = cur.type === "SHELL_CMD" || cur.type === "COMMAND";
    if (curIsCmd && next && next.type === "TEST") {
      const curPayload = parseObj(cur.payload_json);
      const nextPayload = parseObj(next.payload_json);
      const curCmd = String(curPayload.command ?? curPayload.cmd ?? "").trim();
      const nextCmd = String(nextPayload.command ?? nextPayload.cmd ?? "").trim();
      const sameTime = Math.abs(Number(next.ts) - Number(cur.ts)) <= 2000;
      const sameCmd = !curCmd || !nextCmd || curCmd === nextCmd;
      if (sameTime && sameCmd) {
        const passed =
          nextPayload.passed === true ||
          nextPayload.status === "passed" ||
          next.summary?.toLowerCase().includes("passed");
        out.push({
          ...cur,
          displayLabel: cur.type,
          testBadge: passed ? "passed" : "failed",
        });
        i++; // consume merged TEST row
        continue;
      }
    }
    out.push({
      ...cur,
      displayLabel: displayEventLabel(cur.type),
      testBadge:
        cur.type === "TEST"
          ? parseObj(cur.payload_json).passed === true || cur.summary?.toLowerCase().includes("passed")
            ? "passed"
            : "failed"
          : null,
    });
  }
  return out;
}

export function agentLabel(agent: string | null | undefined): string {
  if (agent === "claude_code") return "Claude Code";
  if (agent === "antigravity") return "Antigravity";
  return "Cursor";
}

export function agentChipClass(agent: string | null | undefined): string {
  if (agent === "claude_code") return "chip cld";
  if (agent === "antigravity") return "chip edt";
  return "chip cur";
}
