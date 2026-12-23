import {
  normalizeAntigravityHook,
  normalizeClaudeCodeHook,
  normalizeCursorHook,
  type AgentKind,
  type NormalizedEvent,
} from "@aiwork/core";
import {
  ensureProject,
  insertNormalizedEvents,
  openSqlite,
} from "@aiwork/db";
import {
  isSensitiveFilePath,
  redactDeep,
  redactText,
  REDACTION_VERSION,
} from "@aiwork/redact";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export {
  buildTitlePromptInput,
  generateTaskTitle,
  sanitizeGeneratedTitle,
  TITLE_SYSTEM_PROMPT,
  type GenerateTaskTitleOptions,
  type GenerateTaskTitleResult,
} from "./title.js";
export {
  buildSummaryDigest,
  computeTaskEventsHash,
  generateTaskSummary,
  getCachedTaskSummary,
  parseAndValidateSummary,
  saveCachedTaskSummary,
  type CachedSummary,
} from "./summary.js";

export type CollectResult = {
  inserted: number;
  skipped: number;
  events: NormalizedEvent[];
  projectRoot?: string;
  passedAfterFailure?: boolean;
};

export function cleanPath(p: string): string {
  let s = p.trim();
  // Strip leading slash for Windows drive paths (e.g. /c:/Users/... -> c:/Users/...)
  if (/^\/[a-zA-Z]:[\\\/]/.test(s)) {
    s = s.slice(1);
  }
  return path.resolve(s);
}

function findProjectRoot(startDir: string): string {
  let dir = cleanPath(startDir);
  for (;;) {
    if (fs.existsSync(path.join(dir, ".aiwork")) || fs.existsSync(path.join(dir, ".git"))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return cleanPath(startDir);
    dir = parent;
  }
}

export function resolveProjectRoot(workspaceRoots?: string[] | null, cwd?: string): string {
  if (workspaceRoots && workspaceRoots.length > 0 && typeof workspaceRoots[0] === "string" && workspaceRoots[0].trim()) {
    return cleanPath(workspaceRoots[0]);
  }
  return findProjectRoot(cwd && cwd.trim() ? cleanPath(cwd) : process.cwd());
}

function safeRedactText(s: string): { text: string; count: number } {
  try {
    const r = redactText(s);
    return { text: r.text, count: r.count };
  } catch {
    return { text: "[REDACTED:error]", count: 1 };
  }
}

function safeRedactDeep(v: unknown): { value: unknown; count: number } {
  try {
    return redactDeep(v);
  } catch {
    return { value: "[REDACTED:error]", count: 1 };
  }
}

const SENSITIVE_PATH_TOKEN_RE =
  /(?:^|[\s"'`=])([^\s"'`]*?(?:\.env(?:\.[^\s"'`]*)?|\.pem|\.key|secrets\/|credentials[^\s"'`]*))(?:$|[\s"'`])/i;

function commandReferencesSensitiveFile(cmd: string): boolean {
  if (!cmd) return false;
  if (SENSITIVE_PATH_TOKEN_RE.test(cmd)) return true;
  const tokens = cmd.split(/[\s"'`]+/);
  return tokens.some((t) => isSensitiveFilePath(t));
}

function stripSensitiveContents(raw: unknown): { value: unknown; strippedCount: number } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { value: raw, strippedCount: 0 };
  }
  const obj = { ...(raw as Record<string, unknown>) };
  let strippedCount = 0;

  const toolInput =
    obj.tool_input && typeof obj.tool_input === "object" && !Array.isArray(obj.tool_input)
      ? { ...(obj.tool_input as Record<string, unknown>) }
      : null;

  const filePath =
    typeof obj.file_path === "string"
      ? obj.file_path
      : toolInput && typeof toolInput.file_path === "string"
      ? toolInput.file_path
      : toolInput && typeof toolInput.path === "string"
      ? toolInput.path
      : "";

  if (filePath && isSensitiveFilePath(filePath)) {
    if ("edits" in obj) {
      obj.edits = [];
      strippedCount++;
    }
    if ("content" in obj) {
      obj.content = "[REDACTED:sensitive-file]";
      strippedCount++;
    }
    if ("tool_output" in obj) {
      obj.tool_output = "[REDACTED:sensitive-file]";
      strippedCount++;
    }
    if ("tool_response" in obj) {
      obj.tool_response = "[REDACTED:sensitive-file]";
      strippedCount++;
    }
    if (toolInput) {
      if ("content" in toolInput) {
        toolInput.content = "[REDACTED:sensitive-file]";
        strippedCount++;
      }
      if ("old_string" in toolInput) {
        toolInput.old_string = "[REDACTED:sensitive-file]";
        strippedCount++;
      }
      if ("new_string" in toolInput) {
        toolInput.new_string = "[REDACTED:sensitive-file]";
        strippedCount++;
      }
      obj.tool_input = toolInput;
    }
  }

  const cmd =
    typeof obj.command === "string"
      ? obj.command
      : toolInput && typeof toolInput.command === "string"
      ? toolInput.command
      : "";
  if (cmd && commandReferencesSensitiveFile(cmd)) {
    if ("output" in obj && obj.output != null && obj.output !== "") {
      obj.output = "[REDACTED:sensitive-file-output]";
      strippedCount++;
    }
    if ("tool_output" in obj && obj.tool_output != null && obj.tool_output !== "") {
      obj.tool_output = "[REDACTED:sensitive-file-output]";
      strippedCount++;
    }
    if ("tool_response" in obj && obj.tool_response != null && obj.tool_response !== "") {
      obj.tool_response = "[REDACTED:sensitive-file-output]";
      strippedCount++;
    }
  }

  return { value: obj, strippedCount };
}

export function normalizeHookPayload(
  agent: AgentKind,
  raw: unknown
): NormalizedEvent[] {
  const { value: strippedRaw, strippedCount } = stripSensitiveContents(raw);
  const { value: redactedRaw, count: preCount } = safeRedactDeep(strippedRaw);

  const events =
    agent === "cursor"
      ? normalizeCursorHook(redactedRaw)
      : agent === "antigravity"
        ? normalizeAntigravityHook(redactedRaw)
        : normalizeClaudeCodeHook(redactedRaw);

  return events.map((ev) => {
    const sumRes = safeRedactText(ev.summary);
    const payRes = safeRedactDeep(ev.payload);
    const rawRes = ev.rawPayload !== undefined ? safeRedactDeep(ev.rawPayload) : { value: undefined, count: 0 };
    return {
      ...ev,
      summary: sumRes.text,
      payload: (payRes.value ?? {}) as Record<string, unknown>,
      rawPayload: rawRes.value,
      redactions: strippedCount + preCount + sumRes.count + payRes.count + rawRes.count,
      redactionVersion: REDACTION_VERSION,
    };
  });
}

export function collectHookEvent(
  agent: AgentKind,
  raw: unknown,
  opts?: { projectRoot?: string; preRedactions?: number }
): CollectResult {
  const roots =
    raw && typeof raw === "object" && Array.isArray((raw as { workspace_roots?: string[] }).workspace_roots)
      ? (raw as { workspace_roots: string[] }).workspace_roots
      : null;
  const cwd =
    raw && typeof raw === "object" && typeof (raw as { cwd?: string }).cwd === "string"
      ? (raw as { cwd: string }).cwd
      : process.cwd();

  const projectRoot = opts?.projectRoot ?? resolveProjectRoot(roots, cwd);
  const normalized = normalizeHookPayload(agent, raw).map((ev) =>
    opts?.preRedactions ? { ...ev, redactions: (ev.redactions ?? 0) + opts.preRedactions } : ev
  );
  if (normalized.length === 0) {
    return { inserted: 0, skipped: 0, events: [] };
  }

  const client = openSqlite(projectRoot);
  try {
    const project = ensureProject(client, projectRoot);
    const { inserted, skipped } = insertNormalizedEvents(client, project.id, normalized);
    let passedAfterFailure = false;
    const hasPassingTest = normalized.some(
      (e) => e.type === "TEST" && (e.payload as { passed?: boolean })?.passed === true
    );
    if (hasPassingTest) {
      const taskRow = client.sqlite
        .prepare(`SELECT task_id FROM events WHERE project_id = ? ORDER BY ts DESC LIMIT 1`)
        .get(project.id) as { task_id: string } | undefined;
      if (taskRow) {
        passedAfterFailure = Boolean(
          client.sqlite
            .prepare(
              `SELECT 1 FROM events
               WHERE task_id = ? AND type = 'TEST'
                 AND (payload_json LIKE '%"passed":false%' OR payload_json LIKE '%"exitCode":1%')
               LIMIT 1`
            )
            .get(taskRow.task_id)
        );
      }
    }
    return { inserted, skipped, events: normalized, projectRoot, passedAfterFailure };
  } finally {
    client.sqlite.close();
  }
}

export function maybeSpawnBackgroundJobs(result: CollectResult): void {
  if (!result.projectRoot || result.inserted === 0) return;
  const hasApiKey = Boolean(process.env.ANTHROPIC_API_KEY || process.env.GEMINI_API_KEY);
  const shouldTitle =
    hasApiKey &&
    result.events.some(
      (e) => e.type === "TASK_COMPLETED" || e.type === "FILE_EDIT" || e.type === "TEST"
    );
  const isStopOrComplete = result.events.some((e) => e.type === "TASK_COMPLETED");
  const autoDecisions = ["1", "true", "yes"].includes(
    String(process.env.AIWORK_AUTO_DECISIONS ?? "").trim().toLowerCase()
  );
  const autoSync = String(process.env.AIWORK_AUTO_SYNC ?? "1").trim() !== "0";

  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const binJs = process.env.AIWORK_BIN_JS || path.resolve(here, "../../../apps/cli/dist/bin.js");
    if (!fs.existsSync(binJs)) return;
    const spawnBg = (args: string[]) => {
      const child = spawn(process.execPath, [binJs, ...args], {
        cwd: result.projectRoot!,
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
      child.unref();
    };
    if (shouldTitle) spawnBg(["title-gen"]);
    if (isStopOrComplete && autoSync) spawnBg(["sync", "--quiet"]);

    // Phase B snapshot triggers (detached, non-blocking; skip if not a git repo/worktree)
    const isGitDirOrWorktree = fs.existsSync(path.join(result.projectRoot!, ".git"));
    const hasTurnStart = isGitDirOrWorktree && result.events.some((e) => e.type === "USER_PROMPT");
    if (hasTurnStart) {
      spawnBg(["snapshot-trigger", "--trigger", "turn_start", "--root", result.projectRoot!]);
    }
    if (isGitDirOrWorktree && isStopOrComplete) {
      spawnBg(["snapshot-trigger", "--trigger", "turn_end", "--root", result.projectRoot!]);
    }
    if (isGitDirOrWorktree && result.passedAfterFailure) {
      spawnBg([
        "snapshot-trigger",
        "--trigger",
        "tests_passed",
        "--label",
        "Tests passing",
        "--root",
        result.projectRoot!,
      ]);
    }
  } catch {
    // never block hook
  }
}

/** Observe-only hook response — never block the agent */
export function observeOnlyResponse(hookEventName?: string): Record<string, unknown> {
  switch (hookEventName) {
    case "beforeSubmitPrompt":
      return { continue: true };
    case "beforeShellExecution":
    case "beforeMCPExecution":
    case "beforeReadFile":
    case "preToolUse":
    case "subagentStart":
      return { permission: "allow" };
    default:
      return {};
  }
}

export async function readStdinUtf8(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  let raw = Buffer.concat(chunks).toString("utf8");
  // Strip BOM if present (Windows)
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
  return raw;
}

export async function runHookProcess(agent: AgentKind): Promise<void> {
  let response: Record<string, unknown> = {};
  try {
    const stdin = await readStdinUtf8();
    let raw: unknown = {};
    if (stdin.trim()) {
      try {
        raw = JSON.parse(stdin);
      } catch {
        raw = { hook_event_name: "parse_error", raw: stdin.slice(0, 500) };
      }
    }
    const hookEventName =
      raw && typeof raw === "object"
        ? String((raw as { hook_event_name?: string }).hook_event_name ?? "")
        : "";
    // Ensure Claude Code payloads have hook_event_name if passed via argv
    if (
      agent === "claude_code" &&
      raw &&
      typeof raw === "object" &&
      !(raw as { hook_event_name?: string }).hook_event_name
    ) {
      const fromArg = process.argv.find((a) => a.startsWith("--event="));
      if (fromArg) {
        (raw as { hook_event_name: string }).hook_event_name = fromArg.slice("--event=".length);
      }
    }
    response = observeOnlyResponse(
      (raw as { hook_event_name?: string })?.hook_event_name ?? hookEventName
    );
    const result = collectHookEvent(agent, raw);
    maybeSpawnBackgroundJobs(result);
  } catch (err) {
    // Never fail closed — log to stderr for debugging only
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[aiwork] hook error: ${msg}\n`);
  }
  process.stdout.write(JSON.stringify(response));
}

export * from "./decisions.js";
export * from "./summary.js";
export * from "./intelligence-worker.js";
