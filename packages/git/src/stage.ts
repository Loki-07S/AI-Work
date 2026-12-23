import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type AttributionOwner,
  type FileAttribution,
  type HunkAttribution,
  type RepoAttributionResult,
} from "./attribution.js";
import { runGit } from "./common.js";

const EMPTY_TREE_OID = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

export type StageSelectionOptions = {
  taskId: string;
  files?: string[];
  withDeps?: boolean;
  includeAmbiguous?: boolean;
  includeOutside?: boolean;
  forceIndex?: boolean;
  selectedHunkIds?: Set<string>;
};

export function computeStableHunkId(hunk: HunkAttribution): string {
  const h = createHash("sha256");
  h.update(`${hunk.path}\0${hunk.oldStart},${hunk.oldCount}\0${hunk.newStart},${hunk.newCount}\0`);
  for (const l of hunk.lines) {
    h.update(`${l.kind}:${l.text}\n`);
  }
  return h.digest("hex").slice(0, 16);
}

export type ExistingStagedConflict = {
  path: string;
  diff: string;
};

export type SkippedItem = {
  path: string;
  reason: "ambiguous" | "outside_agent" | "entangled_dependency" | "not_selected" | "submodule" | "unselected_file";
  detail: string;
  linesCount: number;
};

export type StagedFilePlan = {
  path: string;
  oldPath?: string;
  mode: string;
  action: "upsert" | "delete";
  blobContent?: Buffer; // for text/symlink; null for binary file read from disk
  readFromWorktree?: boolean;
  addedLines: number;
  removedLines: number;
  hunksCount: number;
  dependedTasks: string[];
  ambiguousLinesPreview: string[];
};

export type StagePreview = {
  repoRoot: string;
  gitDir: string;
  headTree: string;
  taskId: string;
  selectedFiles: StagedFilePlan[];
  skipped: SkippedItem[];
  ambiguousIncluded: Array<{ path: string; lines: string[] }>;
  existingStagedConflicts: ExistingStagedConflict[];
  totalAddedLines: number;
  totalRemovedLines: number;
  totalHunks: number;
};

export type StagingSessionInput = {
  id: string;
  taskId: string;
  state: "prepared" | "committed" | "undone" | "failed";
  filesJson: string;
  hunkCount: number;
  backupPath: string;
  originalIndexSha256: string;
  resultingIndexSha256: string;
  indexTreeHash: string;
};

export type StageTestHooks = {
  onAfterBlobWrite?: () => void;
  onAfterPreparedPersist?: () => void;
  onAfterSwapBeforeCommit?: () => void;
  injectVerificationMismatch?: boolean;
  onUndoBeforeSwap?: () => void;
  onUndoAfterSwapBeforeMark?: () => void;
};

export type StageApplyResult = {
  sessionId: string;
  indexTreeHash: string;
  originalIndexSha256: string;
  resultingIndexSha256: string;
  backupPath: string;
  stagedFiles: string[];
  hunkCount: number;
};

export type UndoResult = {
  sessionId: string;
  alreadyUndone: boolean;
  restoredSha256: string;
};

function sha256Buffer(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function sha256FileOrEmpty(filePath: string): string {
  if (!fs.existsSync(filePath)) return sha256Buffer(Buffer.alloc(0));
  return sha256Buffer(fs.readFileSync(filePath));
}

export function resolveGitDirs(repoRoot: string): { gitDir: string; commonDir: string } {
  const gRes = runGit(repoRoot, ["--no-optional-locks", "rev-parse", "--git-dir"]);
  const cRes = runGit(repoRoot, ["--no-optional-locks", "rev-parse", "--git-common-dir"]);
  const rawGitDir = gRes.stdout.trim();
  const rawCommonDir = cRes.stdout.trim();
  return {
    gitDir: path.isAbsolute(rawGitDir) ? rawGitDir : path.resolve(repoRoot, rawGitDir),
    commonDir: path.isAbsolute(rawCommonDir) ? rawCommonDir : path.resolve(repoRoot, rawCommonDir),
  };
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

type HeldLock = {
  lockPath: string;
  metaPath: string;
  fd: number | null;
  released: boolean;
};

function acquireExclusiveIndexLock(gitDir: string, sessionId: string): HeldLock {
  const lockPath = path.join(gitDir, "index.lock");
  const aiworkGitDir = path.join(gitDir, "aiwork");
  const metaPath = path.join(aiworkGitDir, "stage-lock.json");
  fs.mkdirSync(aiworkGitDir, { recursive: true });

  let fd: number;
  try {
    fd = fs.openSync(
      lockPath,
      fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR,
      0o600
    );
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === "EEXIST") {
      if (fs.existsSync(metaPath)) {
        try {
          const meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as {
            pid: number;
            hostname: string;
            startedAt: number;
          };
          const sameHost = meta.hostname === os.hostname();
          const alive = sameHost && isPidAlive(meta.pid);
          if (alive) {
            throw new Error(
              `Another AIWork staging operation is active (PID ${meta.pid}). Wait for it to finish.`
            );
          }
          throw new Error(
            `Stale AIWork lock detected (${lockPath}, PID ${meta.pid} from ${new Date(meta.startedAt).toISOString()}). ` +
              `Verify no git/aiwork process is running, then remove index.lock and ${metaPath} manually.`
          );
        } catch (parseErr) {
          if (parseErr instanceof Error && (parseErr.message.includes("AIWork") || parseErr.message.includes("Stale"))) {
            throw parseErr;
          }
        }
      }
      throw new Error(
        `Git index is locked (${lockPath}). Another git process may be running; verify no git process is active before removing index.lock.`
      );
    }
    throw err;
  }

  fs.writeFileSync(
    metaPath,
    JSON.stringify({ pid: process.pid, hostname: os.hostname(), startedAt: Date.now(), sessionId }),
    "utf8"
  );

  return { lockPath, metaPath, fd, released: false };
}

function releaseHeldLock(lock: HeldLock): void {
  if (lock.released) return;
  lock.released = true;
  if (lock.fd !== null) {
    try {
      fs.closeSync(lock.fd);
    } catch {
      /* ignore */
    }
    lock.fd = null;
  }
  try {
    if (fs.existsSync(lock.lockPath)) fs.unlinkSync(lock.lockPath);
  } catch {
    /* ignore */
  }
  try {
    if (fs.existsSync(lock.metaPath)) fs.unlinkSync(lock.metaPath);
  } catch {
    /* ignore */
  }
}

function checkRepoSafeForStaging(repoRoot: string, gitDir: string, targetPaths: string[]): void {
  // 1. Split index check
  const splitRes = runGit(repoRoot, ["--no-optional-locks", "config", "--bool", "core.splitIndex"], {
    allowNonZero: true,
  });
  if (splitRes.status === 0 && splitRes.stdout.trim() === "true") {
    throw new Error("Split-index repositories (core.splitIndex=true) are not supported for safe staging.");
  }
  if (fs.existsSync(gitDir)) {
    for (const f of fs.readdirSync(gitDir)) {
      if (f.startsWith("sharedindex.")) {
        throw new Error("Split-index repository detected (sharedindex.*). Refusing to modify index.");
      }
    }
  }

  // 2. Unmerged entries check
  const unmerged = runGit(repoRoot, ["--no-optional-locks", "ls-files", "--unmerged", "-z"], {
    allowNonZero: true,
  });
  if (unmerged.status === 0 && unmerged.stdout.length > 0) {
    throw new Error("Index contains unmerged/conflict entries. Resolve conflicts before staging.");
  }

  // 3. Sparse-checkout skip-worktree check on target paths
  const sparseCfg = runGit(repoRoot, ["--no-optional-locks", "config", "--bool", "core.sparseCheckout"], {
    allowNonZero: true,
  });
  if (sparseCfg.status === 0 && sparseCfg.stdout.trim() === "true" && targetPaths.length > 0) {
    const lsV = runGit(repoRoot, ["--no-optional-locks", "ls-files", "-v", "-z", "--", ...targetPaths], {
      allowNonZero: true,
    });
    if (lsV.status === 0 && lsV.stdout) {
      for (const entry of lsV.stdout.split("\0")) {
        if (entry.startsWith("S ")) {
          throw new Error(
            `Sparse-checkout skip-worktree entry detected (${entry.slice(2)}). Refusing to stage sparse path.`
          );
        }
      }
    }
  }
}

function getHeadTree(repoRoot: string): string {
  const res = runGit(repoRoot, ["--no-optional-locks", "rev-parse", "--verify", "HEAD^{tree}"], {
    allowNonZero: true,
  });
  return res.status === 0 ? res.stdout.trim() : EMPTY_TREE_OID;
}

function detectPreExistingStagedChanges(
  repoRoot: string,
  headTree: string,
  targetPaths: string[]
): Map<string, string> {
  const conflicts = new Map<string, string>();
  if (targetPaths.length === 0) return conflicts;

  const stagedRaw = runGit(
    repoRoot,
    ["--no-optional-locks", "diff", "--cached", "--raw", "-M", "-z", headTree, "--", ...targetPaths],
    { allowNonZero: true }
  );
  if (stagedRaw.status === 0 && stagedRaw.stdout) {
    const tokens = stagedRaw.stdout.split("\0");
    let i = 0;
    while (i < tokens.length) {
      const meta = tokens[i++];
      if (!meta || !meta.startsWith(":")) continue;
      const parts = meta.slice(1).split(" ");
      const status = parts[4] ?? "M";
      const p1 = tokens[i++] ?? "";
      const p2 = status.startsWith("R") || status.startsWith("C") ? tokens[i++] ?? "" : undefined;
      const p = p2 ?? p1;
      if (!p) continue;
      const diffRes = runGit(
        repoRoot,
        ["--no-optional-locks", "diff", "--cached", "--no-ext-diff", "-U0", headTree, "--", p],
        { allowNonZero: true }
      );
      conflicts.set(p, diffRes.stdout.trim() || "(staged change)");
    }
  }

  // Also check intent-to-add entries via porcelain v1
  const porRes = runGit(repoRoot, ["--no-optional-locks", "status", "--porcelain=v1", "-z"], {
    allowNonZero: true,
  });
  if (porRes.status === 0 && porRes.stdout) {
    const targetSet = new Set(targetPaths);
    for (const line of porRes.stdout.split("\0")) {
      if (!line || line.length < 4) continue;
      const x = line[0];
      const y = line[1];
      const p = line.slice(3);
      if (targetSet.has(p) && x === " " && y === "A") {
        // Intent-to-add entry: treat as existing index entry if not already in conflicts
        if (!conflicts.has(p)) {
          conflicts.set(p, "(intent-to-add entry in index)");
        }
      }
    }
  }

  return conflicts;
}

function getIndexEntriesMap(
  repoRoot: string,
  indexFile?: string
): Map<string, { mode: string; oid: string }> {
  const res = runGit(repoRoot, ["--no-optional-locks", "ls-files", "--stage", "-z"], {
    env: indexFile ? { GIT_INDEX_FILE: indexFile } : undefined,
    allowNonZero: true,
  });
  const map = new Map<string, { mode: string; oid: string }>();
  if (res.status !== 0 || !res.stdout) return map;
  for (const entry of res.stdout.split("\0")) {
    if (!entry) continue;
    const tabIdx = entry.indexOf("\t");
    if (tabIdx < 0) continue;
    const meta = entry.slice(0, tabIdx).split(" ");
    const p = entry.slice(tabIdx + 1);
    if (meta.length >= 2 && p) {
      map.set(p, { mode: meta[0], oid: meta[1] });
    }
  }
  return map;
}

function readHeadLinesForBlob(
  repoRoot: string,
  headTree: string,
  relPath: string
): { lines: string[]; trailingNewline: boolean; existsInHead: boolean } {
  if (headTree === EMPTY_TREE_OID) return { lines: [], trailingNewline: true, existsInHead: false };
  const res = runGit(repoRoot, ["--no-optional-locks", "show", `${headTree}:${relPath}`], {
    allowNonZero: true,
  });
  if (res.status !== 0) return { lines: [], trailingNewline: true, existsInHead: false };
  const normalized = res.stdout.replace(/\r\n/g, "\n");
  const trailingNewline = normalized.endsWith("\n");
  const lines = normalized.split("\n");
  if (trailingNewline) lines.pop();
  return { lines, trailingNewline, existsInHead: true };
}

function shouldSelectOwner(
  owner: AttributionOwner,
  taskId: string,
  opts: StageSelectionOptions
): boolean {
  if (owner.kind === "task") return owner.taskId === taskId;
  if (owner.kind === "ambiguous") return Boolean(opts.includeAmbiguous);
  if (owner.kind === "outside_agent") return Boolean(opts.includeOutside);
  return false;
}

function buildStagedFilePlan(
  repoRoot: string,
  headTree: string,
  file: FileAttribution,
  opts: StageSelectionOptions
): { plan: StagedFilePlan | null; skipped: SkippedItem[]; ambiguousLines: string[] } {
  const skipped: SkippedItem[] = [];
  const ambiguousLines: string[] = [];

  if (file.isSubmodule) {
    skipped.push({
      path: file.path,
      reason: "submodule",
      detail: "Submodule entries are skipped",
      linesCount: 0,
    });
    return { plan: null, skipped, ambiguousLines };
  }

  // Whole-file entries (binary, symlink, >5MB)
  if (file.wholeFileOwner) {
    const o = file.wholeFileOwner;
    if (o.kind === "ambiguous" && !opts.includeAmbiguous) {
      skipped.push({
        path: file.path,
        reason: "ambiguous",
        detail: `Touched by multiple tasks (${o.candidates.join(", ")})`,
        linesCount: 1,
      });
      return { plan: null, skipped, ambiguousLines };
    }
    if (o.kind === "outside_agent" && !opts.includeOutside) {
      skipped.push({
        path: file.path,
        reason: "outside_agent",
        detail: "Modified outside agent",
        linesCount: 1,
      });
      return { plan: null, skipped, ambiguousLines };
    }
    if (o.kind === "task" && o.taskId !== opts.taskId) {
      skipped.push({
        path: file.path,
        reason: "not_selected",
        detail: `Owned by task ${o.taskId.slice(0, 10)}`,
        linesCount: 1,
      });
      return { plan: null, skipped, ambiguousLines };
    }
    if (o.kind === "ambiguous") {
      ambiguousLines.push(`(whole file: ${file.changeKind})`);
    }
    if (file.changeKind === "deleted") {
      return {
        plan: {
          path: file.path,
          oldPath: file.oldPath,
          mode: "000000",
          action: "delete",
          addedLines: 0,
          removedLines: 1,
          hunksCount: 1,
          dependedTasks: [],
          ambiguousLinesPreview: ambiguousLines,
        },
        skipped,
        ambiguousLines,
      };
    }
    const mode = file.isSymlink ? "120000" : file.newMode ?? file.oldMode ?? "100644";
    if (file.isSymlink) {
      const target = fs.readlinkSync(path.join(repoRoot, file.path));
      return {
        plan: {
          path: file.path,
          oldPath: file.oldPath,
          mode,
          action: "upsert",
          blobContent: Buffer.from(target, "utf8"),
          addedLines: 1,
          removedLines: 0,
          hunksCount: 1,
          dependedTasks: [],
          ambiguousLinesPreview: ambiguousLines,
        },
        skipped,
        ambiguousLines,
      };
    }
    return {
      plan: {
        path: file.path,
        oldPath: file.oldPath,
        mode,
        action: "upsert",
        readFromWorktree: true,
        addedLines: 1,
        removedLines: 0,
        hunksCount: 1,
        dependedTasks: [],
        ambiguousLinesPreview: ambiguousLines,
      },
      skipped,
      ambiguousLines,
    };
  }

  // Line-based text file
  const headInfo = readHeadLinesForBlob(repoRoot, headTree, file.oldPath ?? file.path);
  const headLines = headInfo.lines;
  const resultLines: string[] = [];
  let headCursor = 0; // 0-based index into headLines
  let selectedAdd = 0;
  let selectedDel = 0;
  let selectedHunks = 0;
  const depsSet = new Set<string>();

  for (const hunk of file.hunks) {
    const hunkId = computeStableHunkId(hunk);
    // Determine if this hunk is entangled/dependent and must be skipped
    const hasEntangled = hunk.entangledWith.some((t) => t !== opts.taskId);
    const hasDep = hunk.dependsOn.some((t) => t !== opts.taskId);
    const taskTouchesHunk = hunk.lines.some((l) => l.owner.kind === "task" && l.owner.taskId === opts.taskId);

    if (opts.selectedHunkIds && !opts.selectedHunkIds.has(hunkId)) {
      if (taskTouchesHunk) {
        skipped.push({
          path: file.path,
          reason: "not_selected",
          detail: `Hunk ${hunkId} skipped in interactive selection`,
          linesCount: hunk.lines.length,
        });
      }
      const hunkHeadStart0 = hunk.oldCount === 0 ? hunk.oldStart : hunk.oldStart - 1;
      while (headCursor < hunkHeadStart0 + hunk.oldCount && headCursor < headLines.length) {
        resultLines.push(headLines[headCursor++]);
      }
      continue;
    }

    let ambSkippedInHunk = 0;
    let outSkippedInHunk = 0;
    for (const l of hunk.lines) {
      if (l.owner.kind === "ambiguous" && !opts.includeAmbiguous) ambSkippedInHunk++;
      if (l.owner.kind === "outside_agent" && !opts.includeOutside) outSkippedInHunk++;
    }

    if (taskTouchesHunk && (hasEntangled || hasDep) && !opts.withDeps) {
      const others = Array.from(new Set([...hunk.entangledWith, ...hunk.dependsOn])).filter(
        (t) => t !== opts.taskId
      );
      skipped.push({
        path: file.path,
        reason: "entangled_dependency",
        detail: `Depends on / entangled with ${others.map((d) => d.slice(0, 10)).join(", ")} (use --with-deps)`,
        linesCount: hunk.lines.length,
      });
      continue;
    }

    // Copy unchanged HEAD lines before this hunk
    const hunkHeadStart0 = hunk.oldCount === 0 ? hunk.oldStart : hunk.oldStart - 1;
    while (headCursor < hunkHeadStart0 && headCursor < headLines.length) {
      resultLines.push(headLines[headCursor++]);
    }

    let hunkHadSelection = false;
    const dels = hunk.lines.filter((l) => l.kind === "del");
    const adds = hunk.lines.filter((l) => l.kind === "add");

    for (let i = 0; i < dels.length; i++) {
      const dl = dels[i];
      const includeDepLine =
        opts.withDeps &&
        dl.owner.kind === "task" &&
        (hunk.dependsOn.includes(dl.owner.taskId) || hunk.entangledWith.includes(dl.owner.taskId));
      const select = shouldSelectOwner(dl.owner, opts.taskId, opts) || includeDepLine;
      if (select) {
        selectedDel++;
        hunkHadSelection = true;
        if (dl.owner.kind === "ambiguous") ambiguousLines.push(`-${dl.text}`);
        if (dl.owner.kind === "task" && dl.owner.taskId !== opts.taskId) depsSet.add(dl.owner.taskId);
        for (const d of dl.dependsOn) if (d !== opts.taskId) depsSet.add(d);
        headCursor++; // omit from staged blob
      } else {
        // Keep unselected HEAD line in staged blob
        if (headCursor < headLines.length) {
          resultLines.push(headLines[headCursor++]);
        }
      }
    }

    for (const al of adds) {
      const includeDepLine =
        opts.withDeps &&
        al.owner.kind === "task" &&
        (hunk.dependsOn.includes(al.owner.taskId) || hunk.entangledWith.includes(al.owner.taskId));
      const select = shouldSelectOwner(al.owner, opts.taskId, opts) || includeDepLine;
      if (select) {
        selectedAdd++;
        hunkHadSelection = true;
        if (al.owner.kind === "ambiguous") ambiguousLines.push(`+${al.text}`);
        if (al.owner.kind === "task" && al.owner.taskId !== opts.taskId) depsSet.add(al.owner.taskId);
        for (const d of al.dependsOn) if (d !== opts.taskId) depsSet.add(d);
        resultLines.push(al.text);
      }
    }

    if (hunkHadSelection) selectedHunks++;

    if (ambSkippedInHunk > 0) {
      skipped.push({
        path: file.path,
        reason: "ambiguous",
        detail: `${ambSkippedInHunk} ambiguous line(s) skipped (use --include-ambiguous)`,
        linesCount: ambSkippedInHunk,
      });
    }
    if (outSkippedInHunk > 0) {
      skipped.push({
        path: file.path,
        reason: "outside_agent",
        detail: `${outSkippedInHunk} outside_agent line(s) skipped (use --include-outside)`,
        linesCount: outSkippedInHunk,
      });
    }
  }

  // Append remaining HEAD lines
  while (headCursor < headLines.length) {
    resultLines.push(headLines[headCursor++]);
  }

  if (selectedAdd === 0 && selectedDel === 0 && !(file.modeChanged && selectedHunks > 0)) {
    return { plan: null, skipped, ambiguousLines };
  }

  if (file.changeKind === "deleted" && resultLines.length === 0) {
    return {
      plan: {
        path: file.path,
        oldPath: file.oldPath,
        mode: "000000",
        action: "delete",
        addedLines: 0,
        removedLines: selectedDel,
        hunksCount: selectedHunks,
        dependedTasks: Array.from(depsSet).sort(),
        ambiguousLinesPreview: ambiguousLines,
      },
      skipped,
      ambiguousLines,
    };
  }

  // Check trailing newline on working tree if new file
  let trailingNl = headInfo.trailingNewline;
  if (!headInfo.existsInHead) {
    const abs = path.join(repoRoot, file.path);
    if (fs.existsSync(abs)) {
      const raw = fs.readFileSync(abs, "utf8");
      trailingNl = raw.endsWith("\n");
    }
  }

  const contentStr = resultLines.length === 0 ? "" : resultLines.join("\n") + (trailingNl ? "\n" : "");
  const mode = file.newMode ?? file.oldMode ?? "100644";
  return {
    plan: {
      path: file.path,
      oldPath: file.oldPath,
      mode,
      action: "upsert",
      blobContent: Buffer.from(contentStr, "utf8"),
      addedLines: selectedAdd,
      removedLines: selectedDel,
      hunksCount: selectedHunks,
      dependedTasks: Array.from(depsSet).sort(),
      ambiguousLinesPreview: ambiguousLines,
    },
    skipped,
    ambiguousLines,
  };
}

export function previewStage(
  attribution: RepoAttributionResult,
  opts: StageSelectionOptions
): StagePreview {
  const { repoRoot } = attribution;
  const { gitDir } = resolveGitDirs(repoRoot);
  const headTree = getHeadTree(repoRoot);
  const fileFilter = opts.files && opts.files.length > 0 ? new Set(opts.files.map((f) => f.replace(/\\/g, "/"))) : null;

  const selectedFiles: StagedFilePlan[] = [];
  const skipped: SkippedItem[] = [];
  const ambiguousIncluded: Array<{ path: string; lines: string[] }> = [];

  for (const f of attribution.files) {
    if (fileFilter && !fileFilter.has(f.path)) {
      skipped.push({
        path: f.path,
        reason: "unselected_file",
        detail: "Excluded by --files filter",
        linesCount: f.addedCount + f.removedCount,
      });
      continue;
    }
    const built = buildStagedFilePlan(repoRoot, headTree, f, opts);
    skipped.push(...built.skipped);
    if (built.ambiguousLines.length > 0) {
      ambiguousIncluded.push({ path: f.path, lines: built.ambiguousLines });
    }
    if (built.plan) {
      selectedFiles.push(built.plan);
    }
  }

  const targetPaths = selectedFiles.flatMap((sf) => (sf.oldPath ? [sf.oldPath, sf.path] : [sf.path]));
  const conflictsMap = detectPreExistingStagedChanges(repoRoot, headTree, targetPaths);
  const existingStagedConflicts: ExistingStagedConflict[] = Array.from(conflictsMap.entries()).map(([p, diff]) => ({
    path: p,
    diff,
  }));

  return {
    repoRoot,
    gitDir,
    headTree,
    taskId: opts.taskId,
    selectedFiles,
    skipped,
    ambiguousIncluded,
    existingStagedConflicts,
    totalAddedLines: selectedFiles.reduce((acc, f) => acc + f.addedLines, 0),
    totalRemovedLines: selectedFiles.reduce((acc, f) => acc + f.removedLines, 0),
    totalHunks: selectedFiles.reduce((acc, f) => acc + f.hunksCount, 0),
  };
}

function captureWorkingTreeDigests(repoRoot: string, paths: string[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const rel of paths) {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) {
      map.set(rel, "MISSING");
      continue;
    }
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink()) {
      map.set(rel, `SYMLINK:${fs.readlinkSync(abs)}`);
    } else if (st.isFile()) {
      map.set(rel, sha256Buffer(fs.readFileSync(abs)));
    }
  }
  return map;
}

function checkCleanFiltersDeterministic(
  repoRoot: string,
  plan: StagedFilePlan
): string | null {
  if (plan.action === "delete" || plan.mode === "120000") return null;
  const attrRes = runGit(repoRoot, ["--no-optional-locks", "check-attr", "filter", "--", plan.path], {
    allowNonZero: true,
  });
  if (attrRes.status !== 0) return null;
  const line = attrRes.stdout.trim();
  if (!line || line.endsWith(": unspecified") || line.endsWith(": unset")) {
    return null;
  }
  // Path has a custom filter: run best-effort two-run determinism check
  const args = plan.readFromWorktree
    ? ["--no-optional-locks", "hash-object", "--path", plan.path, "--", path.join(repoRoot, plan.path)]
    : ["--no-optional-locks", "hash-object", "--path", plan.path, "--stdin"];
  const input = plan.readFromWorktree ? undefined : plan.blobContent;

  const r1 = runGit(repoRoot, args, { input, allowNonZero: true });
  if (r1.status !== 0) {
    throw new Error(`Clean filter failed for ${plan.path}: ${r1.stderr.trim() || "non-zero exit"}`);
  }
  const r2 = runGit(repoRoot, args, { input, allowNonZero: true });
  if (r2.status !== 0) {
    throw new Error(`Clean filter failed on second check for ${plan.path}: ${r2.stderr.trim() || "non-zero exit"}`);
  }
  if (r1.stdout.trim() !== r2.stdout.trim()) {
    throw new Error(`Non-deterministic clean filter detected for ${plan.path}. Refusing to stage.`);
  }
  return r1.stdout.trim();
}

function atomicSwapIntoIndex(lock: HeldLock, indexPath: string, sourceFile: string): void {
  const bytes = fs.readFileSync(sourceFile);
  if (lock.fd === null) throw new Error("Lock fd is closed");
  fs.ftruncateSync(lock.fd, 0);
  fs.writeSync(lock.fd, bytes, 0, bytes.length, 0);
  fs.fsyncSync(lock.fd);
  fs.closeSync(lock.fd);
  lock.fd = null;
  fs.renameSync(lock.lockPath, indexPath);
  lock.released = true;
  try {
    if (fs.existsSync(lock.metaPath)) fs.unlinkSync(lock.metaPath);
  } catch {
    /* ignore */
  }
}

export function getIndexSha256(gitDir: string): string {
  return sha256FileOrEmpty(path.join(gitDir, "index"));
}

export function applyStage(
  preview: StagePreview,
  opts: {
    sessionId: string;
    backupDir: string;
    forceIndex?: boolean;
    expectedOriginalIndexSha256?: string;
    persistPrepared: (session: StagingSessionInput) => void;
    markCommitted: (sessionId: string) => void;
    markFailed: (sessionId: string) => void;
    testHooks?: StageTestHooks;
  }
): StageApplyResult {
  if (preview.selectedFiles.length === 0) {
    throw new Error("Nothing selected to stage.");
  }
  if (preview.existingStagedConflicts.length > 0 && !opts.forceIndex) {
    const names = preview.existingStagedConflicts.map((c) => c.path).join(", ");
    throw new Error(`Target path(s) already have staged changes: ${names}. Use --force-index to replace.`);
  }

  const targetPaths = preview.selectedFiles.flatMap((sf) => (sf.oldPath ? [sf.oldPath, sf.path] : [sf.path]));
  const lock = acquireExclusiveIndexLock(preview.gitDir, opts.sessionId);
  const tempIndex = path.join(preview.gitDir, "aiwork", `stage-work.${process.pid}.tmp`);

  try {
    checkRepoSafeForStaging(preview.repoRoot, preview.gitDir, targetPaths);

    const indexPath = path.join(preview.gitDir, "index");
    fs.mkdirSync(opts.backupDir, { recursive: true });
    const backupPath = path.join(opts.backupDir, `${opts.sessionId}.idx`);
    const originalBytes = fs.existsSync(indexPath) ? fs.readFileSync(indexPath) : Buffer.alloc(0);
    const originalIndexSha256 = sha256Buffer(originalBytes);
    if (opts.expectedOriginalIndexSha256 && originalIndexSha256 !== opts.expectedOriginalIndexSha256) {
      throw new Error(
        "Git index changed concurrently since preview/check. Aborting safely; run a fresh preview."
      );
    }
    fs.writeFileSync(backupPath, originalBytes);

    if (fs.existsSync(indexPath)) {
      fs.copyFileSync(indexPath, tempIndex);
    } else if (fs.existsSync(tempIndex)) {
      fs.unlinkSync(tempIndex);
    }

    const beforeWt = captureWorkingTreeDigests(preview.repoRoot, targetPaths);
    const beforeAllIndex = getIndexEntriesMap(preview.repoRoot, fs.existsSync(indexPath) ? indexPath : undefined);

    // 1. Check clean filters and write all blobs BEFORE touching index
    const updateRecords: string[] = [];
    const expectedEntries = new Map<string, { action: "upsert" | "delete"; mode: string; oid: string }>();

    for (const plan of preview.selectedFiles) {
      checkCleanFiltersDeterministic(preview.repoRoot, plan);

      if (plan.oldPath && plan.oldPath !== plan.path) {
        updateRecords.push(`0 0000000000000000000000000000000000000000\t${plan.oldPath}\0`);
        expectedEntries.set(plan.oldPath, { action: "delete", mode: "000000", oid: "" });
      }
      if (plan.action === "delete") {
        updateRecords.push(`0 0000000000000000000000000000000000000000\t${plan.path}\0`);
        expectedEntries.set(plan.path, { action: "delete", mode: "000000", oid: "" });
      } else {
        const oidRes = plan.readFromWorktree
          ? runGit(preview.repoRoot, ["--no-optional-locks", "hash-object", "-w", "--path", plan.path, "--", path.join(preview.repoRoot, plan.path)])
          : runGit(preview.repoRoot, ["--no-optional-locks", "hash-object", "-w", "--path", plan.path, "--stdin"], {
              input: plan.blobContent,
            });
        const oid = oidRes.stdout.trim();
        updateRecords.push(`${plan.mode} ${oid}\t${plan.path}\0`);
        expectedEntries.set(plan.path, { action: "upsert", mode: plan.mode, oid });
      }
    }

    opts.testHooks?.onAfterBlobWrite?.();

    // 2. Single atomic batch update against tempIndex
    runGit(preview.repoRoot, ["--no-optional-locks", "update-index", "-z", "--index-info"], {
      env: { GIT_INDEX_FILE: tempIndex },
      input: updateRecords.join(""),
    });

    const treeRes = runGit(preview.repoRoot, ["--no-optional-locks", "write-tree"], {
      env: { GIT_INDEX_FILE: tempIndex },
    });
    const indexTreeHash = treeRes.stdout.trim();

    // 3. Pre-swap verification on tempIndex
    if (opts.testHooks?.injectVerificationMismatch) {
      throw new Error("Verification failed: injected mismatch before index swap.");
    }
    const afterTempIndex = getIndexEntriesMap(preview.repoRoot, tempIndex);
    for (const [p, exp] of expectedEntries.entries()) {
      const actual = afterTempIndex.get(p);
      if (exp.action === "delete" && actual) {
        throw new Error(`Verification failed: ${p} was not removed from staged index.`);
      }
      if (exp.action === "upsert" && (!actual || actual.oid !== exp.oid || actual.mode !== exp.mode)) {
        throw new Error(`Verification failed: staged blob mismatch for ${p}.`);
      }
    }
    // Verify unrelated pre-existing staged entries remain intact
    const targetSet = new Set(targetPaths);
    for (const [p, prevEntry] of beforeAllIndex.entries()) {
      if (targetSet.has(p)) continue;
      const curEntry = afterTempIndex.get(p);
      if (!curEntry || curEntry.oid !== prevEntry.oid || curEntry.mode !== prevEntry.mode) {
        throw new Error(`Verification failed: unrelated staged entry ${p} changed unexpectedly.`);
      }
    }
    const afterWt = captureWorkingTreeDigests(preview.repoRoot, targetPaths);
    for (const [p, digest] of beforeWt.entries()) {
      if (afterWt.get(p) !== digest) {
        throw new Error(`Verification failed: working tree file ${p} was modified.`);
      }
    }

    // Compute resultingIndexSha256 AFTER all git commands touching tempIndex (e.g. write-tree)
    const resultingIndexSha256 = sha256Buffer(fs.readFileSync(tempIndex));

    // 4. Persist session as 'prepared' BEFORE atomic swap
    opts.persistPrepared({
      id: opts.sessionId,
      taskId: preview.taskId,
      state: "prepared",
      filesJson: JSON.stringify(preview.selectedFiles.map((f) => f.path)),
      hunkCount: preview.totalHunks,
      backupPath,
      originalIndexSha256,
      resultingIndexSha256,
      indexTreeHash,
    });
    opts.testHooks?.onAfterPreparedPersist?.();

    // 5. Atomic swap index.lock -> index
    atomicSwapIntoIndex(lock, indexPath, tempIndex);
    opts.testHooks?.onAfterSwapBeforeCommit?.();

    // 6. Post-swap verification & mark committed
    const finalSha = sha256FileOrEmpty(indexPath);
    if (finalSha !== resultingIndexSha256) {
      opts.markFailed(opts.sessionId);
      throw new Error("Post-swap index SHA-256 verification failed.");
    }
    opts.markCommitted(opts.sessionId);

    return {
      sessionId: opts.sessionId,
      indexTreeHash,
      originalIndexSha256,
      resultingIndexSha256,
      backupPath,
      stagedFiles: preview.selectedFiles.map((f) => f.path),
      hunkCount: preview.totalHunks,
    };
  } finally {
    releaseHeldLock(lock);
    try {
      if (fs.existsSync(tempIndex)) fs.unlinkSync(tempIndex);
    } catch {
      /* ignore */
    }
  }
}

export function reconcilePreparedSession(
  repoRoot: string,
  session: StagingSessionInput,
  markCommitted: (id: string) => void,
  markFailed: (id: string) => void
): "committed" | "failed" {
  const { gitDir } = resolveGitDirs(repoRoot);
  const currentSha = sha256FileOrEmpty(path.join(gitDir, "index"));
  if (currentSha === session.resultingIndexSha256) {
    markCommitted(session.id);
    return "committed";
  }
  markFailed(session.id);
  return "failed";
}

export function undoStage(
  repoRoot: string,
  session: StagingSessionInput,
  markUndone: (id: string) => void,
  testHooks?: StageTestHooks
): UndoResult {
  const { gitDir } = resolveGitDirs(repoRoot);
  const indexPath = path.join(gitDir, "index");
  const lock = acquireExclusiveIndexLock(gitDir, `undo-${session.id}`);

  try {
    const currentSha = sha256FileOrEmpty(indexPath);

    // Idempotency: if index already matches original backup hash, undo already completed
    if (currentSha === session.originalIndexSha256) {
      markUndone(session.id);
      return {
        sessionId: session.id,
        alreadyUndone: true,
        restoredSha256: currentSha,
      };
    }

    if (currentSha !== session.resultingIndexSha256) {
      throw new Error(
        "Refusing --undo: Git index was modified after AIWork's staging operation (e.g., manual git add/reset/commit)."
      );
    }

    if (!fs.existsSync(session.backupPath)) {
      throw new Error(`Backup index file missing: ${session.backupPath}`);
    }

    testHooks?.onUndoBeforeSwap?.();
    atomicSwapIntoIndex(lock, indexPath, session.backupPath);
    testHooks?.onUndoAfterSwapBeforeMark?.();

    const restoredSha = sha256FileOrEmpty(indexPath);
    if (restoredSha !== session.originalIndexSha256) {
      throw new Error("Undo verification failed: restored index SHA-256 mismatch.");
    }
    markUndone(session.id);

    return {
      sessionId: session.id,
      alreadyUndone: false,
      restoredSha256: restoredSha,
    };
  } finally {
    releaseHeldLock(lock);
  }
}

export type IsolatedCheckResult = {
  passed: boolean;
  exitCode: number | null;
  timedOut: boolean;
  outputTail: string;
  diagnosticHint: string | null;
};

function killProcessTree(pid: number): void {
  if (process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* ignore */
      }
    }
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* ignore */
    }
  }
}

function detectMissingContextHint(tail: string): string | null {
  if (/Cannot find module|MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND/i.test(tail)) {
    return "Note: Isolated check exports only Git-tracked/staged files (gitignored dependencies like node_modules are excluded).";
  }
  if (/not a git repository|fatal: \.git/i.test(tail)) {
    return "Note: Isolated check exports the staged file tree without .git repository metadata.";
  }
  if (/\.env|ENOENT.*env/i.test(tail)) {
    return "Note: Isolated check does not copy gitignored .env or credential files.";
  }
  return null;
}

export async function runIsolatedStageCheck(
  preview: StagePreview,
  command: string,
  opts: { timeoutMs?: number } = {}
): Promise<IsolatedCheckResult> {
  if (preview.selectedFiles.length === 0) {
    throw new Error("Nothing selected to check.");
  }

  const timeoutMs = opts.timeoutMs ?? Number(process.env.AIWORK_CHECK_TIMEOUT_MS ?? 120_000);
  const aiworkGitDir = path.join(preview.gitDir, "aiwork");
  fs.mkdirSync(aiworkGitDir, { recursive: true });
  const checkIndex = path.join(aiworkGitDir, `check-index.${process.pid}.${Date.now()}.tmp`);
  const checkDir = fs.mkdtempSync(path.join(os.tmpdir(), "aiwork-check-"));
  const indexPath = path.join(preview.gitDir, "index");

  let activeChildPid: number | undefined;
  let cleanedUp = false;
  const cleanupAll = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (activeChildPid) {
      killProcessTree(activeChildPid);
      activeChildPid = undefined;
    }
    try {
      if (fs.existsSync(checkIndex)) fs.unlinkSync(checkIndex);
    } catch {
      /* ignore */
    }
    try {
      if (fs.existsSync(checkDir)) {
        fs.rmSync(checkDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
      }
    } catch {
      /* ignore */
    }
  };

  const onSignal = () => {
    cleanupAll();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  try {
    if (fs.existsSync(indexPath)) {
      fs.copyFileSync(indexPath, checkIndex);
    }

    const updateRecords: string[] = [];
    for (const plan of preview.selectedFiles) {
      checkCleanFiltersDeterministic(preview.repoRoot, plan);
      if (plan.oldPath && plan.oldPath !== plan.path) {
        updateRecords.push(`0 0000000000000000000000000000000000000000\t${plan.oldPath}\0`);
      }
      if (plan.action === "delete") {
        updateRecords.push(`0 0000000000000000000000000000000000000000\t${plan.path}\0`);
      } else {
        const oidRes = plan.readFromWorktree
          ? runGit(preview.repoRoot, [
              "--no-optional-locks",
              "hash-object",
              "-w",
              "--path",
              plan.path,
              "--",
              path.join(preview.repoRoot, plan.path),
            ])
          : runGit(preview.repoRoot, ["--no-optional-locks", "hash-object", "-w", "--path", plan.path, "--stdin"], {
              input: plan.blobContent,
            });
        updateRecords.push(`${plan.mode} ${oidRes.stdout.trim()}\t${plan.path}\0`);
      }
    }

    runGit(preview.repoRoot, ["--no-optional-locks", "update-index", "-z", "--index-info"], {
      env: { GIT_INDEX_FILE: checkIndex },
      input: updateRecords.join(""),
    });

    const prefix = checkDir.replace(/\\/g, "/").replace(/\/?$/, "/");
    runGit(preview.repoRoot, ["--no-optional-locks", "checkout-index", "-a", "-f", `--prefix=${prefix}`], {
      env: { GIT_INDEX_FILE: checkIndex },
    });

    // Bounded 256 KB ring buffer for stdout+stderr
    const MAX_BUF = 256 * 1024;
    let ring = "";
    const appendChunk = (chunk: Buffer) => {
      ring += chunk.toString("utf8");
      if (ring.length > MAX_BUF) {
        ring = ring.slice(ring.length - MAX_BUF);
      }
    };

    const runResult = await new Promise<{ exitCode: number | null; timedOut: boolean }>((resolve) => {
      const child = spawn(command, {
        cwd: checkDir,
        shell: true,
        windowsHide: true,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });
      activeChildPid = child.pid;

      child.stdout?.on("data", appendChunk);
      child.stderr?.on("data", appendChunk);

      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        if (child.pid) killProcessTree(child.pid);
      }, timeoutMs);

      child.on("close", (code) => {
        clearTimeout(timer);
        activeChildPid = undefined;
        resolve({ exitCode: code, timedOut });
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        activeChildPid = undefined;
        ring += `\n${err.message}`;
        resolve({ exitCode: 1, timedOut });
      });
    });

    const lines = ring.replace(/\r\n/g, "\n").split("\n");
    const tail = lines.slice(-40).join("\n").trim();
    const passed = !runResult.timedOut && runResult.exitCode === 0;
    const diagnosticHint = passed ? null : detectMissingContextHint(tail);

    return {
      passed,
      exitCode: runResult.exitCode,
      timedOut: runResult.timedOut,
      outputTail: tail,
      diagnosticHint,
    };
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    cleanupAll();
  }
}
