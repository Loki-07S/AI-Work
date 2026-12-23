import type { NormalizedEvent } from "../types.js";
import {
  hashDedupe,
  looksLikeTestCommand,
  nowMs,
  summarize,
  truncate,
} from "../utils.js";

type AntigravityHook = {
  conversationId?: string;
  workspacePaths?: string[];
  modelName?: string;
  lastUserInput?: string;
  hookEventName?: string;
  cwd?: string;
  invocationNum?: number;
  initialNumSteps?: number;
  stepIdx?: number;
  error?: string;
  toolCall?: {
    id?: string;
    name?: string;
    args?: Record<string, unknown>;
  };
  [key: string]: unknown;
};

function cleanFilePath(p?: unknown): string {
  if (typeof p !== "string") return "";
  let s = p.trim();
  if (/^\/[a-zA-Z]:[\\\/]/.test(s)) {
    s = s.slice(1);
  }
  return s;
}

export function normalizeAntigravityHook(rawInput: unknown): NormalizedEvent[] {
  const raw = (rawInput ?? {}) as AntigravityHook;
  const eventName = String(raw.hookEventName ?? raw.hook_event_name ?? "");
  const externalSessionId = String(raw.conversationId ?? "unknown");
  const ts = nowMs();
  const base = {
    ts,
    agent: "antigravity" as const,
    generationId: null as string | null,
    externalSessionId,
    model: raw.modelName ? String(raw.modelName) : null,
    rawPayload: raw,
  };

  switch (eventName) {
    case "PreInvocation": {
      const prompt = String(raw.lastUserInput ?? "").trim();
      if (!prompt) return [];
      return [
        {
          ...base,
          type: "USER_PROMPT",
          dedupeKey: hashDedupe("ag_prompt", externalSessionId, prompt.slice(0, 200)),
          summary: summarize(prompt),
          payload: { text: prompt.slice(0, 4000) },
        },
      ];
    }

    case "PostToolUse": {
      const tool = raw.toolCall ?? {};
      const name = String(tool.name ?? "unknown");
      const args = (tool.args && typeof tool.args === "object" ? tool.args : {}) as Record<string, unknown>;
      const callId = tool.id ? String(tool.id) : String(raw.stepIdx ?? ts);
      const errMsg = raw.error ? String(raw.error) : null;

      if (name === "run_command") {
        const cmd = String(args.CommandLine ?? "");
        const isTest = looksLikeTestCommand(cmd);
        const failed = Boolean(errMsg);
        return [
          {
            ...base,
            type: isTest ? "TEST" : "COMMAND",
            dedupeKey: hashDedupe("ag_cmd", externalSessionId, callId),
            summary: `${isTest ? "test" : "cmd"}${failed ? " (failed)" : ""}: ${summarize(cmd, 90)}`,
            payload: {
              command: truncate(cmd, 1000),
              passed: isTest ? !failed : undefined,
              failed,
              error: errMsg ? truncate(errMsg, 1000) : undefined,
            },
          },
        ];
      }

      if (
        name === "edit_file" ||
        name === "write_file" ||
        name === "write_to_file" ||
        name === "replace_file_content" ||
        name === "multi_replace_file_content"
      ) {
        const filePath = cleanFilePath(args.Path ?? args.TargetFile ?? "");
        const desc = String(args.Description ?? args.Instruction ?? "").trim();
        let newText = String(
          args.Replacement ?? args.ReplacementContent ?? args.CodeContent ?? args.Content ?? ""
        ).trim();
        let oldText = String(args.Target ?? args.TargetContent ?? "").trim();
        if (!newText && Array.isArray(args.ReplacementChunks) && args.ReplacementChunks.length > 0) {
          const first = args.ReplacementChunks[0] as Record<string, unknown> | undefined;
          if (first) {
            newText = String(first.ReplacementContent ?? "").trim();
            oldText = String(first.TargetContent ?? "").trim();
          }
        }
        const payload: Record<string, unknown> = { path: filePath, tool: name };
        if (desc) payload.description = truncate(desc, 500);
        if (newText) payload.newText = truncate(newText, 800);
        if (oldText) payload.oldText = truncate(oldText, 400);
        return [
          {
            ...base,
            type: "FILE_EDIT",
            dedupeKey: hashDedupe("ag_edit", externalSessionId, callId, filePath),
            summary: desc
              ? `edit ${filePath || name} — ${summarize(desc, 120)}`
              : `edit ${filePath || name}`,
            payload,
          },
        ];
      }

      if (name === "read_file" || name === "view_file") {
        const filePath = cleanFilePath(args.Path ?? args.AbsolutePath ?? "");
        return [
          {
            ...base,
            type: "FILE_READ",
            dedupeKey: hashDedupe("ag_read", externalSessionId, callId, filePath),
            summary: `read ${filePath || name}`,
            payload: { path: filePath, tool: name },
          },
        ];
      }

      if (errMsg) {
        return [
          {
            ...base,
            type: "ERROR",
            dedupeKey: hashDedupe("ag_err", externalSessionId, callId),
            summary: `${name} failed: ${summarize(errMsg, 90)}`,
            payload: { tool: name, error: truncate(errMsg, 1000) },
          },
        ];
      }

      const mcpSingle = name.match(/^mcp_([^_]+)_(.+)$/);
      const mcpDouble = name.match(/^mcp__([^_]+)__(.+)$/);
      const isCallMcpTool = name === "call_mcp_tool";
      const nestedServer = isCallMcpTool
        ? String(args.ServerName ?? args.serverName ?? "").trim()
        : "";
      const nestedTool = isCallMcpTool
        ? String(args.ToolName ?? args.toolName ?? "").trim()
        : "";
      const serverName = nestedServer || mcpDouble?.[1] || mcpSingle?.[1];
      const effectiveTool = nestedTool || name;
      const payload: Record<string, unknown> = { tool: effectiveTool, toolUseId: callId };
      if (serverName) payload.server = serverName;
      if (effectiveTool.includes("continue_task")) {
        const nestedArgs = isCallMcpTool ? (args.Arguments ?? args.arguments) : args;
        payload.input =
          nestedArgs && typeof nestedArgs === "object" ? nestedArgs : {};
      }

      return [
        {
          ...base,
          type: "TOOL_CALL",
          dedupeKey: hashDedupe("ag_tool", externalSessionId, callId, effectiveTool),
          summary: `${effectiveTool} done`,
          payload,
        },
      ];
    }

    case "Stop": {
      return [
        {
          ...base,
          type: "TASK_COMPLETED",
          dedupeKey: hashDedupe("ag_stop", externalSessionId, String(Math.floor(ts / 1000))),
          summary: "agent run completed",
          payload: { status: "completed" },
        },
      ];
    }

    default:
      return [];
  }
}
