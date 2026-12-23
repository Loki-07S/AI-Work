import { spawn } from "node:child_process";
import module from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getIngestorLockPath, isIngestorRunning, writeSpoolEvent } from "./spool.js";

// Enable V8 compile cache when supported (Node >= 22.8; safe no-op on Node 20)
const modAny = module as unknown as { enableCompileCache?: () => void };
if (typeof modAny.enableCompileCache === "function") {
  try {
    modAny.enableCompileCache();
  } catch {
    /* ignore */
  }
}

function observeOnlyResponse(hookEventName?: string): Record<string, unknown> {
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

function parseAgentArg(): "cursor" | "claude_code" | "antigravity" {
  const idx = process.argv.indexOf("--agent");
  const val = idx >= 0 ? process.argv[idx + 1] : undefined;
  if (val === "claude_code" || process.argv.some((a) => a === "--agent=claude_code")) return "claude_code";
  if (val === "antigravity" || process.argv.some((a) => a === "--agent=antigravity")) return "antigravity";
  return "cursor";
}

function maybeStartIngestor(): void {
  const lockPath = getIngestorLockPath();
  if (isIngestorRunning(lockPath)) return;
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const binJs = process.env.AIWORK_BIN_JS || path.resolve(here, "bin.js");
    const child = spawn(process.execPath, [binJs, "ingest-spool", "--daemon"], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.unref();
  } catch {
    /* fail open */
  }
}

async function main(): Promise<void> {
  const agent = parseAgentArg();
  let hookEventName = "";
  let response: Record<string, unknown> = {};
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    let stdin = Buffer.concat(chunks).toString("utf8");
    if (stdin.charCodeAt(0) === 0xfeff) stdin = stdin.slice(1);

    let raw: unknown = {};
    if (stdin.trim()) {
      try {
        raw = JSON.parse(stdin);
      } catch {
        raw = { hook_event_name: "parse_error", raw: stdin.slice(0, 500) };
      }
    }
    if (raw && typeof raw === "object") {
      const obj = raw as Record<string, unknown>;
      if (agent === "claude_code" && !obj.hook_event_name) {
        const fromArg = process.argv.find((a) => a.startsWith("--event="));
        if (fromArg) obj.hook_event_name = fromArg.slice("--event=".length);
      }
      hookEventName = String(obj.hook_event_name ?? "");
    }
    response = observeOnlyResponse(hookEventName);
    writeSpoolEvent(agent, process.cwd(), raw);
    maybeStartIngestor();
  } catch {
    /* fail open: never block agent */
  }
  process.stdout.write(JSON.stringify(response));
}

void main();
