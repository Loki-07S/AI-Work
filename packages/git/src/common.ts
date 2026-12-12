import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isSensitiveFilePath } from "@aiwork/redact";

export type SnapshotStatusFile = {
  lastSnapshotAt: number | null;
  lastDurationMs: number | null;
  mode: "normal" | "degraded";
  degradedReason?: string | null;
  pending: boolean;
  lastError: string | null;
};

export type GitInfo = {
  installed: boolean;
  version: string | null;
  meetsMinVersion: boolean;
};

const BASE_ENV: Record<string, string | undefined> = {
  ...process.env,
  GIT_OPTIONAL_LOCKS: "0",
  GIT_TERMINAL_PROMPT: "0",
};

export function runGit(
  cwd: string,
  args: string[],
  opts: { env?: Record<string, string | undefined>; input?: string | Buffer; allowNonZero?: boolean } = {}
): { status: number; stdout: string; stderr: string } {
  const res = spawnSync("git", args, {
    cwd,
    env: { ...BASE_ENV, ...(opts.env ?? {}) },
    input: opts.input,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  if (res.error) {
    const err = res.error as NodeJS.ErrnoException;
    if (err.code === "ENOENT") {
      throw new Error("git executable not found in PATH");
    }
    throw res.error;
  }
  const status = res.status ?? 1;
  const stdout = typeof res.stdout === "string" ? res.stdout : "";
  const stderr = typeof res.stderr === "string" ? res.stderr : "";
  if (status !== 0 && !opts.allowNonZero) {
    throw new Error(`git ${args[0]} failed (${status}): ${stderr.trim() || stdout.trim()}`);
  }
  return { status, stdout, stderr };
}

export function runGitBuf(
  cwd: string,
  args: string[],
  opts: { env?: Record<string, string | undefined>; input?: Buffer } = {}
): Buffer {
  return execFileSync("git", args, {
    cwd,
    env: { ...BASE_ENV, ...(opts.env ?? {}) },
    input: opts.input,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
}

let cachedGitInfo: GitInfo | null = null;

export function checkGitInstalled(): GitInfo {
  if (cachedGitInfo) return cachedGitInfo;
  try {
    const res = spawnSync("git", ["--version"], {
      encoding: "utf8",
      env: BASE_ENV,
      windowsHide: true,
    });
    if (res.error || res.status !== 0) {
      return { installed: false, version: null, meetsMinVersion: false };
    }
    const raw = (res.stdout ?? "").trim();
    const m = raw.match(/(\d+)\.(\d+)(?:\.(\d+))?/);
    if (!m) {
      cachedGitInfo = { installed: true, version: raw, meetsMinVersion: false };
      return cachedGitInfo;
    }
    const major = Number(m[1]);
    const minor = Number(m[2]);
    const meetsMinVersion = major > 2 || (major === 2 && minor >= 25);
    cachedGitInfo = {
      installed: true,
      version: `${m[1]}.${m[2]}${m[3] ? `.${m[3]}` : ""}`,
      meetsMinVersion,
    };
    return cachedGitInfo;
  } catch {
    return { installed: false, version: null, meetsMinVersion: false };
  }
}

export function resolveRepoContext(dir: string): {
  repoRoot: string;
  gitDir: string;
  gitCommonDir: string;
} | null {
  try {
    const res = runGit(dir, ["rev-parse", "--show-toplevel", "--git-dir", "--git-common-dir"]);
    const lines = res.stdout.trim().split(/\r?\n/);
    if (lines.length < 3) return null;
    const repoRoot = path.resolve(lines[0].trim());
    const rawGitDir = lines[1].trim();
    const rawCommon = lines[2].trim();
    const gitDir = path.isAbsolute(rawGitDir) ? rawGitDir : path.resolve(dir, rawGitDir);
    const gitCommonDir = path.isAbsolute(rawCommon) ? rawCommon : path.resolve(dir, rawCommon);
    return { repoRoot, gitDir, gitCommonDir };
  } catch (err) {
    if (err instanceof Error && err.message.includes("git executable not found")) {
      throw err;
    }
    return null;
  }
}

export function resolveRepoTopLevel(dir: string): string | null {
  try {
    const res = runGit(dir, ["rev-parse", "--show-toplevel"]);
    return path.resolve(res.stdout.trim());
  } catch {
    return null;
  }
}

export function resolveGitDir(repoRoot: string): string {
  const res = runGit(repoRoot, ["rev-parse", "--git-dir"]);
  const raw = res.stdout.trim();
  return path.isAbsolute(raw) ? raw : path.resolve(repoRoot, raw);
}

export function resolveGitCommonDir(repoRoot: string): string {
  try {
    const res = runGit(repoRoot, ["rev-parse", "--git-common-dir"]);
    const raw = res.stdout.trim();
    return path.isAbsolute(raw) ? raw : path.resolve(repoRoot, raw);
  } catch {
    return resolveGitDir(repoRoot);
  }
}

export function aiworkGitDir(repoRoot: string): string {
  const gitDir = resolveGitDir(repoRoot);
  const dir = path.join(gitDir, "aiwork");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function getHeadCommitOrNull(repoRoot: string): string | null {
  const res = runGit(repoRoot, ["rev-parse", "--verify", "HEAD"], { allowNonZero: true });
  return res.status === 0 ? res.stdout.trim() : null;
}

export function getHeadCommitFast(repoRoot: string, gitDir: string, gitCommonDir: string): string | null {
  try {
    const headRaw = fs.readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
    if (/^[0-9a-f]{40,64}$/i.test(headRaw)) return headRaw;
    if (headRaw.startsWith("ref: ")) {
      const refRel = headRaw.slice(5).trim();
      const refPath = path.join(gitCommonDir, refRel);
      if (fs.existsSync(refPath)) {
        const oid = fs.readFileSync(refPath, "utf8").trim();
        if (/^[0-9a-f]{40,64}$/i.test(oid)) return oid;
      }
      const packedPath = path.join(gitCommonDir, "packed-refs");
      if (fs.existsSync(packedPath)) {
        for (const line of fs.readFileSync(packedPath, "utf8").split(/\r?\n/)) {
          if (!line || line.startsWith("#") || line.startsWith("^")) continue;
          const [oid, ref] = line.split(" ");
          if (ref === refRel && oid) return oid.trim();
        }
      }
      // Empty repo with unborn branch (refs/heads/... doesn't exist yet)
      return null;
    }
  } catch {
    /* fallback to git */
  }
  return getHeadCommitOrNull(repoRoot);
}

export function getCurrentBranch(repoRoot: string): string | null {
  const res = runGit(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"], { allowNonZero: true });
  if (res.status !== 0) return null;
  return res.stdout.trim() || null;
}

export function commitExists(repoRoot: string, commit: string): boolean {
  if (!commit) return false;
  const res = runGit(repoRoot, ["cat-file", "-e", `${commit}^{commit}`], { allowNonZero: true });
  return res.status === 0;
}

export function normalizeRepoPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

export function isExcludedSnapshotPath(relPath: string): boolean {
  const norm = normalizeRepoPath(relPath);
  if (!norm) return true;
  if (norm === ".aiwork" || norm.startsWith(".aiwork/")) return true;
  return isSensitiveFilePath(norm);
}

export function getMaxSnapshotFileBytes(): number {
  const raw = Number(process.env.AIWORK_SNAPSHOT_MAX_FILE_BYTES ?? 5 * 1024 * 1024);
  return Number.isFinite(raw) && raw > 0 ? raw : 5 * 1024 * 1024;
}

export function getSnapshotStatusPath(repoRoot: string): string {
  return path.join(aiworkGitDir(repoRoot), "status.json");
}

export function readSnapshotStatus(repoRoot: string): SnapshotStatusFile {
  try {
    const p = getSnapshotStatusPath(repoRoot);
    if (!fs.existsSync(p)) {
      return {
        lastSnapshotAt: null,
        lastDurationMs: null,
        mode: "normal",
        degradedReason: null,
        pending: false,
        lastError: null,
      };
    }
    const parsed = JSON.parse(fs.readFileSync(p, "utf8")) as Partial<SnapshotStatusFile>;
    return {
      lastSnapshotAt: parsed.lastSnapshotAt ?? null,
      lastDurationMs: parsed.lastDurationMs ?? null,
      mode: parsed.mode === "degraded" ? "degraded" : "normal",
      degradedReason: parsed.degradedReason ?? null,
      pending: Boolean(parsed.pending),
      lastError: parsed.lastError ?? null,
    };
  } catch {
    return {
      lastSnapshotAt: null,
      lastDurationMs: null,
      mode: "normal",
      degradedReason: null,
      pending: false,
      lastError: null,
    };
  }
}

export function writeSnapshotStatus(repoRoot: string, update: Partial<SnapshotStatusFile>): void {
  const cur = readSnapshotStatus(repoRoot);
  const next: SnapshotStatusFile = { ...cur, ...update };
  fs.writeFileSync(getSnapshotStatusPath(repoRoot), JSON.stringify(next, null, 2) + "\n", "utf8");
}

/**
 * Resolve unique git repository roots for a list of touched file paths (falling back to workspaceRoot).
 */
export function resolveGitRootsForPaths(
  workspaceRoot: string,
  touchedPaths: string[] = []
): string[] {
  const roots = new Set<string>();
  for (const raw of touchedPaths) {
    if (!raw) continue;
    const abs = path.isAbsolute(raw) ? raw : path.resolve(workspaceRoot, raw);
    let probe = abs;
    if (!fs.existsSync(probe) || !fs.statSync(probe).isDirectory()) {
      probe = path.dirname(probe);
    }
    while (probe && !fs.existsSync(probe)) {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
    if (probe && fs.existsSync(probe)) {
      const top = resolveRepoTopLevel(probe);
      if (top) roots.add(top);
    }
  }
  if (roots.size === 0) {
    const fallback = resolveRepoTopLevel(workspaceRoot);
    if (fallback) roots.add(fallback);
  }
  return [...roots];
}

export function listMirrorRemotes(repoRoot: string): string[] {
  const res = runGit(repoRoot, ["config", "--get-regexp", "^remote\\..*\\.mirror$"], {
    allowNonZero: true,
  });
  if (res.status !== 0 || !res.stdout.trim()) return [];
  const out: string[] = [];
  for (const line of res.stdout.trim().split(/\r?\n/)) {
    const m = line.match(/^remote\.([^.\s]+)\.mirror\s+true/i);
    if (m) out.push(m[1]);
  }
  return out;
}

export function diffTreesChangedPaths(
  repoRoot: string,
  treeA: string,
  treeB: string
): string[] {
  if (!treeA || !treeB || treeA === treeB) return [];
  const res = runGit(
    repoRoot,
    ["diff-tree", "--no-commit-id", "--name-only", "-r", "-z", treeA, treeB],
    { allowNonZero: true }
  );
  if (res.status !== 0 || !res.stdout) return [];
  return res.stdout
    .split("\0")
    .map((p) => normalizeRepoPath(p))
    .filter(Boolean);
}
