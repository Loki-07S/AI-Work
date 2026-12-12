import { redactDeep, redactText, REDACTION_VERSION } from "@aiwork/redact";

export const SYNC_LEVELS = ["local_only", "metadata_only", "full"] as const;
export type SyncLevel = (typeof SYNC_LEVELS)[number];

export const SYNC_LEVEL_RULES: Record<
  SyncLevel,
  {
    allowPush: boolean;
    allowPull: boolean;
    includePromptsAndResponses: boolean;
    includeCommandsAndOutputs: boolean;
    includeDiffs: boolean;
    contentFreeEventSummary: boolean;
  }
> = {
  local_only: {
    allowPush: false,
    allowPull: false,
    includePromptsAndResponses: false,
    includeCommandsAndOutputs: false,
    includeDiffs: false,
    contentFreeEventSummary: true,
  },
  metadata_only: {
    allowPush: true,
    allowPull: true,
    includePromptsAndResponses: false,
    includeCommandsAndOutputs: false,
    includeDiffs: false,
    contentFreeEventSummary: true,
  },
  full: {
    allowPush: true,
    allowPull: true,
    includePromptsAndResponses: true,
    includeCommandsAndOutputs: true,
    includeDiffs: true,
    contentFreeEventSummary: false,
  },
};

const METADATA_ALLOWED_PAYLOAD_KEYS = new Set([
  "path",
  "file",
  "files",
  "status",
  "exitCode",
  "exit_code",
  "passed",
  "failed",
  "durationMs",
  "duration_ms",
  "tool",
  "toolName",
  "tool_name",
  "server",
  "git_commit",
  "git_branch",
  "sourceEventIds",
  "confidence",
  "linesAdded",
  "linesRemoved",
  "fileCount",
]);

function safeParseJson(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      /* ignore */
    }
  }
  return {};
}

export function buildContentFreeEventSummary(
  type: string,
  payload: Record<string, unknown>
): string {
  const pathVal =
    typeof payload.path === "string"
      ? payload.path
      : typeof payload.file === "string"
        ? payload.file
        : null;

  if (type === "FILE_EDIT" || type === "FILE_READ") {
    return pathVal ? `${type} ${redactText(pathVal).text}` : type;
  }
  if (type === "TEST") {
    if (payload.passed === true || payload.status === "passed") return "TEST passed";
    if (payload.passed === false || payload.status === "failed") return "TEST failed";
    return "TEST";
  }
  if (type === "SHELL_CMD") {
    const code = payload.exitCode ?? payload.exit_code;
    return code != null ? `SHELL_CMD exit=${String(code)}` : "SHELL_CMD";
  }
  if (type === "TOOL_CALL" || type === "MCP_CALL") {
    const tool = payload.toolName ?? payload.tool_name ?? payload.tool;
    return typeof tool === "string" && tool ? `${type} ${tool}` : type;
  }
  if (type === "DECISION") {
    const stmt =
      typeof payload.statement === "string"
        ? payload.statement
        : typeof payload.text === "string"
          ? payload.text
          : "";
    return stmt ? redactText(stmt).text.slice(0, 240) : "DECISION";
  }
  return type || "EVENT";
}

export function sanitizeEventForSyncLevel(
  ev: Record<string, unknown>,
  level: SyncLevel
): Record<string, unknown> {
  const rules = SYNC_LEVEL_RULES[level] ?? SYNC_LEVEL_RULES.metadata_only;
  const type = String(ev.type ?? "");
  const parsed = safeParseJson(ev.payload_json);

  if (rules.contentFreeEventSummary) {
    // metadata_only (or local_only fallback): strip all content fields, keep content-free summary
    const filtered: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (METADATA_ALLOWED_PAYLOAD_KEYS.has(k)) {
        filtered[k] = redactDeep(v).value;
      }
    }
    if (type === "DECISION") {
      if (typeof parsed.statement === "string") {
        filtered.statement = redactText(parsed.statement).text;
      }
      if (typeof parsed.rationale === "string") {
        filtered.rationale = redactText(parsed.rationale).text;
      }
      if (typeof parsed.text === "string") {
        filtered.text = redactText(parsed.text).text;
      }
    }
    const summary = buildContentFreeEventSummary(type, filtered);
    return {
      ...ev,
      summary,
      payload_json: JSON.stringify(filtered),
      raw_payload: null,
      redaction_version: Number(ev.redaction_version ?? REDACTION_VERSION),
    };
  }

  // full: redact all strings, bound large diff/output fields, never send raw_payload
  const redactedPayload = redactDeep(parsed).value as Record<string, unknown>;
  for (const key of ["diff", "output", "stdout", "stderr", "tool_output", "tool_response"]) {
    if (typeof redactedPayload[key] === "string" && (redactedPayload[key] as string).length > 8000) {
      redactedPayload[key] = (redactedPayload[key] as string).slice(0, 8000) + "\n...[truncated]";
    }
  }
  const summaryRes =
    typeof ev.summary === "string"
      ? redactText(ev.summary)
      : { text: ev.summary ?? null, count: 0 };

  return {
    ...ev,
    summary: summaryRes.text,
    payload_json: JSON.stringify(redactedPayload),
    raw_payload: null,
    redactions: Number(ev.redactions ?? 0) + summaryRes.count,
    redaction_version: Number(ev.redaction_version ?? REDACTION_VERSION),
  };
}
