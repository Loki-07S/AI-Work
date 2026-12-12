import { resolveRepoTopLevel, runGit } from "./common.js";
import { listSnapshotRefs } from "./snapshot.js";

export type CheckpointRefMeta = {
  id: string;
  taskId: string;
  kind: string;
  label: string | null;
  snapshotRef: string | null;
  createdAt: number;
};

export type PruneResult = {
  repoRoot: string;
  deletedRefs: string[];
  keptRefs: string[];
};

const KEEP_KINDS = new Set(["manual", "tests_passed", "commit"]);
const TURN_KINDS = new Set(["turn_start", "turn_end"]);

export function getRetentionDays(): number {
  const raw = Number(process.env.AIWORK_SNAPSHOT_RETENTION_DAYS ?? 14);
  return Number.isFinite(raw) && raw > 0 ? raw : 14;
}

export function pruneSnapshots(
  repoPath: string,
  checkpoints: CheckpointRefMeta[],
  opts: { dryRun?: boolean; retentionDays?: number; nowMs?: number } = {}
): PruneResult {
  const repoRoot = resolveRepoTopLevel(repoPath);
  if (!repoRoot) throw new Error(`Not a git repository: ${repoPath}`);

  const now = opts.nowMs ?? Date.now();
  const days = opts.retentionDays ?? getRetentionDays();
  const cutoff = now - days * 24 * 60 * 60 * 1000;

  // Group checkpoints by task to protect the last 20 turn snapshots per task & newest pre_restore
  const byTask = new Map<string, CheckpointRefMeta[]>();
  let newestPreRestoreRef: string | null = null;
  let newestPreRestoreTs = -1;

  for (const cp of checkpoints) {
    if (!byTask.has(cp.taskId)) byTask.set(cp.taskId, []);
    byTask.get(cp.taskId)!.push(cp);
    if (cp.kind === "pre_restore" && cp.snapshotRef && cp.createdAt > newestPreRestoreTs) {
      newestPreRestoreTs = cp.createdAt;
      newestPreRestoreRef = cp.snapshotRef;
    }
  }

  const protectedRefs = new Set<string>();
  if (newestPreRestoreRef) protectedRefs.add(newestPreRestoreRef);

  for (const list of byTask.values()) {
    const sorted = [...list].sort((a, b) => b.createdAt - a.createdAt);
    let turnKept = 0;
    for (const cp of sorted) {
      if (!cp.snapshotRef) continue;
      if (KEEP_KINDS.has(cp.kind) || (cp.label && cp.label.trim().length > 0 && cp.kind !== "turn_start" && cp.kind !== "turn_end")) {
        protectedRefs.add(cp.snapshotRef);
        continue;
      }
      if (cp.kind === "pre_restore") {
        // Keep pre_restore if within retention or newest overall
        if (cp.createdAt >= cutoff || cp.snapshotRef === newestPreRestoreRef) {
          protectedRefs.add(cp.snapshotRef);
        }
        continue;
      }
      if (TURN_KINDS.has(cp.kind)) {
        if (turnKept < 20 || cp.createdAt >= cutoff || (cp.label && cp.label.trim().length > 0)) {
          protectedRefs.add(cp.snapshotRef);
          turnKept++;
        }
      }
    }
  }

  const existingRefs = listSnapshotRefs(repoRoot);
  const deletedRefs: string[] = [];
  const keptRefs: string[] = [];

  for (const { ref } of existingRefs) {
    if (protectedRefs.has(ref)) {
      keptRefs.push(ref);
      continue;
    }
    // Check if ref belongs to a known turn checkpoint older than cutoff, or is orphaned and old
    const matched = checkpoints.find((c) => c.snapshotRef === ref);
    if (matched && !TURN_KINDS.has(matched.kind) && matched.kind !== "pre_restore") {
      keptRefs.push(ref);
      continue;
    }
    if (matched && matched.createdAt >= cutoff) {
      keptRefs.push(ref);
      continue;
    }
    deletedRefs.push(ref);
    if (!opts.dryRun) {
      runGit(repoRoot, ["update-ref", "-d", ref], { allowNonZero: true });
    }
  }

  return { repoRoot, deletedRefs, keptRefs };
}
