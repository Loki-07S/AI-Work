import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function getSpoolRootDir(): string {
  return process.env.AIWORK_SPOOL_DIR || path.join(os.homedir(), ".aiwork", "spool");
}

export function getIngestorLockPath(): string {
  return process.env.AIWORK_INGESTOR_LOCK || path.join(os.homedir(), ".aiwork", "ingestor.lock");
}

export function ensureRestrictedDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    /* ignore on Windows */
  }
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

export function isIngestorRunning(lockPath = getIngestorLockPath(), staleMs = 90_000): boolean {
  if (!fs.existsSync(lockPath)) return false;
  try {
    const raw = JSON.parse(fs.readFileSync(lockPath, "utf8")) as {
      pid?: number;
      heartbeatAt?: number;
    };
    if (!raw.pid || !isPidAlive(raw.pid)) return false;
    if (raw.heartbeatAt && Date.now() - raw.heartbeatAt > staleMs) return false;
    return true;
  } catch {
    return false;
  }
}

// Light high-confidence hook-side redaction (authoritative redaction runs in ingestor)
const LIGHT_SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/sk-ant-[a-zA-Z0-9_-]{10,}/g, "[REDACTED:anthropic_key]"],
  [/sk-(?:proj-|live-|test-)?[a-zA-Z0-9_-]{20,}/g, "[REDACTED:openai_key]"],
  [/gh[pousr]_[A-Za-z0-9_]{20,}/g, "[REDACTED:github_token]"],
  [/AIza[0-9A-Za-z_-]{20,}/g, "[REDACTED:google_api_key]"],
  [/AKIA[0-9A-Z]{16}/g, "[REDACTED:aws_access_key]"],
  [/Bearer\s+[A-Za-z0-9._-]{20,}/gi, "[REDACTED:bearer_token]"],
];

const SENSITIVE_FILE_RE =
  /(?:^|[\\/])(?:\.env(?:\.[^\\/]+)?|[^\\/]+\.(?:pem|key|p12|pfx)|id_rsa[^\\/]*|credentials[^\\/]*|secrets[\\/].*)$/i;

export function lightRedactString(s: string): { text: string; count: number } {
  let out = s;
  let count = 0;
  for (const [re, label] of LIGHT_SECRET_PATTERNS) {
    out = out.replace(re, () => {
      count++;
      return label;
    });
  }
  return { text: out, count };
}

export function lightRedactRaw(raw: unknown): { value: unknown; count: number } {
  if (typeof raw === "string") {
    const r = lightRedactString(raw);
    return { value: r.text, count: r.count };
  }
  if (Array.isArray(raw)) {
    let count = 0;
    const value = raw.map((item) => {
      const r = lightRedactRaw(item);
      count += r.count;
      return r.value;
    });
    return { value, count };
  }
  if (!raw || typeof raw !== "object") return { value: raw, count: 0 };
  const obj = raw as Record<string, unknown>;
  const fp = typeof obj.file_path === "string" ? obj.file_path : "";
  const isSens = fp ? SENSITIVE_FILE_RE.test(fp) : false;
  const out: Record<string, unknown> = {};
  let count = 0;
  for (const [k, v] of Object.entries(obj)) {
    if (isSens && (k === "content" || k === "edits" || k === "tool_output" || k === "tool_response")) {
      out[k] = k === "edits" ? [] : "[REDACTED:sensitive-file]";
      count++;
    } else {
      const r = lightRedactRaw(v);
      out[k] = r.value;
      count += r.count;
    }
  }
  return { value: out, count };
}

let seqCounter = 0;

export type SpoolEnvelope = {
  id: string;
  ts: number;
  seq: number;
  agent: "cursor" | "claude_code" | "antigravity";
  cwd: string;
  lightRedactions?: number;
  raw: unknown;
};

export function writeSpoolEvent(
  agent: "cursor" | "claude_code" | "antigravity",
  cwd: string,
  raw: unknown,
  spoolRoot = getSpoolRootDir()
): string {
  ensureRestrictedDir(path.dirname(spoolRoot));
  ensureRestrictedDir(spoolRoot);

  const ts = Date.now();
  const seq = ++seqCounter;
  const id = createHash("sha1")
    .update(`${ts}:${seq}:${process.pid}:${Math.random()}`)
    .digest("hex")
    .slice(0, 16);

  const red = lightRedactRaw(raw);
  const envelope: SpoolEnvelope = {
    id,
    ts,
    seq,
    agent,
    cwd,
    lightRedactions: red.count,
    raw: red.value,
  };

  const baseName = `${String(ts).padStart(15, "0")}-${String(seq).padStart(6, "0")}-${process.pid}-${id}`;
  const tmpPath = path.join(spoolRoot, `${baseName}.tmp`);
  const finalPath = path.join(spoolRoot, `${baseName}.json`);

  fs.writeFileSync(tmpPath, JSON.stringify(envelope), { mode: 0o600 });
  fs.renameSync(tmpPath, finalPath);
  return finalPath;
}
