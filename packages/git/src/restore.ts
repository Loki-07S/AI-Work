import fs from "node:fs";
import path from "node:path";
import {
  aiworkGitDir,
  commitExists,
  getHeadCommitOrNull,
  isExcludedSnapshotPath,
  normalizeRepoPath,
  resolveGitDir,
  resolveRepoTopLevel,
  runGit,
} from "./common.js";

export type RestoreMode = "task" | "files" | "all" | "to-branch";

export type OtherAuthorConflict = {
  path: string;
  commit: string;
  author: string;
  subject: string;
};

export type CommitSinceCheckpoint = {
  commit: string;
  author: string;
  subject: string;
  files: string[];
};

export type RestorePreview = {
  repoRoot: string;
  snapshotCommit: string;
  mode: RestoreMode;
  toRestore: string[];
  toDelete: string[];
  leftAlone: string[];
  skipped: string[];
  otherAuthorConflicts: OtherAuthorConflict[];
  commitsSinceBase: CommitSinceCheckpoint[];
  branchName?: string;
};

export type RestoreApplyResult = {
  ok: boolean;
  restored: string[];
  deleted: string[];
  keptTheirs: string[];
  failed: Array<{ path: string; error: string }>;
  verificationMismatches: string[];
};

export function checkRepoSafeForRestore(repoRoot: string): { ok: true } | { ok: false; reason: string } {
  const gitDir = resolveGitDir(repoRoot);
  const blockers: Array<[string, string]> = [
    ["MERGE_HEAD", "merge"],
    ["REBASE_HEAD", "rebase"],
    ["rebase-merge", "rebase"],
    ["rebase-apply", "rebase"],
    ["CHERRY_PICK_HEAD", "cherry-pick"],
    ["REVERT_HEAD", "revert"],
    ["BISECT_LOG", "bisect"],
  ];
  for (const [marker, name] of blockers) {
    if (fs.existsSync(path.join(gitDir, marker))) {
      return {
        ok: false,
        reason: `Refusing restore: a git ${name} is in progress (${marker} exists). Finish or abort it first.`,
      };
    }
  }
  const unmerged = runGit(repoRoot, ["ls-files", "--unmerged"], { allowNonZero: true });
  if (unmerged.status === 0 && unmerged.stdout.trim().length > 0) {
    return {
      ok: false,
      reason: "Refusing restore: index has unresolved merge conflicts.",
    };
  }
  return { ok: true };
}

function listTreeEntries(
  repoRoot: string,
  commit: string
): Map<string, { mode: string; oid: string }> {
  const res = runGit(repoRoot, ["ls-tree", "-r", "-z", commit]);
  const map = new Map<string, { mode: string; oid: string }>();
  if (!res.stdout) return map;
  for (const entry of res.stdout.split("\0")) {
    if (!entry) continue;
    const tab = entry.indexOf("\t");
    if (tab < 0) continue;
    const meta = entry.slice(0, tab).split(" ");
    const mode = meta[0] ?? "100644";
    const oid = meta[2] ?? "";
    const p = normalizeRepoPath(entry.slice(tab + 1));
    if (p) map.set(p, { mode, oid });
  }
  return map;
}

function listCurrentWorktreeFiles(repoRoot: string): Set<string> {
  const res = runGit(
    repoRoot,
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
    { allowNonZero: true }
  );
  const set = new Set<string>();
  if (res.status === 0 && res.stdout) {
    for (const p of res.stdout.split("\0")) {
      if (p) set.add(normalizeRepoPath(p));
    }
  }
  return set;
}

function getCommitsSinceBase(repoRoot: string, baseCommit: string | null): CommitSinceCheckpoint[] {
  const head = getHeadCommitOrNull(repoRoot);
  if (!baseCommit || !head || baseCommit === head || !commitExists(repoRoot, baseCommit)) {
    return [];
  }
  const res = runGit(
    repoRoot,
    ["log", "--name-only", "--format=@@@%h|%an|%ae|%s", `${baseCommit}..HEAD`],
    { allowNonZero: true }
  );
  if (res.status !== 0 || !res.stdout.trim()) return [];
  const commits: CommitSinceCheckpoint[] = [];
  let current: CommitSinceCheckpoint | null = null;
  for (const rawLine of res.stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("@@@")) {
      const [, hash, author, , ...subjParts] = line.slice(3).split("|");
      current = {
        commit: hash ?? "",
        author: author ?? "",
        subject: subjParts.join("|"),
        files: [],
      };
      commits.push(current);
    } else if (current) {
      current.files.push(normalizeRepoPath(line));
    }
  }
  return commits;
}

function getCurrentGitIdentity(repoRoot: string): { email: string; name: string } {
  const emailRes = runGit(repoRoot, ["config", "--get", "user.email"], { allowNonZero: true });
  const nameRes = runGit(repoRoot, ["config", "--get", "user.name"], { allowNonZero: true });
  return {
    email: emailRes.status === 0 ? emailRes.stdout.trim().toLowerCase() : "",
    name: nameRes.status === 0 ? nameRes.stdout.trim().toLowerCase() : "",
  };
}

function findOtherAuthorConflicts(
  repoRoot: string,
  baseCommit: string | null,
  targetPaths: Set<string>
): OtherAuthorConflict[] {
  const head = getHeadCommitOrNull(repoRoot);
  if (!baseCommit || !head || baseCommit === head || !commitExists(repoRoot, baseCommit)) {
    return [];
  }
  const me = getCurrentGitIdentity(repoRoot);
  const res = runGit(
    repoRoot,
    ["log", "--name-only", "--format=@@@%h|%ae|%an|%s", `${baseCommit}..HEAD`],
    { allowNonZero: true }
  );
  if (res.status !== 0 || !res.stdout.trim()) return [];

  const seenPath = new Set<string>();
  const conflicts: OtherAuthorConflict[] = [];
  let cur: { commit: string; email: string; name: string; subject: string } | null = null;

  for (const rawLine of res.stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("@@@")) {
      const [commit, email, name, ...subj] = line.slice(3).split("|");
      cur = {
        commit: commit ?? "",
        email: (email ?? "").toLowerCase(),
        name: name ?? "",
        subject: subj.join("|"),
      };
    } else if (cur) {
      const rel = normalizeRepoPath(line);
      if (!targetPaths.has(rel) || seenPath.has(rel)) continue;
      const isMe =
        (me.email && cur.email === me.email) ||
        (!me.email && me.name && cur.name.toLowerCase() === me.name);
      if (!isMe) {
        seenPath.add(rel);
        conflicts.push({
          path: rel,
          commit: cur.commit,
          author: cur.name || cur.email || "unknown",
          subject: cur.subject,
        });
      }
    }
  }
  return conflicts;
}

export function previewRestore(
  repoPath: string,
  snapshotCommit: string,
  opts: {
    mode: RestoreMode;
    taskTouchedPaths?: string[];
    files?: string[];
    baseHead?: string | null;
    branchName?: string;
  }
): RestorePreview {
  const repoRoot = resolveRepoTopLevel(repoPath);
  if (!repoRoot) throw new Error(`Not a git repository: ${repoPath}`);
  if (!commitExists(repoRoot, snapshotCommit)) {
    throw new Error(`Snapshot commit not found locally: ${snapshotCommit}`);
  }

  if (opts.mode === "to-branch") {
    return {
      repoRoot,
      snapshotCommit,
      mode: "to-branch",
      toRestore: [],
      toDelete: [],
      leftAlone: [],
      skipped: [],
      otherAuthorConflicts: [],
      commitsSinceBase: [],
      branchName: opts.branchName,
    };
  }

  const snapEntries = listTreeEntries(repoRoot, snapshotCommit);
  const workFiles = listCurrentWorktreeFiles(repoRoot);
  const allWorkLower = new Map<string, string>();
  for (const wf of workFiles) allWorkLower.set(wf.toLowerCase(), wf);

  // Use a temporary index to detect real diffs against snapshotCommit (respecting core.autocrlf)
  const workAiDir = aiworkGitDir(repoRoot);
  const tempIndex = path.join(workAiDir, `preview-idx-${process.pid}-${Date.now()}`);
  let diffChanged = new Set<string>();
  try {
    runGit(repoRoot, ["read-tree", snapshotCommit], { env: { GIT_INDEX_FILE: tempIndex } });
    runGit(repoRoot, ["update-index", "-q", "--refresh"], {
      env: { GIT_INDEX_FILE: tempIndex },
      allowNonZero: true,
    });
    const diffRes = runGit(
      repoRoot,
      ["diff-files", "--name-only", "-z"],
      { env: { GIT_INDEX_FILE: tempIndex }, allowNonZero: true }
    );
    if (diffRes.stdout) {
      for (const p of diffRes.stdout.split("\0")) {
        if (p) diffChanged.add(normalizeRepoPath(p));
      }
    }
  } finally {
    try {
      fs.unlinkSync(tempIndex);
    } catch {
      /* ignore */
    }
  }

  const scopeSet = new Set<string>();
  if (opts.mode === "files") {
    for (const f of opts.files ?? []) scopeSet.add(normalizeRepoPath(f));
  } else if (opts.mode === "task") {
    for (const f of opts.taskTouchedPaths ?? []) scopeSet.add(normalizeRepoPath(f));
  }

  const toRestore: string[] = [];
  const toDelete: string[] = [];
  const leftAlone: string[] = [];
  const skipped: string[] = [];

  // 1. Check files in snapshot
  for (const [p, meta] of snapEntries.entries()) {
    if (meta.mode === "160000" || isExcludedSnapshotPath(p)) {
      skipped.push(p);
      continue;
    }
    const inScope = opts.mode === "all" || scopeSet.has(p);
    const existsOnDisk = fs.existsSync(path.join(repoRoot, p));
    const caseMismatch = allWorkLower.has(p.toLowerCase()) && !workFiles.has(p);
    const needsRestore = !existsOnDisk || diffChanged.has(p) || caseMismatch;

    if (inScope) {
      if (needsRestore) toRestore.push(p);
    } else if (needsRestore) {
      leftAlone.push(p);
    }
  }

  // 2. Check working tree files not in snapshot (potential deletions)
  const snapLower = new Map<string, string>();
  for (const p of snapEntries.keys()) snapLower.set(p.toLowerCase(), p);

  for (const wf of workFiles) {
    if (snapEntries.has(wf)) continue;
    if (isExcludedSnapshotPath(wf)) {
      skipped.push(wf);
      continue;
    }
    // Check if it's a case-only rename target where the old casing is in snapEntries
    const inScope = opts.mode === "all" || scopeSet.has(wf) || snapLower.has(wf.toLowerCase());
    if (inScope) {
      toDelete.push(wf);
    } else {
      leftAlone.push(wf);
    }
  }

  const targetPaths = new Set([...toRestore, ...toDelete]);
  const otherAuthorConflicts =
    opts.mode === "task"
      ? findOtherAuthorConflicts(repoRoot, opts.baseHead ?? null, targetPaths)
      : [];
  const commitsSinceBase =
    opts.mode === "all" ? getCommitsSinceBase(repoRoot, opts.baseHead ?? null) : [];

  return {
    repoRoot,
    snapshotCommit,
    mode: opts.mode,
    toRestore: [...new Set(toRestore)].sort(),
    toDelete: [...new Set(toDelete)].sort(),
    leftAlone: [...new Set(leftAlone)].sort(),
    skipped: [...new Set(skipped)].sort(),
    otherAuthorConflicts,
    commitsSinceBase,
  };
}

export function applyRestore(
  preview: RestorePreview,
  opts: { keepTheirsPaths?: Set<string> } = {}
): RestoreApplyResult {
  const safe = checkRepoSafeForRestore(preview.repoRoot);
  if (!safe.ok) {
    throw new Error(safe.reason);
  }

  if (preview.mode === "to-branch") {
    if (!preview.branchName) throw new Error("Branch name is required for --to-branch");
    runGit(preview.repoRoot, ["branch", preview.branchName, preview.snapshotCommit]);
    return {
      ok: true,
      restored: [],
      deleted: [],
      keptTheirs: [],
      failed: [],
      verificationMismatches: [],
    };
  }

  const keepTheirs = opts.keepTheirsPaths ?? new Set<string>();
  const keptTheirs: string[] = [];
  const toDelete = preview.toDelete.filter((p) => {
    if (keepTheirs.has(p)) {
      keptTheirs.push(p);
      return false;
    }
    return true;
  });
  const toRestore = preview.toRestore.filter((p) => {
    if (keepTheirs.has(p)) {
      keptTheirs.push(p);
      return false;
    }
    return true;
  });

  const deleted: string[] = [];
  const restored: string[] = [];
  const failed: Array<{ path: string; error: string }> = [];

  // 1. Delete previewed paths first (handles case-only renames cleanly on Windows)
  for (const rel of toDelete) {
    const abs = path.join(preview.repoRoot, rel);
    try {
      if (fs.existsSync(abs)) {
        fs.unlinkSync(abs);
      }
      deleted.push(rel);
    } catch (err) {
      failed.push({ path: rel, error: err instanceof Error ? err.message : String(err) });
    }
  }

  // 2. Checkout selected paths via temporary index (never touches user's .git/index or HEAD)
  const workAiDir = aiworkGitDir(preview.repoRoot);
  const tempIndex = path.join(workAiDir, `restore-idx-${process.pid}-${Date.now()}`);
  const idxEnv = { GIT_INDEX_FILE: tempIndex };
  const verificationMismatches: string[] = [];

  try {
    runGit(preview.repoRoot, ["read-tree", preview.snapshotCommit], { env: idxEnv });

    if (toRestore.length > 0) {
      // Try batch checkout-index first; if a file is locked on Windows, fall back per-file
      const batch = runGit(
        preview.repoRoot,
        ["checkout-index", "-f", "-z", "--stdin"],
        {
          env: idxEnv,
          input: Buffer.from(toRestore.join("\0") + "\0", "utf8"),
          allowNonZero: true,
        }
      );
      if (batch.status === 0) {
        restored.push(...toRestore);
      } else {
        for (const rel of toRestore) {
          const single = runGit(
            preview.repoRoot,
            ["checkout-index", "-f", "--", rel],
            { env: idxEnv, allowNonZero: true }
          );
          if (single.status === 0) {
            restored.push(rel);
          } else {
            failed.push({
              path: rel,
              error: single.stderr.trim() || single.stdout.trim() || "checkout-index failed",
            });
          }
        }
      }
    }

    // 3. Verify every restored path with `git diff --quiet <snapshot> -- <paths>` using temp index
    if (restored.length > 0) {
      const verify = runGit(
        preview.repoRoot,
        ["diff", "--quiet", preview.snapshotCommit, "--", ...restored],
        { env: idxEnv, allowNonZero: true }
      );
      if (verify.status !== 0) {
        const names = runGit(
          preview.repoRoot,
          ["diff", "--name-only", "-z", preview.snapshotCommit, "--", ...restored],
          { env: idxEnv, allowNonZero: true }
        );
        for (const p of names.stdout.split("\0")) {
          if (p) verificationMismatches.push(normalizeRepoPath(p));
        }
      }
    }

    for (const rel of deleted) {
      // Skip if it was a case-only rename target recreated in `restored`
      const recreated = restored.some((r) => r.toLowerCase() === rel.toLowerCase());
      if (!recreated && fs.existsSync(path.join(preview.repoRoot, rel))) {
        verificationMismatches.push(rel);
      }
    }
  } finally {
    try {
      fs.unlinkSync(tempIndex);
    } catch {
      /* ignore */
    }
  }

  return {
    ok: failed.length === 0 && verificationMismatches.length === 0,
    restored,
    deleted,
    keptTheirs: [...new Set(keptTheirs)],
    failed,
    verificationMismatches,
  };
}

export function diffSnapshot(
  repoPath: string,
  commitA: string,
  commitB?: string | null,
  opts: { stat?: boolean } = {}
): string {
  const repoRoot = resolveRepoTopLevel(repoPath);
  if (!repoRoot) throw new Error(`Not a git repository: ${repoPath}`);
  if (!commitExists(repoRoot, commitA)) {
    throw new Error(`Snapshot commit not found locally: ${commitA}`);
  }
  if (commitB && !commitExists(repoRoot, commitB)) {
    throw new Error(`Snapshot commit not found locally: ${commitB}`);
  }

  const args = ["diff"];
  if (opts.stat) args.push("--stat");
  args.push(commitA);
  if (commitB) {
    args.push(commitB);
  } else {
    args.push("--", ".", ":(exclude).aiwork");
  }
  const res = runGit(repoRoot, args, { allowNonZero: true });
  return res.stdout;
}
