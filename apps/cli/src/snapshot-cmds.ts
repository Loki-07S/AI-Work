import os from "node:os";
import readline from "node:readline";
import {
  createCheckpoint,
  emitCheckpointEvent,
  getActiveTaskId,
  getCheckpoint,
  getCommittedStagingSessionByTree,
  getLatestPreRestoreCheckpoint,
  getTaskTouchedPaths,
  listAllCheckpointsForProject,
  listCheckpoints,
  listTasks,
  openSqlite,
  resolveTaskId,
  updateStagingSessionState,
  type SqliteDb,
} from "@aiwork/db";
import {
  applyRestore,
  approxSnapshotsSizeBytes,
  checkGitInstalled,
  checkRepoSafeForRestore,
  commitExists,
  diffSnapshot,
  diffTreesChangedPaths,
  listMirrorRemotes,
  listSnapshotRefs,
  previewRestore,
  pruneSnapshots,
  readSnapshotStatus,
  resolveGitRootsForPaths,
  resolveRepoTopLevel,
  runGit,
  snapshotWorkingTree,
  type RestoreMode,
  type RestorePreview,
  type SnapshotTrigger,
} from "@aiwork/git";

function withDb<T>(projectRoot: string, fn: (client: SqliteDb, projectId: string) => T): T {
  const client = openSqlite(projectRoot);
  try {
    const row = client.sqlite.prepare(`SELECT id FROM projects LIMIT 1`).get() as
      | { id: string }
      | undefined;
    if (!row) {
      throw new Error("Project not initialized. Run: aiwork init");
    }
    return fn(client, row.id);
  } finally {
    client.sqlite.close();
  }
}

async function promptLine(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (ans) => {
      rl.close();
      resolve(ans.trim());
    });
  });
}

export function snapshotCmd(
  projectRoot: string,
  label?: string,
  opts: { quiet?: boolean; gitDir?: string } = {}
): void {
  withDb(projectRoot, (client, projectId) => {
    const taskId = getActiveTaskId(client) ?? listTasks(client, projectId)[0]?.id ?? null;
    if (!taskId) {
      console.error("No active task to attach snapshot to.");
      process.exitCode = 1;
      return;
    }

    const touched = getTaskTouchedPaths(client, taskId);
    const repoRoots = opts.gitDir
      ? [resolveRepoTopLevel(opts.gitDir) ?? opts.gitDir]
      : resolveGitRootsForPaths(projectRoot, touched);

    if (repoRoots.length === 0) {
      console.error("Not a git repository.");
      process.exitCode = 1;
      return;
    }

    const latest = listCheckpoints(client, taskId, { includeTurn: true })[0] as
      | { treeHash?: string | null; gitCommit?: string | null }
      | undefined;

    let createdCount = 0;
    for (const repoRoot of repoRoots) {
      let res;
      try {
        res = snapshotWorkingTree(repoRoot, {
          projectId,
          taskId,
          trigger: "manual",
          label: label ?? null,
          prevTree: latest?.treeHash ?? null,
          prevSnapshotCommit: latest?.gitCommit ?? null,
        });
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
        return;
      }
      if (!res) {
        if (!opts.quiet) console.log(`Working tree unchanged in ${repoRoot}.`);
        continue;
      }

      const id = createCheckpoint(client, {
        projectId,
        taskId,
        gitCommit: res.commit,
        gitBranch: res.branch,
        dirty: res.stats.totalChanged > 0,
        label: label ?? null,
        kind: "manual",
        snapshotRef: res.ref,
        treeHash: res.tree,
        trigger: "manual",
        statsJson: JSON.stringify(res.stats),
        skippedJson: res.skipped.length > 0 ? JSON.stringify(res.skipped) : null,
      });

      emitCheckpointEvent(client, {
        projectId,
        taskId,
        type: "CHECKPOINT",
        summary: label ? `Snapshot: ${label}` : `Snapshot ${id.slice(0, 10)}`,
        payload: {
          checkpointId: id,
          kind: "manual",
          commit: res.commit,
          changed: res.stats.totalChanged,
          skipped: res.skipped.length,
        },
      });

      createdCount++;
      if (!opts.quiet) {
        console.log(`Snapshot ${id.slice(0, 10)} (${res.commit.slice(0, 10)})`);
        console.log(`  repo:    ${repoRoot}`);
        console.log(`  changed: ${res.stats.totalChanged} file(s)`);
        if (res.skipped.length > 0) {
          console.log(`  skipped: ${res.skipped.map((s) => `${s.path} (${s.reason})`).join(", ")}`);
        }
      }
    }
    void createdCount;
  });
}

export function checkpointsListV2Cmd(
  projectRoot: string,
  taskId?: string,
  opts: { all?: boolean } = {}
): void {
  withDb(projectRoot, (client, projectId) => {
    const rawId = taskId ?? getActiveTaskId(client) ?? listTasks(client, projectId)[0]?.id;
    if (!rawId) {
      console.error("No active task.");
      process.exitCode = 1;
      return;
    }
    const id = resolveTaskId(client, projectId, rawId) ?? rawId;
    const cps = listCheckpoints(client, id, { includeTurn: opts.all });
    if (cps.length === 0) {
      console.log(`No checkpoints for task ${id.slice(0, 10)}.`);
      return;
    }
    const repoRoot = resolveRepoTopLevel(projectRoot);
    for (const c of cps) {
      const kind = (c as { kind?: string }).kind ?? "commit";
      let changed = 0;
      const statsJson = (c as { statsJson?: string | null }).statsJson;
      if (statsJson) {
        try {
          changed = Number((JSON.parse(statsJson) as { totalChanged?: number }).totalChanged ?? 0);
        } catch {
          /* ignore */
        }
      }
      const local = repoRoot ? commitExists(repoRoot, c.gitCommit) : false;
      const when = new Date(c.createdAt).toLocaleString();
      console.log(
        `${c.id.slice(0, 10)}  ${c.gitCommit.slice(0, 10)}  ${kind.padEnd(12)}  changed=${String(changed).padStart(3)}  local=${local ? "yes" : "no "}  ${when}  ${c.label ?? ""}`
      );
    }
  });
}

export function checkpointDiffCmd(
  projectRoot: string,
  id1: string,
  id2?: string,
  opts: { stat?: boolean; gitDir?: string } = {}
): void {
  withDb(projectRoot, (client) => {
    const cp1 = getCheckpoint(client, id1);
    if (!cp1) {
      console.error("Checkpoint not found.");
      process.exitCode = 1;
      return;
    }
    const cp2 = id2 ? getCheckpoint(client, id2) : undefined;
    if (id2 && !cp2) {
      console.error(`Second checkpoint not found: ${id2}`);
      process.exitCode = 1;
      return;
    }
    const gitRoot = opts.gitDir ?? resolveRepoTopLevel(projectRoot);
    if (!gitRoot) {
      console.error("Not a git repository.");
      process.exitCode = 1;
      return;
    }
    for (const cp of cp2 ? [cp1, cp2] : [cp1]) {
      if (!commitExists(gitRoot, cp.gitCommit)) {
        const task = client.sqlite
          .prepare(`SELECT author_name as authorName, author_user_id as authorUserId FROM tasks WHERE id = ?`)
          .get(cp.taskId) as { authorName?: string | null; authorUserId?: string | null } | undefined;
        const author = task?.authorName ?? task?.authorUserId ?? "the author";
        const kind = (cp as { kind?: string }).kind ?? "commit";
        console.error(
          kind === "commit" && !(cp as { snapshotRef?: string | null }).snapshotRef
            ? "Commit not found locally. Run: git fetch"
            : `Snapshot exists only on ${author}'s machine`
        );
        process.exitCode = 1;
        return;
      }
    }
    const out = diffSnapshot(gitRoot, cp1.gitCommit, cp2?.gitCommit ?? null, { stat: opts.stat });
    process.stdout.write(out || "(no differences)\n");
  });
}

function printRestorePreview(p: RestorePreview): void {
  console.log(`Restore preview (mode=${p.mode}, target=${p.snapshotCommit.slice(0, 10)}):`);
  if (p.mode === "to-branch") {
    console.log(`  Create branch '${p.branchName}' at ${p.snapshotCommit.slice(0, 10)} (working tree unchanged).`);
    return;
  }
  console.log(`  Files to restore (${p.toRestore.length}):`);
  for (const f of p.toRestore) console.log(`    ~ ${f}`);
  console.log(`  Files to delete (${p.toDelete.length}):`);
  for (const f of p.toDelete) console.log(`    - ${f}`);
  if (p.leftAlone.length > 0) {
    console.log(`  Files left alone (${p.leftAlone.length}):`);
    for (const f of p.leftAlone.slice(0, 15)) console.log(`    = ${f}`);
    if (p.leftAlone.length > 15) console.log(`    ... and ${p.leftAlone.length - 15} more`);
  }
  if (p.skipped.length > 0) {
    console.log(`  Files skipped/protected (${p.skipped.length}):`);
    for (const f of p.skipped) console.log(`    ! ${f}`);
  }
  if (p.otherAuthorConflicts.length > 0) {
    console.log(`  WARNING: Files modified by other authors since checkpoint base (${p.otherAuthorConflicts.length}):`);
    for (const c of p.otherAuthorConflicts) {
      console.log(`    * ${c.path} (${c.commit} by ${c.author}: ${c.subject})`);
    }
  }
  if (p.commitsSinceBase.length > 0) {
    console.log(`  WARNING: ${p.commitsSinceBase.length} commit(s) made since checkpoint base:`);
    for (const cm of p.commitsSinceBase) {
      console.log(`    * ${cm.commit} (${cm.author}): ${cm.subject} [${cm.files.join(", ")}]`);
    }
  }
}

export async function restoreSnapshotCmd(
  projectRoot: string,
  checkpointId?: string,
  opts: {
    files?: string[];
    all?: boolean;
    toBranch?: string;
    dryRun?: boolean;
    yes?: boolean;
    undo?: boolean;
    keepTheirs?: boolean;
    gitDir?: string;
  } = {}
): Promise<void> {
  const client = openSqlite(projectRoot);
  try {
    const projRow = client.sqlite.prepare(`SELECT id FROM projects LIMIT 1`).get() as
      | { id: string }
      | undefined;
    if (!projRow) {
      console.error("Project not initialized. Run: aiwork init");
      process.exitCode = 1;
      return;
    }
    const projectId = projRow.id;

    const cp = opts.undo
      ? getLatestPreRestoreCheckpoint(client, projectId)
      : checkpointId
        ? getCheckpoint(client, checkpointId)
        : undefined;

    if (!cp) {
      console.error(opts.undo ? "No pre_restore checkpoint found to undo." : "Checkpoint not found.");
      process.exitCode = 1;
      return;
    }

    const gitRoot = opts.gitDir ?? resolveRepoTopLevel(projectRoot);
    if (!gitRoot) {
      console.error("Not a git repository.");
      process.exitCode = 1;
      return;
    }

    if (!commitExists(gitRoot, cp.gitCommit)) {
      const task = client.sqlite
        .prepare(`SELECT author_name as authorName, author_user_id as authorUserId FROM tasks WHERE id = ?`)
        .get(cp.taskId) as { authorName?: string | null; authorUserId?: string | null } | undefined;
      const author = task?.authorName ?? task?.authorUserId ?? "the author";
      const kind = (cp as { kind?: string }).kind ?? "commit";
      console.error(
        kind === "commit" && !(cp as { snapshotRef?: string | null }).snapshotRef
          ? "Commit not found locally. Run: git fetch"
          : `Snapshot exists only on ${author}'s machine`
      );
      process.exitCode = 1;
      return;
    }

    const safe = checkRepoSafeForRestore(gitRoot);
    if (!safe.ok) {
      console.error(safe.reason);
      process.exitCode = 1;
      return;
    }

    const mode: RestoreMode = opts.toBranch
      ? "to-branch"
      : opts.files && opts.files.length > 0
        ? "files"
        : opts.all
          ? "all"
          : "task";

    const touched = mode === "task" ? getTaskTouchedPaths(client, cp.taskId) : [];
    const preview = previewRestore(gitRoot, cp.gitCommit, {
      mode,
      taskTouchedPaths: touched,
      files: opts.files,
      baseHead: cp.gitCommit,
      branchName: opts.toBranch,
    });

    printRestorePreview(preview);

    if (opts.dryRun) {
      return;
    }

    if (!process.stdin.isTTY && !opts.yes) {
      console.error("Refusing restore in non-interactive terminal without --yes (or use --dry-run).");
      process.exitCode = 1;
      return;
    }

    const keepTheirsPaths = new Set<string>();

    if (!opts.yes) {
      if (mode === "all") {
        const typed = await promptLine(`Type "restore" to overwrite the entire working tree: `);
        if (typed !== "restore") {
          console.log("Restore cancelled.");
          return;
        }
      } else {
        const confirm = await promptLine("Apply restore? (y/N) ");
        if (!/^y(es)?$/i.test(confirm)) {
          console.log("Restore cancelled.");
          return;
        }
      }

      for (const c of preview.otherAuthorConflicts) {
        const ans = await promptLine(
          `Conflict on ${c.path} (touched by ${c.author}). [k]eep theirs or [r]estore checkpoint? (k/r) `
        );
        if (ans.toLowerCase().startsWith("k")) {
          keepTheirsPaths.add(c.path);
        }
      }
    } else if (opts.keepTheirs) {
      for (const c of preview.otherAuthorConflicts) {
        keepTheirsPaths.add(c.path);
      }
    }

    // Take pre_restore safety snapshot before modifying worktree
    let preRestoreId: string | null = null;
    if (mode !== "to-branch") {
      const preSnap = snapshotWorkingTree(gitRoot, {
        projectId,
        taskId: cp.taskId,
        trigger: "pre_restore",
        label: `pre_restore before ${cp.id.slice(0, 10)}`,
      });
      if (preSnap) {
        preRestoreId = createCheckpoint(client, {
          projectId,
          taskId: cp.taskId,
          gitCommit: preSnap.commit,
          gitBranch: preSnap.branch,
          dirty: preSnap.stats.totalChanged > 0,
          label: `pre_restore before ${cp.id.slice(0, 10)}`,
          kind: "pre_restore",
          snapshotRef: preSnap.ref,
          treeHash: preSnap.tree,
          trigger: "pre_restore",
          statsJson: JSON.stringify(preSnap.stats),
        });
      }
    }

    const result = applyRestore(preview, { keepTheirsPaths });

    emitCheckpointEvent(client, {
      projectId,
      taskId: cp.taskId,
      type: "CHECKPOINT_RESTORED",
      summary: `Restored checkpoint ${cp.id.slice(0, 10)} (${mode})`,
      payload: {
        checkpointId: cp.id,
        mode,
        restored: result.restored.length,
        deleted: result.deleted.length,
        keptTheirs: result.keptTheirs.length,
        preRestoreCheckpointId: preRestoreId,
      },
    });

    if (mode === "to-branch") {
      console.log(`Created branch ${opts.toBranch} at ${cp.gitCommit.slice(0, 10)}`);
      return;
    }

    console.log(
      `Restored ${result.restored.length} file(s), deleted ${result.deleted.length} file(s).`
    );
    if (preRestoreId) console.log(`Pre-restore safety checkpoint: ${preRestoreId.slice(0, 10)} (undo with: aiwork restore --undo)`);
    if (result.keptTheirs.length > 0) {
      console.log(`Kept theirs (${result.keptTheirs.length}): ${result.keptTheirs.join(", ")}`);
    }
    if (result.failed.length > 0) {
      for (const f of result.failed) {
        console.error(`Failed to write ${f.path}: ${f.error}`);
      }
      process.exitCode = 1;
    }
    if (result.verificationMismatches.length > 0) {
      console.error(
        `Verification mismatch on: ${result.verificationMismatches.join(", ")}`
      );
      process.exitCode = 1;
    }
  } finally {
    client.sqlite.close();
  }
}

export function snapshotsStatusCmd(projectRoot: string): void {
  const gitInfo = checkGitInstalled();
  if (!gitInfo.installed) {
    console.log("Git: not installed");
    return;
  }
  const repoRoot = resolveRepoTopLevel(projectRoot);
  if (!repoRoot) {
    console.log("Git: not a git repository");
    return;
  }
  const st = readSnapshotStatus(repoRoot);
  const refs = listSnapshotRefs(repoRoot);
  const sizeBytes = approxSnapshotsSizeBytes(repoRoot);
  console.log(`Repo:          ${repoRoot}`);
  console.log(`Mode:          ${st.mode}${st.degradedReason ? ` (${st.degradedReason})` : ""}`);
  console.log(`Last snapshot: ${st.lastSnapshotAt ? new Date(st.lastSnapshotAt).toLocaleString() : "never"}`);
  console.log(`Last duration: ${st.lastDurationMs != null ? `${st.lastDurationMs} ms` : "-"}`);
  console.log(`Pending:       ${st.pending ? "yes" : "no"}`);
  console.log(`Last error:    ${st.lastError ?? "none"}`);
  console.log(`Refs:          ${refs.length}`);
  console.log(`Approx size:   ${(sizeBytes / 1024).toFixed(1)} KB`);
}

export function snapshotTriggerCmd(
  projectRoot: string,
  opts: {
    trigger: SnapshotTrigger;
    taskId?: string;
    runId?: string;
    label?: string;
    gitDir?: string;
  }
): void {
  try {
    os.setPriority(0, os.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch {
    /* ignore */
  }
  withDb(projectRoot, (client, projectId) => {
    const taskId = opts.taskId ?? getActiveTaskId(client) ?? listTasks(client, projectId)[0]?.id ?? null;
    if (!taskId) return;

    const touched = getTaskTouchedPaths(client, taskId);
    const repoRoots = opts.gitDir
      ? [resolveRepoTopLevel(opts.gitDir) ?? opts.gitDir]
      : resolveGitRootsForPaths(projectRoot, touched);
    if (repoRoots.length === 0) return;

    for (const repoRoot of repoRoots) {
      const st = readSnapshotStatus(repoRoot);
      if (opts.trigger === "turn_start" && st.mode === "degraded") {
        continue;
      }

      const allTaskCps = listCheckpoints(client, taskId, { includeTurn: true }) as Array<{
        id: string;
        kind?: string;
        treeHash?: string | null;
        gitCommit?: string | null;
        createdAt: number;
      }>;

      const prevTurnEnd = allTaskCps.find((c) => c.kind === "turn_end");
      const prevTurnStart = allTaskCps.find((c) => c.kind === "turn_start");
      const latestCp = allTaskCps[0];

      if (opts.trigger === "turn_end") {
        const sinceTs = prevTurnEnd?.createdAt ?? prevTurnStart?.createdAt ?? 0;
        const hasEdits = Boolean(
          client.sqlite
            .prepare(`SELECT 1 FROM events WHERE task_id = ? AND type = 'FILE_EDIT' AND ts >= ? LIMIT 1`)
            .get(taskId, sinceTs)
        );
        if (!prevTurnStart && !hasEdits) {
          continue;
        }
      }

      let res = null;
      try {
        res = snapshotWorkingTree(repoRoot, {
          projectId,
          taskId,
          runId: opts.runId ?? null,
          trigger: opts.trigger,
          label: opts.label ?? null,
          prevTree: latestCp?.treeHash ?? null,
          prevSnapshotCommit: latestCp?.gitCommit ?? null,
        });
      } catch {
        // Failures are already recorded in snapshot status.json; never fail hooks
        continue;
      }

      let createdId: string | null = null;
      if (res) {
        createdId = createCheckpoint(client, {
          projectId,
          taskId,
          agentRunId: opts.runId ?? null,
          gitCommit: res.commit,
          gitBranch: res.branch,
          dirty: res.stats.totalChanged > 0,
          label: opts.label ?? null,
          kind: opts.trigger,
          snapshotRef: res.ref,
          treeHash: res.tree,
          runId: opts.runId ?? null,
          trigger: opts.trigger,
          statsJson: JSON.stringify(res.stats),
          skippedJson: res.skipped.length > 0 ? JSON.stringify(res.skipped) : null,
        });

        if (opts.trigger === "commit" || opts.trigger === "tests_passed") {
          emitCheckpointEvent(client, {
            projectId,
            taskId,
            agentRunId: opts.runId ?? null,
            type: "CHECKPOINT",
            summary: opts.label ? `Snapshot: ${opts.label}` : `Snapshot (${opts.trigger})`,
            payload: {
              checkpointId: createdId,
              kind: opts.trigger,
              commit: res.commit,
              changed: res.stats.totalChanged,
              skipped: res.skipped.length,
            },
          });
        }
      }

      // Phase 2 commit link: link commit to staged task only if HEAD^{tree} equals staged indexTreeHash
      if (opts.trigger === "commit") {
        const headShaRes = runGit(repoRoot, ["--no-optional-locks", "rev-parse", "--verify", "HEAD"], {
          allowNonZero: true,
        });
        const headTreeRes = runGit(repoRoot, ["--no-optional-locks", "rev-parse", "--verify", "HEAD^{tree}"], {
          allowNonZero: true,
        });
        if (headShaRes.status === 0 && headTreeRes.status === 0) {
          const headSha = headShaRes.stdout.trim();
          const headTree = headTreeRes.stdout.trim();
          const matchedSession = getCommittedStagingSessionByTree(client, projectId, headTree);
          if (matchedSession) {
            updateStagingSessionState(client, matchedSession.id, "committed", headSha);
            const files = JSON.parse(matchedSession.filesJson) as string[];
            emitCheckpointEvent(client, {
              projectId,
              taskId: matchedSession.taskId,
              agentRunId: opts.runId ?? null,
              type: "CHECKPOINT",
              summary: `Committed ${headSha.slice(0, 7)} from TASK: ${files.length} files, ${matchedSession.hunkCount} hunks`,
              payload: {
                kind: "commit_link",
                git_commit: headSha,
                fileCount: files.length,
                hunkCount: matchedSession.hunkCount,
                sessionId: matchedSession.id,
              },
            });
          }
        }
      }

      // Between-turn detection: turn_start vs previous turn_end (or turn_start if turn_end deduped)
      const prevTurnRef = prevTurnEnd ?? prevTurnStart;
      if (opts.trigger === "turn_start" && res && prevTurnRef?.treeHash && prevTurnRef.treeHash !== res.tree) {
        const outsidePaths = diffTreesChangedPaths(repoRoot, prevTurnRef.treeHash, res.tree);
        if (outsidePaths.length > 0) {
          emitCheckpointEvent(client, {
            projectId,
            taskId,
            agentRunId: opts.runId ?? null,
            type: "CHECKPOINT",
            summary: "Changes outside the agent",
            payload: {
              kind: "outside_changes",
              paths: outsidePaths,
              fromCheckpointId: prevTurnRef.id,
              toCheckpointId: createdId,
            },
          });
        }
      }

      // Reverted-edits detection (Amendment 7: turn_end vs previous turn_end baseline)
      if (opts.trigger === "turn_end") {
        const baseline = prevTurnEnd ?? prevTurnStart;
        const currentTree = res?.tree ?? latestCp?.treeHash ?? null;
        if (baseline?.treeHash && currentTree) {
          const netChanged = new Set(diffTreesChangedPaths(repoRoot, baseline.treeHash, currentTree));
          const editRows = client.sqlite
            .prepare(
              `SELECT id, payload_json FROM events
               WHERE task_id = ? AND type = 'FILE_EDIT' AND ts >= ?`
            )
            .all(taskId, baseline.createdAt) as Array<{ id: string; payload_json: string }>;
          for (const er of editRows) {
            try {
              const p = JSON.parse(er.payload_json) as { path?: string; file?: string; reverted?: boolean };
              const rawPath = p.path ?? p.file ?? "";
              if (!rawPath) continue;
              const norm = rawPath.replace(/\\/g, "/").replace(/^\.\//, "");
              const rel = norm.toLowerCase().startsWith(repoRoot.replace(/\\/g, "/").toLowerCase() + "/")
                ? norm.slice(repoRoot.length + 1)
                : norm;
              if (!netChanged.has(rel) && !p.reverted) {
                p.reverted = true;
                client.sqlite
                  .prepare(`UPDATE events SET payload_json = ?, updated_at = ? WHERE id = ?`)
                  .run(JSON.stringify(p), Date.now(), er.id);
              }
            } catch {
              /* ignore */
            }
          }
        }
      }
    }
  });
}

export function snapshotsPruneCmd(projectRoot: string, opts: { dryRun?: boolean } = {}): void {
  withDb(projectRoot, (client, projectId) => {
    const repoRoot = resolveRepoTopLevel(projectRoot);
    if (!repoRoot) {
      console.error("Not a git repository.");
      process.exitCode = 1;
      return;
    }
    const allCps = listAllCheckpointsForProject(client, projectId).map((c) => ({
      id: c.id,
      taskId: c.taskId,
      kind: (c as { kind?: string }).kind ?? "commit",
      label: c.label ?? null,
      snapshotRef: (c as { snapshotRef?: string | null }).snapshotRef ?? null,
      createdAt: c.createdAt,
    }));
    const res = pruneSnapshots(repoRoot, allCps, { dryRun: opts.dryRun });
    console.log(
      `${opts.dryRun ? "[dry-run] Would delete" : "Deleted"} ${res.deletedRefs.length} snapshot ref(s); kept ${res.keptRefs.length}.`
    );
  });
}

export function doctorCmd(projectRoot: string): void {
  const gitInfo = checkGitInstalled();
  if (!gitInfo.installed) {
    console.error("FAIL: git is not installed or not in PATH.");
    process.exitCode = 1;
    return;
  }
  console.log(
    `Git version: ${gitInfo.version ?? "unknown"} (${gitInfo.meetsMinVersion ? "OK >= 2.25" : "WARN: recommend git >= 2.25"})`
  );
  const repoRoot = resolveRepoTopLevel(projectRoot);
  if (!repoRoot) {
    console.log("Repo: not a git repository");
    return;
  }
  const mirrors = listMirrorRemotes(repoRoot);
  if (mirrors.length > 0) {
    console.warn(
      `WARN: Remote(s) configured with mirror=true (${mirrors.join(", ")}). Mirror pushes could push refs/aiwork/*; disable mirror or exclude refs/aiwork.`
    );
  } else {
    console.log("Remotes: no mirror=true remotes detected (OK)");
  }
  snapshotsStatusCmd(projectRoot);
}
