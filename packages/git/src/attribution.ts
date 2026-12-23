import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { runGit } from "./common.js";

function safeGit(repoRoot: string, args: string[]): { status: number; stdout: string; stderr: string } {
  try {
    return runGit(repoRoot, ["--no-optional-locks", ...args], { allowNonZero: true });
  } catch (err) {
    return { status: 1, stdout: "", stderr: err instanceof Error ? err.message : String(err) };
  }
}

const EMPTY_TREE_OID = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const MAX_LINE_REPLAY_BYTES = 5 * 1024 * 1024; // 5 MB
const MAX_LINE_REPLAY_LINES = 50_000;

export type AttributionOwner =
  | { kind: "baseline" }
  | { kind: "task"; taskId: string; runId: string | null }
  | { kind: "outside_agent" }
  | { kind: "ambiguous"; candidates: string[] };

export type AttributionConfidence = "exact" | "inferred";

export type LineNode = {
  id: string;
  text: string;
  owner: AttributionOwner;
  confidence: AttributionConfidence;
  originTaskId: string | null;
  dependsOn: string[];
};

export type DeletedMarker = {
  afterLineId: string | null;
  text: string;
  deletedBy: AttributionOwner;
  confidence: AttributionConfidence;
  originTaskId: string | null;
  dependsOn: string[];
};

export type AttributedLine = {
  kind: "add" | "del";
  lineNumber: number; // 1-based in working tree (add) or HEAD (del)
  text: string;
  owner: AttributionOwner;
  confidence: AttributionConfidence;
  originTaskId: string | null;
  dependsOn: string[];
};

export type HunkAttribution = {
  path: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: AttributedLine[];
  entangledWith: string[];
  dependsOn: string[];
};

export type FileChangeKind = "modified" | "added" | "deleted" | "renamed" | "mode" | "binary" | "symlink" | "submodule";

export type FileAttribution = {
  path: string;
  oldPath?: string;
  changeKind: FileChangeKind;
  isUntracked: boolean;
  isBinary: boolean;
  isSymlink: boolean;
  isSubmodule: boolean;
  modeChanged: boolean;
  oldMode?: string;
  newMode?: string;
  modeOwner?: AttributionOwner;
  hunks: HunkAttribution[];
  wholeFileOwner?: AttributionOwner;
  wholeFileConfidence?: AttributionConfidence;
  addedCount: number;
  removedCount: number;
  ambiguousCount: number;
  outsideAgentCount: number;
  dependsOn: string[];
  entangledWith: string[];
  patchText: string;
};

export type TaskAttributionSummary = {
  taskId: string;
  files: string[];
  addedLines: number;
  removedLines: number;
  hunks: number;
  dependsOn: string[];
  entangledWith: string[];
};

export type RepoAttributionResult = {
  repoRoot: string;
  headSha: string | null;
  cacheKey: string;
  fromCache: boolean;
  computedAt: number;
  files: FileAttribution[];
  byTask: Record<string, TaskAttributionSummary>;
  outsideAgent: { files: string[]; addedLines: number; removedLines: number };
  ambiguous: { files: string[]; addedLines: number; removedLines: number };
  skippedSubmodules: string[];
};

export type SnapshotInput = {
  id: string;
  taskId: string;
  agentRunId: string | null;
  kind: string;
  gitCommit: string;
  snapshotRef: string | null;
  treeHash: string | null;
  eventSeq: number | null;
  createdAt: number;
};

export type EventInput = {
  id: string;
  taskId: string;
  agentRunId: string;
  type: string;
  ts: number;
  payloadJson: string;
};

export type ComputeAttributionOptions = {
  repoRoot: string;
  snapshots: SnapshotInput[];
  events: EventInput[];
  maxSnapshots?: number;
  maxDays?: number;
  lookupCache?: (cacheKey: string) => RepoAttributionResult | null;
};

type TurnWindow = {
  taskId: string;
  agentRunId: string;
  startTs: number;
  endTs: number;
  startEventId: string;
  endEventId: string | null;
};

type ParsedFileEdit = {
  eventId: string;
  taskId: string;
  agentRunId: string;
  ts: number;
  path: string;
  edits: Array<{ old: string; new: string }>;
};

type ParsedCommand = {
  eventId: string;
  taskId: string;
  agentRunId: string;
  ts: number;
};

type DiffHunk = {
  oldStart: number; // 1-based (0 when oldCount === 0 and insert at start)
  oldCount: number;
  newStart: number;
  newCount: number;
  removedLines: string[];
  addedLines: string[];
};

type Transition = {
  id: string;
  fromTree: string;
  toTree: string; // tree OID or "WORKTREE"
  fromTs: number;
  toTs: number;
  defaultOwner: AttributionOwner;
  coveringTurns: TurnWindow[];
};

function normRelPath(repoRoot: string, p: string): string {
  const s = p.replace(/\\/g, "/").replace(/^\.\//, "");
  const rootNorm = repoRoot.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase() + "/";
  if (s.toLowerCase().startsWith(rootNorm)) {
    return s.slice(rootNorm.length);
  }
  return s;
}

function splitLinesCanonical(text: string): string[] {
  if (!text) return [];
  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

function resolveHeadSha(repoRoot: string): string | null {
  const res = safeGit(repoRoot, ["rev-parse", "--verify", "HEAD"]);
  return res.status === 0 ? res.stdout.trim() : null;
}

function resolveTreeFromCommitOrHash(repoRoot: string, treeHash: string | null, commit: string): string | null {
  if (treeHash) {
    const check = safeGit(repoRoot, ["cat-file", "-e", `${treeHash}^{tree}`]);
    if (check.status === 0) return treeHash;
  }
  if (commit && /^[0-9a-f]{7,40}$/i.test(commit)) {
    const res = safeGit(repoRoot, ["rev-parse", "--verify", `${commit}^{tree}`]);
    if (res.status === 0) return res.stdout.trim();
  }
  return null;
}

function readBlobLinesFromTree(repoRoot: string, treeOid: string, relPath: string): { lines: string[]; tooLarge: boolean } {
  if (treeOid === EMPTY_TREE_OID) return { lines: [], tooLarge: false };
  const res = safeGit(repoRoot, ["show", `${treeOid}:${relPath}`]);
  if (res.status !== 0) return { lines: [], tooLarge: false };
  if (Buffer.byteLength(res.stdout, "utf8") > MAX_LINE_REPLAY_BYTES) {
    return { lines: [], tooLarge: true };
  }
  const lines = splitLinesCanonical(res.stdout);
  if (lines.length > MAX_LINE_REPLAY_LINES) {
    return { lines: [], tooLarge: true };
  }
  return { lines, tooLarge: false };
}

function parseUnifiedZeroHunks(diffText: string): DiffHunk[] {
  const hunks: DiffHunk[] = [];
  if (!diffText) return hunks;
  const rawLines = diffText.replace(/\r\n/g, "\n").split("\n");
  let current: DiffHunk | null = null;
  for (const line of rawLines) {
    const m = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
    if (m) {
      if (current) hunks.push(current);
      current = {
        oldStart: Number(m[1]),
        oldCount: m[2] !== undefined ? Number(m[2]) : 1,
        newStart: Number(m[3]),
        newCount: m[4] !== undefined ? Number(m[4]) : 1,
        removedLines: [],
        addedLines: [],
      };
      continue;
    }
    if (!current) continue;
    if (line.startsWith("-") && !line.startsWith("--- ")) {
      current.removedLines.push(line.slice(1));
    } else if (line.startsWith("+") && !line.startsWith("+++ ")) {
      current.addedLines.push(line.slice(1));
    }
  }
  if (current) hunks.push(current);
  return hunks;
}

/**
 * Simple Myers/LCS line diff used ONLY for comparing a snapshot tree against an
 * untracked working-tree file without writing any Git objects.
 */
function computeInMemoryLineHunks(oldLines: string[], newLines: string[]): DiffHunk[] {
  const n = oldLines.length;
  const m = newLines.length;
  if (n === 0 && m === 0) return [];
  if (n === 0) {
    return [{ oldStart: 0, oldCount: 0, newStart: 1, newCount: m, removedLines: [], addedLines: [...newLines] }];
  }
  if (m === 0) {
    return [{ oldStart: 1, oldCount: n, newStart: 0, newCount: 0, removedLines: [...oldLines], addedLines: [] }];
  }

  // DP LCS on bounded files (files > MAX_LINE_REPLAY_LINES are handled whole-file)
  const dp: Int32Array[] = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      if (oldLines[i] === newLines[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
  }

  const hunks: DiffHunk[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && oldLines[i] === newLines[j]) {
      i++;
      j++;
      continue;
    }
    const startOld = i;
    const startNew = j;
    const removed: string[] = [];
    const added: string[] = [];
    while (i < n || j < m) {
      if (i < n && j < m && oldLines[i] === newLines[j]) break;
      if (i < n && (j === m || dp[i + 1][j] >= dp[i][j + 1])) {
        removed.push(oldLines[i++]);
      } else if (j < m) {
        added.push(newLines[j++]);
      }
    }
    hunks.push({
      oldStart: removed.length === 0 ? startOld : startOld + 1,
      oldCount: removed.length,
      newStart: added.length === 0 ? startNew : startNew + 1,
      newCount: added.length,
      removedLines: removed,
      addedLines: added,
    });
  }
  return hunks;
}

function getTreeToTreeHunks(
  repoRoot: string,
  fromTree: string,
  toTree: string,
  relPath: string,
  oldPath?: string
): DiffHunk[] {
  const args =
    fromTree === EMPTY_TREE_OID
      ? ["diff-tree", "-p", "--no-ext-diff", "-U0", EMPTY_TREE_OID, toTree, "--", relPath]
      : oldPath && oldPath !== relPath
        ? ["diff-tree", "-p", "-M", "--no-ext-diff", "-U0", fromTree, toTree, "--", oldPath, relPath]
        : ["diff-tree", "-p", "--no-ext-diff", "-U0", fromTree, toTree, "--", relPath];
  const res = safeGit(repoRoot, args);
  if (res.status !== 0) return [];
  return parseUnifiedZeroHunks(res.stdout);
}

function getTreeToWorktreeHunks(
  repoRoot: string,
  fromTree: string,
  relPath: string,
  isUntracked: boolean,
  oldPath?: string
): DiffHunk[] {
  if (isUntracked) {
    const oldLines = fromTree === EMPTY_TREE_OID ? [] : readBlobLinesFromTree(repoRoot, fromTree, relPath).lines;
    const absPath = path.join(repoRoot, relPath);
    let newLines: string[] = [];
    if (fs.existsSync(absPath)) {
      const stat = fs.lstatSync(absPath);
      if (stat.isSymbolicLink()) {
        newLines = [fs.readlinkSync(absPath)];
      } else if (stat.isFile()) {
        const raw = fs.readFileSync(absPath);
        if (raw.includes(0)) return [];
        newLines = splitLinesCanonical(raw.toString("utf8"));
      }
    }
    return computeInMemoryLineHunks(oldLines, newLines);
  }
  const args =
    oldPath && oldPath !== relPath
      ? ["diff", "-M", "--no-ext-diff", "-U0", fromTree, "--", oldPath, relPath]
      : ["diff", "--no-ext-diff", "-U0", fromTree, "--", relPath];
  const res = safeGit(repoRoot, args);
  if (res.status !== 0) return [];
  return parseUnifiedZeroHunks(res.stdout);
}

type RawWorkingChange = {
  path: string;
  oldPath?: string;
  changeKind: FileChangeKind;
  isUntracked: boolean;
  isBinary: boolean;
  isSymlink: boolean;
  isSubmodule: boolean;
  modeChanged: boolean;
  oldMode?: string;
  newMode?: string;
};

function detectWorkingChanges(repoRoot: string, headTree: string): RawWorkingChange[] {
  const byPath = new Map<string, RawWorkingChange>();

  // 1. Tracked changes vs HEAD (read-only)
  const rawRes = safeGit(repoRoot, ["diff", "--raw", "-M", "-z", headTree]);
  if (rawRes.status === 0 && rawRes.stdout) {
    const tokens = rawRes.stdout.split("\0");
    let i = 0;
    while (i < tokens.length) {
      const meta = tokens[i++];
      if (!meta || !meta.startsWith(":")) continue;
      const parts = meta.slice(1).split(" ");
      const oldMode = parts[0] ?? "000000";
      const newMode = parts[1] ?? "000000";
      const status = parts[4] ?? "M";
      const p1 = tokens[i++] ?? "";
      let p2: string | undefined;
      if (status.startsWith("R") || status.startsWith("C")) {
        p2 = tokens[i++] ?? "";
      }
      const targetPath = p2 ?? p1;
      if (!targetPath) continue;
      const isSubmodule = oldMode === "160000" || newMode === "160000";
      const isSymlink = oldMode === "120000" || newMode === "120000";
      const modeChanged =
        oldMode !== "000000" && newMode !== "000000" && oldMode !== newMode && !isSymlink && !isSubmodule;
      const changeKind: FileChangeKind = isSubmodule
        ? "submodule"
        : isSymlink
          ? "symlink"
          : status.startsWith("R")
            ? "renamed"
            : status === "A"
              ? "added"
              : status === "D"
                ? "deleted"
                : modeChanged && parts[2] === parts[3]
                  ? "mode"
                  : "modified";
      byPath.set(targetPath, {
        path: targetPath,
        oldPath: status.startsWith("R") ? p1 : undefined,
        changeKind,
        isUntracked: false,
        isBinary: false,
        isSymlink,
        isSubmodule,
        modeChanged,
        oldMode,
        newMode,
      });
    }
  }

  // 2. Binary detection via numstat
  const numRes = safeGit(repoRoot, ["diff", "--numstat", "-M", "-z", headTree]);
  if (numRes.status === 0 && numRes.stdout) {
    const tokens = numRes.stdout.split("\0");
    let i = 0;
    while (i < tokens.length) {
      const line = tokens[i++];
      if (!line) continue;
      const [added, removed, restPath] = line.split("\t");
      let finalPath = restPath;
      if (restPath === "") {
        // Rename format in -z numstat: "-\t-\t\0old\0new"
        i++; // old
        finalPath = tokens[i++] ?? "";
      }
      if (added === "-" && removed === "-" && finalPath) {
        const existing = byPath.get(finalPath);
        if (existing && !existing.isSubmodule && !existing.isSymlink) {
          existing.isBinary = true;
          existing.changeKind = "binary";
        }
      }
    }
  }

  // 3. Untracked files (excluding .gitignore and .aiwork/)
  const untrackedRes = safeGit(repoRoot, ["ls-files", "--others", "--exclude-standard", "-z"]);
  if (untrackedRes.status === 0 && untrackedRes.stdout) {
    for (const p of untrackedRes.stdout.split("\0")) {
      if (!p) continue;
      if (p === ".aiwork" || p.startsWith(".aiwork/")) continue;
      const absPath = path.join(repoRoot, p);
      if (!fs.existsSync(absPath)) continue;
      const st = fs.lstatSync(absPath);
      if (st.isDirectory()) continue;
      const isSymlink = st.isSymbolicLink();
      let isBinary = false;
      if (!isSymlink && st.size <= MAX_LINE_REPLAY_BYTES) {
        const buf = fs.readFileSync(absPath);
        if (buf.includes(0)) isBinary = true;
      } else if (st.size > MAX_LINE_REPLAY_BYTES) {
        isBinary = true;
      }
      byPath.set(p, {
        path: p,
        changeKind: isSymlink ? "symlink" : isBinary ? "binary" : "added",
        isUntracked: true,
        isBinary,
        isSymlink,
        isSubmodule: false,
        modeChanged: false,
        newMode: isSymlink ? "120000" : (st.mode & 0o111) !== 0 ? "100755" : "100644",
      });
    }
  }

  return Array.from(byPath.values()).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function buildTurns(events: EventInput[]): TurnWindow[] {
  const turns: TurnWindow[] = [];
  const openByRun = new Map<string, TurnWindow>();
  for (const ev of events) {
    const key = `${ev.taskId}::${ev.agentRunId}`;
    if (ev.type === "USER_PROMPT") {
      const prev = openByRun.get(key);
      if (prev) {
        prev.endTs = ev.ts - 1;
        turns.push(prev);
      }
      openByRun.set(key, {
        taskId: ev.taskId,
        agentRunId: ev.agentRunId,
        startTs: ev.ts,
        endTs: Number.MAX_SAFE_INTEGER,
        startEventId: ev.id,
        endEventId: null,
      });
    } else if (ev.type === "TASK_COMPLETED") {
      const cur = openByRun.get(key);
      if (cur) {
        cur.endTs = ev.ts;
        cur.endEventId = ev.id;
        turns.push(cur);
        openByRun.delete(key);
      }
    }
  }
  for (const leftover of openByRun.values()) {
    turns.push(leftover);
  }
  return turns.sort((a, b) => a.startTs - b.startTs);
}

function parseFileEditsAndCommands(
  repoRoot: string,
  events: EventInput[]
): { fileEdits: ParsedFileEdit[]; commands: ParsedCommand[] } {
  const fileEdits: ParsedFileEdit[] = [];
  const commands: ParsedCommand[] = [];
  for (const ev of events) {
    try {
      const payload = JSON.parse(ev.payloadJson) as Record<string, unknown>;
      if (ev.type === "FILE_EDIT") {
        const rawPath = String(payload.path ?? payload.file ?? "");
        if (!rawPath) continue;
        const editsRaw = Array.isArray(payload.edits) ? payload.edits : [];
        const edits = editsRaw
          .map((e) => ({
            old: String((e as { old?: unknown }).old ?? ""),
            new: String((e as { new?: unknown }).new ?? ""),
          }))
          .filter((e) => e.old.length > 0 || e.new.length > 0);
        if (edits.length === 0) continue;
        fileEdits.push({
          eventId: ev.id,
          taskId: ev.taskId,
          agentRunId: ev.agentRunId,
          ts: ev.ts,
          path: normRelPath(repoRoot, rawPath),
          edits,
        });
      } else if (ev.type === "COMMAND" || ev.type === "TEST") {
        commands.push({
          eventId: ev.id,
          taskId: ev.taskId,
          agentRunId: ev.agentRunId,
          ts: ev.ts,
        });
      }
    } catch {
      /* ignore malformed payloads */
    }
  }
  return { fileEdits, commands };
}

function linesMatchExactly(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function hunkMatchesEdit(hunk: DiffHunk, edit: { old: string; new: string }, fromLines: string[]): boolean {
  const oldLines = splitLinesCanonical(edit.old);
  const newLines = splitLinesCanonical(edit.new);

  // Case 1: exact old & new lines match hunk
  if (linesMatchExactly(hunk.removedLines, oldLines) && linesMatchExactly(hunk.addedLines, newLines)) {
    return true;
  }
  // Case 2: FILE_EDIT includes surrounding context lines around the hunk
  if (oldLines.length > hunk.removedLines.length && newLines.length > hunk.addedLines.length) {
    const oldStartIdx = hunk.oldCount === 0 ? hunk.oldStart : hunk.oldStart - 1;
    const sliceEnd = oldStartIdx + hunk.removedLines.length;
    const hunkOldJoined = hunk.removedLines.join("\n");
    const hunkNewJoined = hunk.addedLines.join("\n");
    const editOldJoined = oldLines.join("\n");
    const editNewJoined = newLines.join("\n");
    if (
      (hunkOldJoined === "" || editOldJoined.includes(hunkOldJoined)) &&
      (hunkNewJoined === "" || editNewJoined.includes(hunkNewJoined))
    ) {
      // Check surrounding lines in fromLines match the context in edit.old
      const idxInEdit = hunkOldJoined ? editOldJoined.indexOf(hunkOldJoined) : 0;
      const prefixLines = splitLinesCanonical(editOldJoined.slice(0, idxInEdit));
      const ctxStart = oldStartIdx - prefixLines.length;
      if (ctxStart >= 0 && sliceEnd <= fromLines.length) {
        const windowInFrom = fromLines.slice(ctxStart, ctxStart + oldLines.length);
        if (linesMatchExactly(windowInFrom, oldLines)) return true;
      }
    }
  }
  return false;
}

/**
 * Multi-criteria FILE_EDIT disambiguation:
 * - Matches each hunk against FILE_EDITs in candidate turns (including late turn_start gaps).
 * - Preserves ambiguity whenever >1 hunk or >1 task remains equally plausible.
 */
function resolveHunkOwnersForTransition(
  transition: Transition,
  relPath: string,
  hunks: DiffHunk[],
  fromLines: string[],
  fileEdits: ParsedFileEdit[],
  commands: ParsedCommand[],
  turns: TurnWindow[]
): Array<{ owner: AttributionOwner; confidence: AttributionConfidence }> {
  const results: Array<{ owner: AttributionOwner; confidence: AttributionConfidence }> = hunks.map(() => ({
    owner: transition.defaultOwner,
    confidence: "inferred",
  }));
  if (hunks.length === 0) return results;

  // Candidate turns: turns covering this transition OR starting just before/during this gap (late turn_start)
  const candidateTurns = turns.filter(
    (t) =>
      (t.startTs <= transition.toTs && t.endTs >= transition.fromTs) ||
      (t.startTs >= transition.fromTs && t.startTs <= transition.toTs)
  );
  const candidateTaskIds = new Set(candidateTurns.map((t) => t.taskId));
  const relevantEdits = fileEdits.filter(
    (fe) => fe.path === relPath && fe.ts >= transition.fromTs && fe.ts <= transition.toTs && candidateTaskIds.has(fe.taskId)
  );

  // Track which hunks each edit matches
  const hunkMatchedTasks = hunks.map(() => new Set<string>());
  const hunkMatchedRuns = hunks.map(() => new Map<string, string>());
  for (const fe of relevantEdits) {
    for (const edit of fe.edits) {
      const matchingIndices: number[] = [];
      for (let hi = 0; hi < hunks.length; hi++) {
        if (hunkMatchesEdit(hunks[hi], edit, fromLines)) {
          matchingIndices.push(hi);
        }
      }
      // Only attribute when this edit maps to a unique hunk in this transition
      if (matchingIndices.length === 1) {
        const hi = matchingIndices[0];
        hunkMatchedTasks[hi].add(fe.taskId);
        hunkMatchedRuns[hi].set(fe.taskId, fe.agentRunId);
      }
    }
  }

  for (let hi = 0; hi < hunks.length; hi++) {
    const tasks = Array.from(hunkMatchedTasks[hi]);
    if (tasks.length === 1) {
      results[hi] = {
        owner: { kind: "task", taskId: tasks[0], runId: hunkMatchedRuns[hi].get(tasks[0]) ?? null },
        confidence: "exact",
      };
    } else if (tasks.length > 1) {
      results[hi] = {
        owner: { kind: "ambiguous", candidates: tasks.sort() },
        confidence: "inferred",
      };
    } else if (transition.defaultOwner.kind === "task") {
      // Check if an agent COMMAND ran inside this single turn
      const hasCmd = commands.some(
        (c) =>
          c.taskId === (transition.defaultOwner as { kind: "task"; taskId: string }).taskId &&
          c.ts >= transition.fromTs &&
          c.ts <= transition.toTs
      );
      if (hasCmd) {
        results[hi] = { owner: transition.defaultOwner, confidence: "inferred" };
      }
    }
  }

  return results;
}

function ownerKey(o: AttributionOwner): string {
  if (o.kind === "task") return `task:${o.taskId}`;
  if (o.kind === "ambiguous") return `amb:${o.candidates.join(",")}`;
  return o.kind;
}

function hashFileStreamingSync(filePath: string): string {
  const fh = createHash("sha256");
  const chunkSize = 64 * 1024;
  const buf = Buffer.allocUnsafe(chunkSize);
  const fd = fs.openSync(filePath, "r");
  try {
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buf, 0, chunkSize, null)) > 0) {
      fh.update(buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return fh.digest("hex");
}

export function computeAttributionCacheKey(
  repoRoot: string,
  headSha: string | null,
  snapshots: SnapshotInput[],
  changes: RawWorkingChange[]
): string {
  const h = createHash("sha256");
  h.update(headSha ?? "NO_HEAD");
  h.update("\0");
  for (const s of snapshots) {
    h.update(`${s.id}:${s.treeHash ?? s.gitCommit}:${s.createdAt};`);
  }
  h.update("\0");
  for (const c of changes) {
    const abs = path.join(repoRoot, c.path);
    let contentDigest = "DELETED";
    try {
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink()) {
        contentDigest = `SYMLINK:${fs.readlinkSync(abs)}`;
      } else if (st.isFile()) {
        contentDigest =
          st.size <= MAX_LINE_REPLAY_BYTES
            ? createHash("sha256").update(fs.readFileSync(abs)).digest("hex")
            : hashFileStreamingSync(abs);
      }
    } catch {
      /* deleted */
    }
    h.update(`${c.path}:${c.changeKind}:${c.newMode ?? ""}:${contentDigest};`);
  }
  return h.digest("hex");
}

function formatUnifiedPatchForTask(file: FileAttribution, targetTaskId?: string): string {
  const matchingHunks = targetTaskId
    ? file.hunks.filter((h) =>
        h.lines.some((l) => l.owner.kind === "task" && l.owner.taskId === targetTaskId)
      )
    : file.hunks;
  if (matchingHunks.length === 0) return "";
  const out: string[] = [`--- a/${file.oldPath ?? file.path}`, `+++ b/${file.path}`];
  for (const h of matchingHunks) {
    out.push(`@@ -${h.oldStart},${h.oldCount} +${h.newStart},${h.newCount} @@`);
    for (const l of h.lines) {
      if (targetTaskId && !(l.owner.kind === "task" && l.owner.taskId === targetTaskId)) continue;
      out.push(`${l.kind === "del" ? "-" : "+"}${l.text}`);
    }
  }
  return out.join("\n");
}

export function computeWorkingTreeAttribution(opts: ComputeAttributionOptions): RepoAttributionResult {
  const { repoRoot, snapshots, events } = opts;
  const maxSnapshots = opts.maxSnapshots ?? Number(process.env.AIWORK_ATTRIBUTION_MAX_SNAPSHOTS ?? 200);
  const maxDays = opts.maxDays ?? Number(process.env.AIWORK_ATTRIBUTION_MAX_DAYS ?? 14);
  const cutoffTs = Date.now() - maxDays * 86_400_000;

  const headSha = resolveHeadSha(repoRoot);
  const headTree = headSha ? resolveTreeFromCommitOrHash(repoRoot, null, headSha) ?? EMPTY_TREE_OID : EMPTY_TREE_OID;

  const boundedSnapshots = snapshots
    .filter((s) => s.createdAt >= cutoffTs)
    .slice(-maxSnapshots);

  const changes = detectWorkingChanges(repoRoot, headTree);
  const cacheKey = computeAttributionCacheKey(repoRoot, headSha, boundedSnapshots, changes);
  if (opts.lookupCache) {
    const cached = opts.lookupCache(cacheKey);
    if (cached) {
      return { ...cached, fromCache: true };
    }
  }

  const turns = buildTurns(events);
  const { fileEdits, commands } = parseFileEditsAndCommands(repoRoot, events);

  // Build local snapshot chain
  const validSnaps: Array<SnapshotInput & { resolvedTree: string }> = [];
  for (const s of boundedSnapshots) {
    const resolvedTree = resolveTreeFromCommitOrHash(repoRoot, s.treeHash, s.gitCommit);
    if (resolvedTree) {
      validSnaps.push({ ...s, resolvedTree });
    }
  }

  // Pair snapshots into ordered transitions
  const transitions: Transition[] = [];
  let prevTree = headTree;
  let prevTs = 0;

  for (let i = 0; i < validSnaps.length; i++) {
    const cur = validSnaps[i];
    if (cur.resolvedTree !== prevTree) {
      const coveringTurns = turns.filter((t) => t.startTs <= cur.createdAt && t.endTs >= prevTs);
      const uniqueTasks = Array.from(new Set(coveringTurns.map((t) => t.taskId)));
      let defaultOwner: AttributionOwner = { kind: "outside_agent" };

      if (cur.kind === "turn_end" && i > 0 && validSnaps[i - 1].kind === "turn_start" && validSnaps[i - 1].taskId === cur.taskId) {
        if (uniqueTasks.length <= 1) {
          defaultOwner = { kind: "task", taskId: cur.taskId, runId: cur.agentRunId };
        } else {
          defaultOwner = { kind: "ambiguous", candidates: uniqueTasks.sort() };
        }
      } else if (cur.kind !== "turn_start" && uniqueTasks.length === 1) {
        const matchingTurn = coveringTurns[0];
        if (cur.taskId === uniqueTasks[0] && matchingTurn) {
          defaultOwner = { kind: "task", taskId: cur.taskId, runId: cur.agentRunId ?? matchingTurn.agentRunId };
        }
      } else if (uniqueTasks.length > 1) {
        defaultOwner = { kind: "ambiguous", candidates: uniqueTasks.sort() };
      }

      transitions.push({
        id: cur.id,
        fromTree: prevTree,
        toTree: cur.resolvedTree,
        fromTs: prevTs,
        toTs: cur.createdAt,
        defaultOwner,
        coveringTurns,
      });
    }
    prevTree = cur.resolvedTree;
    prevTs = cur.createdAt;
  }

  // Final transition: last local snapshot -> current working tree
  transitions.push({
    id: "worktree",
    fromTree: prevTree,
    toTree: "WORKTREE",
    fromTs: prevTs,
    toTs: Date.now() + 60_000,
    defaultOwner: { kind: "outside_agent" },
    coveringTurns: turns.filter((t) => t.endTs >= prevTs),
  });

  const files: FileAttribution[] = [];
  const skippedSubmodules: string[] = [];

  for (const ch of changes) {
    if (ch.isSubmodule) {
      skippedSubmodules.push(ch.path);
      continue;
    }

    // Binary, symlink, or oversized file: whole-file attribution
    const headInfo = ch.isUntracked ? { lines: [], tooLarge: false } : readBlobLinesFromTree(repoRoot, headTree, ch.oldPath ?? ch.path);
    if (ch.isBinary || ch.isSymlink || headInfo.tooLarge) {
      const touchingTasks = new Set<string>();
      for (const fe of fileEdits) {
        if (fe.path === ch.path) touchingTasks.add(fe.taskId);
      }
      for (const s of validSnaps) {
        const h = getTreeToTreeHunks(repoRoot, headTree, s.resolvedTree, ch.path, ch.oldPath);
        if (h.length > 0) touchingTasks.add(s.taskId);
      }
      let wholeOwner: AttributionOwner = { kind: "outside_agent" };
      let wholeConf: AttributionConfidence = "inferred";
      if (touchingTasks.size === 1) {
        const tid = Array.from(touchingTasks)[0];
        wholeOwner = { kind: "task", taskId: tid, runId: null };
        wholeConf = fileEdits.some((fe) => fe.path === ch.path && fe.taskId === tid) ? "exact" : "inferred";
      } else if (touchingTasks.size > 1) {
        wholeOwner = { kind: "ambiguous", candidates: Array.from(touchingTasks).sort() };
      }

      files.push({
        path: ch.path,
        oldPath: ch.oldPath,
        changeKind: ch.changeKind,
        isUntracked: ch.isUntracked,
        isBinary: ch.isBinary,
        isSymlink: ch.isSymlink,
        isSubmodule: false,
        modeChanged: ch.modeChanged,
        oldMode: ch.oldMode,
        newMode: ch.newMode,
        hunks: [],
        wholeFileOwner: wholeOwner,
        wholeFileConfidence: wholeConf,
        addedCount: 0,
        removedCount: 0,
        ambiguousCount: wholeOwner.kind === "ambiguous" ? 1 : 0,
        outsideAgentCount: wholeOwner.kind === "outside_agent" ? 1 : 0,
        dependsOn: [],
        entangledWith: [],
        patchText: "",
      });
      continue;
    }

    // Initialize canonical line array from HEAD
    const lines: LineNode[] = headInfo.lines.map((text, idx) => ({
      id: `head:${idx}`,
      text,
      owner: { kind: "baseline" },
      confidence: "exact",
      originTaskId: null,
      dependsOn: [],
    }));
    const deletions: DeletedMarker[] = [];
    let insCounter = 0;

    // Replay each transition chronologically
    for (const tr of transitions) {
      const hunks =
        tr.toTree === "WORKTREE"
          ? getTreeToWorktreeHunks(repoRoot, tr.fromTree, ch.path, ch.isUntracked, ch.oldPath)
          : getTreeToTreeHunks(repoRoot, tr.fromTree, tr.toTree, ch.path, ch.oldPath);

      if (hunks.length === 0) continue;

      const fromLines = lines.map((l) => l.text);
      const resolved = resolveHunkOwnersForTransition(tr, ch.path, hunks, fromLines, fileEdits, commands, turns);

      // Detect unique 1:1 line movement within this transition on this file
      const allRemovedInTr: Array<{ text: string; node: LineNode }> = [];
      const allAddedTextsInTr: string[] = [];
      let peekOffset = 0;
      for (const h of hunks) {
        const idx0 = h.oldCount === 0 ? h.oldStart : h.oldStart - 1;
        const start = idx0 + peekOffset;
        for (let r = 0; r < h.oldCount; r++) {
          if (lines[start + r]) {
            allRemovedInTr.push({ text: lines[start + r].text, node: lines[start + r] });
          }
        }
        allAddedTextsInTr.push(...h.addedLines);
        peekOffset += h.newCount - h.oldCount;
      }

      const removedFreq = new Map<string, LineNode[]>();
      for (const item of allRemovedInTr) {
        const arr = removedFreq.get(item.text) ?? [];
        arr.push(item.node);
        removedFreq.set(item.text, arr);
      }
      const addedFreq = new Map<string, number>();
      for (const t of allAddedTextsInTr) {
        addedFreq.set(t, (addedFreq.get(t) ?? 0) + 1);
      }

      let lineOffset = 0;
      for (let hi = 0; hi < hunks.length; hi++) {
        const h = hunks[hi];
        const { owner: rawOwner, confidence } = resolved[hi];
        const idx0 = h.oldCount === 0 ? h.oldStart : h.oldStart - 1;
        const spliceIdx = Math.max(0, Math.min(lines.length, idx0 + lineOffset));

        const removedNodes = lines.splice(spliceIdx, h.oldCount);
        const afterLineId = spliceIdx > 0 ? lines[spliceIdx - 1]?.id ?? null : null;

        for (const rNode of removedNodes) {
          const deps = new Set(rNode.dependsOn);
          if (rNode.originTaskId && (rawOwner.kind !== "task" || rawOwner.taskId !== rNode.originTaskId)) {
            deps.add(rNode.originTaskId);
          }
          deletions.push({
            afterLineId,
            text: rNode.text,
            deletedBy: rawOwner,
            confidence,
            originTaskId: rNode.originTaskId,
            dependsOn: Array.from(deps).sort(),
          });
        }

        const newNodes: LineNode[] = h.addedLines.map((text) => {
          let lineOwner = rawOwner;
          let originTaskId = rawOwner.kind === "task" ? rawOwner.taskId : null;
          const deps = new Set<string>();

          // Direct replacement dependency
          for (const rNode of removedNodes) {
            for (const d of rNode.dependsOn) deps.add(d);
            if (rNode.originTaskId && (rawOwner.kind !== "task" || rawOwner.taskId !== rNode.originTaskId)) {
              deps.add(rNode.originTaskId);
            }
          }

          // Check 1:1 unique move vs ambiguous repeated-line move
          const remList = removedFreq.get(text);
          const addCount = addedFreq.get(text) ?? 0;
          if (remList && remList.length === 1 && addCount === 1) {
            const movedFrom = remList[0];
            if (movedFrom.originTaskId) {
              originTaskId = movedFrom.originTaskId;
              if (rawOwner.kind === "task" && rawOwner.taskId !== movedFrom.originTaskId) {
                deps.add(movedFrom.originTaskId);
              }
            }
            for (const d of movedFrom.dependsOn) deps.add(d);
          } else if (remList && (remList.length > 1 || addCount > 1)) {
            // Repeated identical line moved/reordered: preserve ambiguity if multiple origins exist
            const candidateOrigins = Array.from(
              new Set(remList.map((n) => n.originTaskId).filter((x): x is string => Boolean(x)))
            );
            if (candidateOrigins.length > 1 || (candidateOrigins.length === 1 && rawOwner.kind === "task" && candidateOrigins[0] !== rawOwner.taskId)) {
              const allCands = new Set(candidateOrigins);
              if (rawOwner.kind === "task") allCands.add(rawOwner.taskId);
              lineOwner = { kind: "ambiguous", candidates: Array.from(allCands).sort() };
            }
          }

          return {
            id: `${tr.id}:ins:${++insCounter}`,
            text,
            owner: lineOwner,
            confidence,
            originTaskId,
            dependsOn: Array.from(deps).sort(),
          };
        });

        lines.splice(spliceIdx, 0, ...newNodes);
        lineOffset += h.newCount - h.oldCount;
      }
    }

    // Coverage-gap fallback: if no snapshots existed to attribute lines and everything fell into outside_agent,
    // check whether exactly 1 task has FILE_EDIT / COMMAND evidence for this file.
    if (validSnaps.length === 0) {
      const fileTasks = Array.from(
        new Set(fileEdits.filter((fe) => fe.path === ch.path).map((fe) => fe.taskId))
      );
      if (fileTasks.length > 1) {
        for (const l of lines) {
          if (l.owner.kind !== "baseline") {
            l.owner = { kind: "ambiguous", candidates: [...fileTasks].sort() };
            l.confidence = "inferred";
          }
        }
        for (const d of deletions) {
          d.deletedBy = { kind: "ambiguous", candidates: [...fileTasks].sort() };
          d.confidence = "inferred";
        }
      }
    }

    // Project onto final HEAD -> WORKTREE U0 hunks
    const finalHunksRaw = getTreeToWorktreeHunks(repoRoot, headTree, ch.path, ch.isUntracked, ch.oldPath);
    const attributedHunks: HunkAttribution[] = [];
    const fileDeps = new Set<string>();
    const fileEntangled = new Set<string>();
    let addedCount = 0;
    let removedCount = 0;
    let ambiguousCount = 0;
    let outsideAgentCount = 0;

    // Index final surviving lines by 1-based working-tree line number and deleted baseline lines by HEAD line number
    const survivingHeadIds = new Set(lines.filter((l) => l.id.startsWith("head:")).map((l) => l.id));
    const delByTextQueue = new Map<string, DeletedMarker[]>();
    for (const d of deletions) {
      // Only deletions of HEAD lines appear in HEAD -> WORKTREE
      const arr = delByTextQueue.get(d.text) ?? [];
      arr.push(d);
      delByTextQueue.set(d.text, arr);
    }

    for (const fh of finalHunksRaw) {
      const hunkLines: AttributedLine[] = [];
      const tasksInHunk = new Set<string>();
      const hunkDeps = new Set<string>();

      for (let r = 0; r < fh.removedLines.length; r++) {
        const headLineNo = fh.oldStart + r;
        const headId = `head:${headLineNo - 1}`;
        const txt = fh.removedLines[r];
        const candidates = delByTextQueue.get(txt);
        const marker = candidates && candidates.length > 0 ? candidates.shift()! : undefined;
        const delOwner: AttributionOwner = marker?.deletedBy ?? { kind: "outside_agent" };
        const delConf: AttributionConfidence = marker?.confidence ?? "inferred";
        const deps = marker?.dependsOn ?? [];
        if (delOwner.kind === "task") tasksInHunk.add(delOwner.taskId);
        if (delOwner.kind === "ambiguous") ambiguousCount++;
        if (delOwner.kind === "outside_agent") outsideAgentCount++;
        removedCount++;
        for (const dep of deps) {
          hunkDeps.add(dep);
          fileDeps.add(dep);
        }
        hunkLines.push({
          kind: "del",
          lineNumber: survivingHeadIds.has(headId) ? headLineNo : headLineNo,
          text: txt,
          owner: delOwner,
          confidence: delConf,
          originTaskId: marker?.originTaskId ?? null,
          dependsOn: deps,
        });
      }

      for (let a = 0; a < fh.addedLines.length; a++) {
        const wtLineNo = fh.newStart + a;
        const node = lines[wtLineNo - 1];
        const addOwner: AttributionOwner = node?.owner ?? { kind: "outside_agent" };
        const addConf: AttributionConfidence = node?.confidence ?? "inferred";
        const deps = node?.dependsOn ?? [];
        if (addOwner.kind === "task") tasksInHunk.add(addOwner.taskId);
        if (addOwner.kind === "ambiguous") ambiguousCount++;
        if (addOwner.kind === "outside_agent") outsideAgentCount++;
        addedCount++;
        for (const dep of deps) {
          hunkDeps.add(dep);
          fileDeps.add(dep);
        }
        hunkLines.push({
          kind: "add",
          lineNumber: wtLineNo,
          text: fh.addedLines[a],
          owner: addOwner,
          confidence: addConf,
          originTaskId: node?.originTaskId ?? null,
          dependsOn: deps,
        });
      }

      const taskList = Array.from(tasksInHunk).sort();
      const entangled = taskList.length > 1 ? taskList : [];
      for (const et of entangled) fileEntangled.add(et);

      attributedHunks.push({
        path: ch.path,
        oldStart: fh.oldStart,
        oldCount: fh.oldCount,
        newStart: fh.newStart,
        newCount: fh.newCount,
        lines: hunkLines,
        entangledWith: entangled,
        dependsOn: Array.from(hunkDeps).sort(),
      });
    }

    const fa: FileAttribution = {
      path: ch.path,
      oldPath: ch.oldPath,
      changeKind: ch.changeKind,
      isUntracked: ch.isUntracked,
      isBinary: false,
      isSymlink: false,
      isSubmodule: false,
      modeChanged: ch.modeChanged,
      oldMode: ch.oldMode,
      newMode: ch.newMode,
      hunks: attributedHunks,
      addedCount,
      removedCount,
      ambiguousCount,
      outsideAgentCount,
      dependsOn: Array.from(fileDeps).sort(),
      entangledWith: Array.from(fileEntangled).sort(),
      patchText: "",
    };
    fa.patchText = formatUnifiedPatchForTask(fa);
    files.push(fa);
  }

  // Aggregate byTask, outsideAgent, ambiguous
  const byTask: Record<string, TaskAttributionSummary> = {};
  const outsideFiles = new Set<string>();
  let outsideAdd = 0;
  let outsideDel = 0;
  const ambFiles = new Set<string>();
  let ambAdd = 0;
  let ambDel = 0;

  const ensureTaskSummary = (taskId: string): TaskAttributionSummary => {
    if (!byTask[taskId]) {
      byTask[taskId] = {
        taskId,
        files: [],
        addedLines: 0,
        removedLines: 0,
        hunks: 0,
        dependsOn: [],
        entangledWith: [],
      };
    }
    return byTask[taskId];
  };

  for (const f of files) {
    if (f.wholeFileOwner) {
      if (f.wholeFileOwner.kind === "task") {
        const s = ensureTaskSummary(f.wholeFileOwner.taskId);
        if (!s.files.includes(f.path)) s.files.push(f.path);
      } else if (f.wholeFileOwner.kind === "outside_agent") {
        outsideFiles.add(f.path);
      } else if (f.wholeFileOwner.kind === "ambiguous") {
        ambFiles.add(f.path);
      }
      continue;
    }

    const fileTasks = new Map<string, { add: number; del: number; hunks: number; deps: Set<string>; ent: Set<string> }>();
    for (const h of f.hunks) {
      const hunkTasks = new Set<string>();
      for (const l of h.lines) {
        if (l.owner.kind === "task") {
          hunkTasks.add(l.owner.taskId);
          const cur = fileTasks.get(l.owner.taskId) ?? { add: 0, del: 0, hunks: 0, deps: new Set(), ent: new Set() };
          if (l.kind === "add") cur.add++;
          else cur.del++;
          for (const d of l.dependsOn) cur.deps.add(d);
          fileTasks.set(l.owner.taskId, cur);
        } else if (l.owner.kind === "outside_agent") {
          outsideFiles.add(f.path);
          if (l.kind === "add") outsideAdd++;
          else outsideDel++;
        } else if (l.owner.kind === "ambiguous") {
          ambFiles.add(f.path);
          if (l.kind === "add") ambAdd++;
          else ambDel++;
        }
      }
      for (const tid of hunkTasks) {
        const cur = fileTasks.get(tid)!;
        cur.hunks++;
        for (const other of h.entangledWith) {
          if (other !== tid) cur.ent.add(other);
        }
      }
    }

    for (const [tid, stats] of fileTasks.entries()) {
      const s = ensureTaskSummary(tid);
      if (!s.files.includes(f.path)) s.files.push(f.path);
      s.addedLines += stats.add;
      s.removedLines += stats.del;
      s.hunks += stats.hunks;
      s.dependsOn = Array.from(new Set([...s.dependsOn, ...stats.deps])).sort();
      s.entangledWith = Array.from(new Set([...s.entangledWith, ...stats.ent])).sort();
    }
  }

  return {
    repoRoot,
    headSha,
    cacheKey,
    fromCache: false,
    computedAt: Date.now(),
    files,
    byTask,
    outsideAgent: { files: Array.from(outsideFiles).sort(), addedLines: outsideAdd, removedLines: outsideDel },
    ambiguous: { files: Array.from(ambFiles).sort(), addedLines: ambAdd, removedLines: ambDel },
    skippedSubmodules,
  };
}

export function buildTaskPatch(result: RepoAttributionResult, taskId: string): string {
  const patches: string[] = [];
  for (const f of result.files) {
    const p = formatUnifiedPatchForTask(f, taskId);
    if (p) patches.push(p);
  }
  return patches.join("\n");
}

export { ownerKey };
