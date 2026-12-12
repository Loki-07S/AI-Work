import fs from "node:fs";
import path from "node:path";
import {
  aiworkGitDir,
  getCurrentBranch,
  getHeadCommitFast,
  getMaxSnapshotFileBytes,
  isExcludedSnapshotPath,
  normalizeRepoPath,
  readSnapshotStatus,
  resolveRepoContext,
  runGit,
  writeSnapshotStatus,
} from "./common.js";

export type SnapshotTrigger =
  | "manual"
  | "commit"
  | "turn_start"
  | "turn_end"
  | "tests_passed"
  | "pre_restore";

export type SkippedSnapshotFile = {
  path: string;
  reason: "oversized" | "sensitive" | "unreadable";
  size?: number;
};

export type SnapshotStats = {
  added: string[];
  modified: string[];
  deleted: string[];
  totalChanged: number;
};

export type SnapshotResult = {
  repoRoot: string;
  commit: string;
  tree: string;
  ref: string;
  seq: number;
  baseHead: string | null;
  branch: string | null;
  stats: SnapshotStats;
  skipped: SkippedSnapshotFile[];
  durationMs: number;
  degraded: boolean;
};

export type SnapshotOptions = {
  projectId: string;
  taskId: string;
  runId?: string | null;
  trigger: SnapshotTrigger;
  label?: string | null;
  prevTree?: string | null;
  prevSnapshotCommit?: string | null;
  maxBytes?: number;
};

const LOCK_STALE_MS = 60_000;
const DEGRADE_DURATION_MS = 10_000;
const DEGRADE_FILE_COUNT = 50_000;

function isPidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
}

function acquireLock(lockPath: string): boolean {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      try {
        fs.writeFileSync(
          fd,
          JSON.stringify({ pid: process.pid, startedAt: Date.now() }),
          "utf8"
        );
      } finally {
        fs.closeSync(fd);
      }
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "EEXIST") throw err;
      try {
        const raw = JSON.parse(fs.readFileSync(lockPath, "utf8")) as {
          pid?: number;
          startedAt?: number;
        };
        const stale =
          !raw.startedAt ||
          Date.now() - raw.startedAt > LOCK_STALE_MS ||
          !isPidAlive(Number(raw.pid));
        if (stale) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        try {
          fs.unlinkSync(lockPath);
          continue;
        } catch {
          /* ignore */
        }
      }
      return false;
    }
  }
  return false;
}

function releaseLock(lockPath: string): void {
  try {
    fs.unlinkSync(lockPath);
  } catch {
    /* ignore */
  }
}

function nextSnapshotSeq(repoRoot: string, projectId: string, taskId: string): number {
  const prefix = `refs/aiwork/snapshots/${projectId}/${taskId}/`;
  const res = runGit(repoRoot, ["for-each-ref", "--format=%(refname)", prefix], {
    allowNonZero: true,
  });
  let maxSeq = 0;
  if (res.status === 0 && res.stdout.trim()) {
    for (const line of res.stdout.trim().split(/\r?\n/)) {
      const tail = line.slice(prefix.length);
      const n = Number(tail);
      if (Number.isFinite(n) && n > maxSeq) maxSeq = n;
    }
  }
  return maxSeq + 1;
}

function computeStats(
  repoRoot: string,
  prevCommitOrTree: string | null,
  newTree: string
): SnapshotStats {
  const added: string[] = [];
  const modified: string[] = [];
  const deleted: string[] = [];

  if (!prevCommitOrTree) {
    const res = runGit(repoRoot, ["ls-tree", "-r", "--name-only", "-z", newTree], {
      allowNonZero: true,
    });
    if (res.status === 0 && res.stdout) {
      for (const p of res.stdout.split("\0")) {
        if (p) added.push(p);
      }
    }
  } else {
    const res = runGit(
      repoRoot,
      ["diff-tree", "--no-commit-id", "--name-status", "-r", "-z", prevCommitOrTree, newTree],
      { allowNonZero: true }
    );
    if (res.status === 0 && res.stdout) {
      const tokens = res.stdout.split("\0").filter((t) => t.length > 0);
      for (let i = 0; i < tokens.length; i += 2) {
        const st = tokens[i];
        const p = tokens[i + 1];
        if (!p) continue;
        if (st.startsWith("A")) added.push(p);
        else if (st.startsWith("D")) deleted.push(p);
        else modified.push(p);
      }
    }
  }

  return {
    added,
    modified,
    deleted,
    totalChanged: added.length + modified.length + deleted.length,
  };
}

function snapshotOnce(
  repoRoot: string,
  gitDir: string,
  gitCommonDir: string,
  opts: SnapshotOptions
): SnapshotResult | null {
  const startedAt = Date.now();
  const workAiDir = path.join(gitDir, "aiwork");
  fs.mkdirSync(workAiDir, { recursive: true });
  const privateIndex = path.join(workAiDir, "index");
  const baseHeadFile = path.join(workAiDir, "base_head");
  const idxEnv = { GIT_INDEX_FILE: privateIndex };

  const baseHead = getHeadCommitFast(repoRoot, gitDir, gitCommonDir);
  const maxBytes = opts.maxBytes ?? getMaxSnapshotFileBytes();

  // Reuse private index when it exists and HEAD hasn't changed (keeps git stat cache warm!)
  const prevBaseHead = fs.existsSync(baseHeadFile)
    ? fs.readFileSync(baseHeadFile, "utf8").trim()
    : null;
  const headKey = baseHead ?? "EMPTY";
  if (!fs.existsSync(privateIndex) || prevBaseHead !== headKey) {
    if (baseHead) {
      runGit(repoRoot, ["read-tree", baseHead], { env: idxEnv });
    } else {
      runGit(repoRoot, ["read-tree", "--empty"], { env: idxEnv });
    }
    fs.writeFileSync(baseHeadFile, headKey, "utf8");
  }

  // Single ls-files call returns both staged entries (with <tab>) and untracked files (no <tab>)
  const lsRes = runGit(
    repoRoot,
    ["ls-files", "--stage", "--others", "--exclude-standard", "-z"],
    { env: idxEnv, allowNonZero: true }
  );
  const submodules = new Set<string>();
  const candidatePaths = new Set<string>();
  const cachedToRemove: string[] = [];

  if (lsRes.status === 0 && lsRes.stdout) {
    for (const entry of lsRes.stdout.split("\0")) {
      if (!entry) continue;
      const tab = entry.indexOf("\t");
      if (tab >= 0) {
        const meta = entry.slice(0, tab);
        const rel = normalizeRepoPath(entry.slice(tab + 1));
        if (!rel) continue;
        if (meta.startsWith("160000 ")) {
          submodules.add(rel);
          continue;
        }
        if (isExcludedSnapshotPath(rel)) {
          cachedToRemove.push(rel);
          continue;
        }
        candidatePaths.add(rel);
      } else {
        const rel = normalizeRepoPath(entry);
        if (rel) candidatePaths.add(rel);
      }
    }
  }

  const skipped: SkippedSnapshotFile[] = [];
  const toStage: string[] = [];
  const toRemove = new Set<string>(cachedToRemove);

  for (const rel of candidatePaths) {
    if (submodules.has(rel)) continue;
    let insideSubmodule = false;
    for (const sub of submodules) {
      if (rel.startsWith(`${sub}/`)) {
        insideSubmodule = true;
        break;
      }
    }
    if (insideSubmodule) continue;

    if (isExcludedSnapshotPath(rel)) {
      toRemove.add(rel);
      continue;
    }

    const fullPath = path.join(repoRoot, rel);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(fullPath);
    } catch {
      toRemove.add(rel);
      continue;
    }

    if (st.isDirectory()) continue;

    if (st.isFile() && st.size > maxBytes) {
      skipped.push({ path: rel, reason: "oversized", size: st.size });
      toRemove.add(rel);
      continue;
    }

    toStage.push(rel);
  }

  if (toRemove.size > 0) {
    runGit(repoRoot, ["update-index", "--force-remove", "-z", "--stdin"], {
      env: idxEnv,
      input: Buffer.from([...toRemove].join("\0") + "\0", "utf8"),
    });
  }

  if (toStage.length > 0) {
    runGit(repoRoot, ["add", "--pathspec-from-file=-", "--pathspec-file-nul", "--"], {
      env: idxEnv,
      input: Buffer.from(toStage.join("\0") + "\0", "utf8"),
    });
  }

  const tree = runGit(repoRoot, ["write-tree"], { env: idxEnv }).stdout.trim();
  if (opts.prevTree && tree === opts.prevTree) {
    const durationMs = Date.now() - startedAt;
    const degraded = durationMs > DEGRADE_DURATION_MS || candidatePaths.size > DEGRADE_FILE_COUNT;
    writeSnapshotStatus(repoRoot, {
      lastSnapshotAt: Date.now(),
      lastDurationMs: durationMs,
      mode: degraded ? "degraded" : "normal",
      degradedReason: degraded ? `duration=${durationMs}ms files=${candidatePaths.size}` : null,
      lastError: null,
    });
    return null;
  }

  const branch = getCurrentBranch(repoRoot);
  const seq = nextSnapshotSeq(repoRoot, opts.projectId, opts.taskId);
  const ref = `refs/aiwork/snapshots/${opts.projectId}/${opts.taskId}/${seq}`;
  const msg = [
    `aiwork snapshot (${opts.trigger})`,
    `task: ${opts.taskId}`,
    opts.runId ? `run: ${opts.runId}` : null,
    opts.label ? `label: ${opts.label}` : null,
  ]
    .filter(Boolean)
    .join("\n");

  const commitArgs = ["commit-tree", tree];
  if (baseHead) commitArgs.push("-p", baseHead);
  commitArgs.push("-m", msg);

  const commit = runGit(repoRoot, commitArgs, {
    env: {
      ...idxEnv,
      GIT_AUTHOR_NAME: "AIWork Snapshot",
      GIT_AUTHOR_EMAIL: "snapshot@aiwork.local",
      GIT_COMMITTER_NAME: "AIWork Snapshot",
      GIT_COMMITTER_EMAIL: "snapshot@aiwork.local",
    },
  }).stdout.trim();

  runGit(repoRoot, ["update-ref", ref, commit]);

  const stats = computeStats(
    repoRoot,
    opts.prevSnapshotCommit ?? baseHead ?? null,
    tree
  );
  const durationMs = Date.now() - startedAt;
  const degraded = durationMs > DEGRADE_DURATION_MS || candidatePaths.size > DEGRADE_FILE_COUNT;

  writeSnapshotStatus(repoRoot, {
    lastSnapshotAt: Date.now(),
    lastDurationMs: durationMs,
    mode: degraded ? "degraded" : "normal",
    degradedReason: degraded ? `duration=${durationMs}ms files=${candidatePaths.size}` : null,
    lastError: null,
  });

  return {
    repoRoot,
    commit,
    tree,
    ref,
    seq,
    baseHead,
    branch,
    stats,
    skipped,
    durationMs,
    degraded,
  };
}

export function snapshotWorkingTree(
  repoPath: string,
  opts: SnapshotOptions
): SnapshotResult | null {
  const ctx = resolveRepoContext(repoPath);
  if (!ctx) {
    throw new Error(`Not a git repository: ${repoPath}`);
  }
  const { repoRoot, gitDir, gitCommonDir } = ctx;

  const workAiDir = path.join(gitDir, "aiwork");
  fs.mkdirSync(workAiDir, { recursive: true });
  const lockPath = path.join(workAiDir, "snapshot.lock");

  if (!acquireLock(lockPath)) {
    writeSnapshotStatus(repoRoot, { pending: true });
    return null;
  }

  try {
    let result = snapshotOnce(repoRoot, gitDir, gitCommonDir, opts);
    // Coalesce at most one follow-up if a concurrent request arrived while running
    const st = readSnapshotStatus(repoRoot);
    if (st.pending) {
      writeSnapshotStatus(repoRoot, { pending: false });
      const followUp = snapshotOnce(repoRoot, gitDir, gitCommonDir, {
        ...opts,
        prevTree: result?.tree ?? opts.prevTree,
        prevSnapshotCommit: result?.commit ?? opts.prevSnapshotCommit,
      });
      if (followUp) result = followUp;
    }
    return result;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    try {
      writeSnapshotStatus(repoRoot, { pending: false, lastError: msg });
    } catch {
      /* ignore */
    }
    throw err;
  } finally {
    releaseLock(lockPath);
  }
}

export function listSnapshotRefs(repoRoot: string): Array<{ ref: string; commit: string }> {
  const res = runGit(
    repoRoot,
    ["for-each-ref", "--format=%(refname)%09%(objectname)", "refs/aiwork/snapshots/"],
    { allowNonZero: true }
  );
  if (res.status !== 0 || !res.stdout.trim()) return [];
  const out: Array<{ ref: string; commit: string }> = [];
  for (const line of res.stdout.trim().split(/\r?\n/)) {
    const [ref, commit] = line.split("\t");
    if (ref && commit) out.push({ ref, commit });
  }
  return out;
}

export function approxSnapshotsSizeBytes(repoRoot: string): number {
  const workAiDir = aiworkGitDir(repoRoot);
  let total = 0;
  try {
    for (const f of fs.readdirSync(workAiDir)) {
      const st = fs.statSync(path.join(workAiDir, f));
      if (st.isFile()) total += st.size;
    }
  } catch {
    /* ignore */
  }
  const res = runGit(
    repoRoot,
    ["rev-list", "--objects", "--disk-usage", "refs/aiwork/snapshots/"],
    { allowNonZero: true }
  );
  if (res.status === 0 && res.stdout.trim()) {
    const bytes = Number(res.stdout.trim());
    if (Number.isFinite(bytes)) total += bytes;
  }
  return total;
}
