import path from "node:path";
import readline from "node:readline";
import { newId } from "@aiwork/core";
import {
  createStagingSession,
  ensureProject,
  getAttributionCache,
  getLatestStagingSession,
  listDecisionsForTask,
  listEventsForAttribution,
  listSnapshotsForAttribution,
  listTaskTitlesMap,
  openSqlite,
  resolveTaskId,
  setAttributionCache,
  updateStagingSessionState,
  type SqliteDb,
} from "@aiwork/db";
import {
  applyStage,
  buildTaskPatch,
  computeStableHunkId,
  computeWorkingTreeAttribution,
  getIndexSha256,
  previewStage,
  reconcilePreparedSession,
  resolveGitDirs,
  resolveRepoTopLevel,
  runIsolatedStageCheck,
  undoStage,
  type RepoAttributionResult,
  type StagePreview,
  type StageTestHooks,
} from "@aiwork/git";

export function computeCachedAttribution(
  client: SqliteDb,
  projectId: string,
  repoRoot: string
): { result: RepoAttributionResult; titles: Record<string, string> } {
  const maxDays = Number(process.env.AIWORK_ATTRIBUTION_MAX_DAYS ?? 14);
  const maxSnapshots = Number(process.env.AIWORK_ATTRIBUTION_MAX_SNAPSHOTS ?? 200);
  const sinceTs = Date.now() - maxDays * 86_400_000;

  const snapshots = listSnapshotsForAttribution(client, projectId, { sinceTs, limit: maxSnapshots });
  const events = listEventsForAttribution(client, projectId, { sinceTs });
  const titles = listTaskTitlesMap(client, projectId);

  const result = computeWorkingTreeAttribution({
    repoRoot,
    snapshots,
    events,
    maxDays,
    maxSnapshots,
    lookupCache: (key) => {
      const raw = getAttributionCache(client, key);
      if (!raw) return null;
      try {
        return JSON.parse(raw) as RepoAttributionResult;
      } catch {
        return null;
      }
    },
  });

  if (!result.fromCache) {
    setAttributionCache(client, result.cacheKey, JSON.stringify(result));
  }
  return { result, titles };
}

export function getAttributionSummaryLines(
  client: SqliteDb,
  projectId: string,
  projectRoot: string
): string[] {
  const repoRoot = resolveRepoTopLevel(projectRoot);
  if (!repoRoot) return [];
  try {
    const { result, titles } = computeCachedAttribution(client, projectId, repoRoot);
    const taskList = Object.values(result.byTask);
    if (
      taskList.length === 0 &&
      result.outsideAgent.files.length === 0 &&
      result.ambiguous.files.length === 0
    ) {
      return ["Uncommitted changes: clean"];
    }
    const lines: string[] = ["Uncommitted changes:"];
    for (const t of taskList) {
      const title = titles[t.taskId] ?? t.taskId;
      const deps = t.dependsOn.length > 0 ? ` deps=${t.dependsOn.map((d) => d.slice(0, 10)).join(",")}` : "";
      lines.push(
        `  ${t.taskId.slice(0, 10)} (${title}): ${t.files.length} file(s), +${t.addedLines}/-${t.removedLines}${deps}`
      );
    }
    if (result.outsideAgent.files.length > 0) {
      lines.push(
        `  outside_agent: ${result.outsideAgent.files.length} file(s), +${result.outsideAgent.addedLines}/-${result.outsideAgent.removedLines}`
      );
    }
    if (result.ambiguous.files.length > 0) {
      lines.push(
        `  ambiguous: ${result.ambiguous.files.length} file(s), +${result.ambiguous.addedLines}/-${result.ambiguous.removedLines}`
      );
    }
    return lines;
  } catch {
    return [];
  }
}

export function changesCmd(
  projectRoot: string,
  opts: { task?: string; diff?: boolean; json?: boolean } = {}
): void {
  const repoRoot = resolveRepoTopLevel(projectRoot);
  if (!repoRoot) {
    console.error("Not a git repository.");
    process.exitCode = 1;
    return;
  }

  const client = openSqlite(projectRoot);
  try {
    const project = ensureProject(client, projectRoot);
    const { result, titles } = computeCachedAttribution(client, project.id, repoRoot);

    if (opts.task) {
      const resolvedId = resolveTaskId(client, project.id, opts.task);
      if (!resolvedId) {
        console.error(`Task not found: ${opts.task}`);
        process.exitCode = 1;
        return;
      }
      const summary = result.byTask[resolvedId] ?? {
        taskId: resolvedId,
        files: [],
        addedLines: 0,
        removedLines: 0,
        hunks: 0,
        dependsOn: [],
        entangledWith: [],
      };
      const patch = buildTaskPatch(result, resolvedId);
      if (opts.json) {
        console.log(
          JSON.stringify(
            {
              taskId: resolvedId,
              title: titles[resolvedId] ?? resolvedId,
              summary,
              patch,
              fromCache: result.fromCache,
            },
            null,
            2
          )
        );
        return;
      }
      if (opts.diff) {
        console.log(patch || "(no attributed changes for this task)");
        return;
      }
      console.log(`Task ${resolvedId.slice(0, 10)}: ${titles[resolvedId] ?? resolvedId}`);
      console.log(`Files (${summary.files.length}): ${summary.files.join(", ") || "(none)"}`);
      console.log(`Lines: +${summary.addedLines} / -${summary.removedLines} (${summary.hunks} hunk(s))`);
      if (summary.dependsOn.length > 0) {
        console.log(`Depends on: ${summary.dependsOn.map((d) => d.slice(0, 10)).join(", ")}`);
      }
      if (summary.entangledWith.length > 0) {
        console.log(`Entangled with: ${summary.entangledWith.map((e) => e.slice(0, 10)).join(", ")}`);
      }
      return;
    }

    if (opts.json) {
      console.log(JSON.stringify({ ...result, titles }, null, 2));
      return;
    }

    const taskSummaries = Object.values(result.byTask);
    if (
      taskSummaries.length === 0 &&
      result.outsideAgent.files.length === 0 &&
      result.ambiguous.files.length === 0
    ) {
      console.log("No uncommitted changes.");
      return;
    }

    console.log("OWNER          FILES  +LINES  -LINES  AMBIG  OUTSIDE  DEPENDENCIES");
    for (const s of taskSummaries) {
      const owner = s.taskId.slice(0, 10).padEnd(13);
      const deps = s.dependsOn.map((d) => d.slice(0, 10)).join(",") || "-";
      console.log(
        `${owner}  ${String(s.files.length).padStart(5)}  ${String(s.addedLines).padStart(6)}  ${String(s.removedLines).padStart(6)}  ${String(0).padStart(5)}  ${String(0).padStart(7)}  ${deps}`
      );
    }
    if (result.outsideAgent.files.length > 0) {
      console.log(
        `${"outside_agent".padEnd(13)}  ${String(result.outsideAgent.files.length).padStart(5)}  ${String(result.outsideAgent.addedLines).padStart(6)}  ${String(result.outsideAgent.removedLines).padStart(6)}  ${String(0).padStart(5)}  ${String(result.outsideAgent.addedLines + result.outsideAgent.removedLines).padStart(7)}  -`
      );
    }
    if (result.ambiguous.files.length > 0) {
      console.log(
        `${"ambiguous".padEnd(13)}  ${String(result.ambiguous.files.length).padStart(5)}  ${String(result.ambiguous.addedLines).padStart(6)}  ${String(result.ambiguous.removedLines).padStart(6)}  ${String(result.ambiguous.addedLines + result.ambiguous.removedLines).padStart(5)}  ${String(0).padStart(7)}  -`
      );
    }
    if (result.skippedSubmodules.length > 0) {
      console.log(`Skipped submodules: ${result.skippedSubmodules.join(", ")}`);
    }
  } finally {
    client.sqlite.close();
  }
}

export function getPendingStageRecoveryLine(client: SqliteDb, projectId: string): string | null {
  const prep = getLatestStagingSession(client, projectId, ["prepared"]);
  if (!prep) return null;
  return `Pending stage recovery: session ${prep.id.slice(0, 10)} (state=prepared, task=${prep.taskId.slice(0, 10)}); run 'aiwork stage --undo' or 'aiwork stage' to reconcile.`;
}

function askYesNo(prompt: string): Promise<boolean> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(prompt, (ans) => {
      rl.close();
      resolve(ans.trim().toLowerCase().startsWith("y"));
    });
  });
}

export function buildCommitMessageForTask(client: SqliteDb, projectId: string, taskId: string): string {
  const titles = listTaskTitlesMap(client, projectId);
  const title = titles[taskId] ?? taskId;
  const decisions = listDecisionsForTask(client, taskId)
    .filter((d) => d.status === "confirmed" || d.status === "edited")
    .slice(0, 5);
  const lines = [title];
  if (decisions.length > 0) {
    lines.push("");
    lines.push("Decisions:");
    for (const d of decisions) {
      lines.push(`- ${d.text}`);
    }
  }
  lines.push("");
  lines.push(`AIWork-Task: ${taskId}`);
  return lines.join("\n");
}

export function commitMsgCmd(projectRoot: string, taskArg: string): void {
  const client = openSqlite(projectRoot);
  try {
    const project = ensureProject(client, projectRoot);
    const taskId = resolveTaskId(client, project.id, taskArg);
    if (!taskId) {
      console.error(`Task not found: ${taskArg}`);
      process.exitCode = 1;
      return;
    }
    console.log(buildCommitMessageForTask(client, project.id, taskId));
  } finally {
    client.sqlite.close();
  }
}

function printStagePreview(preview: StagePreview, forceIndex: boolean): void {
  console.log(`Stage preview for task ${preview.taskId.slice(0, 10)}:`);
  if (preview.selectedFiles.length === 0) {
    console.log("  (no lines selected to stage)");
  } else {
    console.log(`  Files to stage (${preview.selectedFiles.length}):`);
    for (const f of preview.selectedFiles) {
      const deps = f.dependedTasks.length > 0 ? ` [with deps: ${f.dependedTasks.map((d) => d.slice(0, 10)).join(",")}]` : "";
      console.log(`    ${f.action === "delete" ? "-" : "+"} ${f.path} (+${f.addedLines}/-${f.removedLines}, ${f.hunksCount} hunk(s))${deps}`);
    }
  }
  if (preview.ambiguousIncluded.length > 0) {
    console.log("  AMBIGUOUS lines included (--include-ambiguous):");
    for (const a of preview.ambiguousIncluded) {
      console.log(`    ${a.path}:`);
      for (const l of a.lines.slice(0, 10)) {
        console.log(`      ${l}`);
      }
    }
  }
  if (preview.existingStagedConflicts.length > 0) {
    console.log(
      forceIndex
        ? "  Existing staged content that WILL BE REPLACED (--force-index):"
        : "  Existing staged conflicts (use --force-index to replace):"
    );
    for (const c of preview.existingStagedConflicts) {
      console.log(`    ${c.path}:\n      ${c.diff.replace(/\n/g, "\n      ")}`);
    }
  }
  if (preview.skipped.length > 0) {
    console.log(`  Skipped (${preview.skipped.length}):`);
    for (const s of preview.skipped.slice(0, 20)) {
      console.log(`    ${s.path} [${s.reason}]: ${s.detail}`);
    }
  }
}

function askChoice(prompt: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(prompt, (ans) => {
      rl.close();
      resolve(ans.trim().toLowerCase());
    });
  });
}

async function runInteractiveHunkPicker(
  attribution: RepoAttributionResult,
  taskId: string,
  opts: { files?: string[]; withDeps?: boolean; includeAmbiguous?: boolean; includeOutside?: boolean },
  promptFn?: (hunkInfo: { path: string; hunkId: string; header: string; lines: string[] }) => Promise<string>
): Promise<{ aborted: boolean; selectedHunkIds: Set<string> }> {
  const fileFilter = opts.files && opts.files.length > 0 ? new Set(opts.files.map((f) => f.replace(/\\/g, "/"))) : null;
  const selectedHunkIds = new Set<string>();

  for (const f of attribution.files) {
    if (fileFilter && !fileFilter.has(f.path)) continue;
    let fileMode: "ask" | "all" | "skip" = "ask";

    for (const h of f.hunks) {
      const taskTouches = h.lines.some((l) => l.owner.kind === "task" && l.owner.taskId === taskId);
      if (!taskTouches && !opts.includeAmbiguous && !opts.includeOutside) continue;
      if ((h.entangledWith.some((t) => t !== taskId) || h.dependsOn.some((t) => t !== taskId)) && !opts.withDeps) {
        continue;
      }

      const hunkId = computeStableHunkId(h);
      if (fileMode === "all") {
        selectedHunkIds.add(hunkId);
        continue;
      }
      if (fileMode === "skip") continue;

      const header = `@@ -${h.oldStart},${h.oldCount} +${h.newStart},${h.newCount} @@`;
      const renderedLines = h.lines.map((l) => `${l.kind === "del" ? "-" : "+"}${l.text}`);

      let ans: string;
      if (promptFn) {
        ans = (await promptFn({ path: f.path, hunkId, header, lines: renderedLines })).trim().toLowerCase();
      } else {
        console.log(`\n${f.path} [${hunkId}] ${header}`);
        for (const rl of renderedLines) console.log(`  ${rl}`);
        ans = await askChoice("Stage this hunk? [y]es / [n]o / [a]ll in file / [d]one with file / [q]uit: ");
      }

      if (ans === "q") return { aborted: true, selectedHunkIds: new Set() };
      if (ans === "a") {
        fileMode = "all";
        selectedHunkIds.add(hunkId);
      } else if (ans === "d") {
        fileMode = "skip";
      } else if (ans === "y") {
        selectedHunkIds.add(hunkId);
      }
    }
  }

  return { aborted: false, selectedHunkIds };
}

export async function stageCmd(
  projectRoot: string,
  taskArg?: string,
  opts: {
    dryRun?: boolean;
    files?: string;
    withDeps?: boolean;
    includeAmbiguous?: boolean;
    includeOutside?: boolean;
    forceIndex?: boolean;
    yes?: boolean;
    undo?: boolean;
    check?: string;
    checkTimeout?: number;
    interactive?: boolean;
    interactivePrompt?: (hunkInfo: { path: string; hunkId: string; header: string; lines: string[] }) => Promise<string>;
    testHooks?: StageTestHooks;
  } = {}
): Promise<void> {
  if (
    opts.undo &&
    (opts.interactive ||
      opts.check ||
      opts.files ||
      opts.withDeps ||
      opts.includeAmbiguous ||
      opts.includeOutside ||
      taskArg)
  ) {
    console.error("Incompatible flags: --undo cannot be combined with <taskId>, --interactive, --check, or selection flags.");
    process.exitCode = 1;
    return;
  }

  const repoRoot = resolveRepoTopLevel(projectRoot);
  if (!repoRoot) {
    console.error("Not a git repository.");
    process.exitCode = 1;
    return;
  }

  const client = openSqlite(projectRoot);
  try {
    const project = ensureProject(client, projectRoot);

    // Reconcile any interrupted 'prepared' session safely before proceeding
    const pendingPrep = getLatestStagingSession(client, project.id, ["prepared"]);
    if (pendingPrep) {
      reconcilePreparedSession(
        repoRoot,
        pendingPrep,
        (id) => updateStagingSessionState(client, id, "committed"),
        (id) => updateStagingSessionState(client, id, "failed")
      );
    }

    if (opts.undo) {
      const latest = getLatestStagingSession(client, project.id, ["committed"]);
      if (!latest) {
        console.error("No committed AIWork staging session to undo.");
        process.exitCode = 1;
        return;
      }
      const res = undoStage(
        repoRoot,
        latest,
        (id) => updateStagingSessionState(client, id, "undone"),
        opts.testHooks
      );
      console.log(
        res.alreadyUndone
          ? `Undo already completed for session ${res.sessionId.slice(0, 10)} (reconciled).`
          : `Undid staging session ${res.sessionId.slice(0, 10)}; restored index.`
      );
      return;
    }

    if (!taskArg) {
      console.error("Task id or prefix is required (or pass --undo).");
      process.exitCode = 1;
      return;
    }
    const taskId = resolveTaskId(client, project.id, taskArg);
    if (!taskId) {
      console.error(`Task not found: ${taskArg}`);
      process.exitCode = 1;
      return;
    }

    const { gitDir } = resolveGitDirs(repoRoot);
    const preIndexSha = getIndexSha256(gitDir);
    const { result } = computeCachedAttribution(client, project.id, repoRoot);
    const preCacheKey = result.cacheKey;

    const filesList = opts.files
      ? opts.files
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;

    let selectedHunkIds: Set<string> | undefined;
    if (opts.interactive) {
      if (!process.stdin.isTTY && !opts.interactivePrompt) {
        console.error("--interactive requires a TTY terminal.");
        process.exitCode = 1;
        return;
      }
      const picked = await runInteractiveHunkPicker(
        result,
        taskId,
        {
          files: filesList,
          withDeps: opts.withDeps,
          includeAmbiguous: opts.includeAmbiguous,
          includeOutside: opts.includeOutside,
        },
        opts.interactivePrompt
      );
      if (picked.aborted || picked.selectedHunkIds.size === 0) {
        console.log("Interactive staging cancelled; no hunks selected.");
        return;
      }
      selectedHunkIds = picked.selectedHunkIds;
    }

    const preview = previewStage(result, {
      taskId,
      files: filesList,
      withDeps: opts.withDeps,
      includeAmbiguous: opts.includeAmbiguous,
      includeOutside: opts.includeOutside,
      forceIndex: opts.forceIndex,
      selectedHunkIds,
    });

    printStagePreview(preview, Boolean(opts.forceIndex));

    if (preview.existingStagedConflicts.length > 0 && !opts.forceIndex) {
      console.error("Refusing to overwrite pre-existing staged changes without --force-index.");
      process.exitCode = 1;
      return;
    }

    if (preview.selectedFiles.length === 0) {
      return;
    }

    if (opts.check) {
      const checkRes = await runIsolatedStageCheck(preview, opts.check, {
        timeoutMs: opts.checkTimeout,
      });
      if (checkRes.outputTail) {
        console.log(checkRes.outputTail);
      }
      if (checkRes.diagnosticHint) {
        console.log(checkRes.diagnosticHint);
      }
      if (!checkRes.passed) {
        console.error(
          checkRes.timedOut
            ? "Isolated --check timed out. Staging aborted."
            : `Isolated --check failed (exit ${checkRes.exitCode ?? 1}). Staging aborted.`
        );
        process.exitCode = 1;
        return;
      }
      console.log("Isolated --check passed.");
      if (opts.dryRun) {
        console.log("--dry-run set: skipping staging.");
        return;
      }
    } else if (opts.dryRun) {
      return;
    }

    // Revalidate state if interactive picking or --check ran (concurrent modification guard)
    if (opts.interactive || opts.check) {
      const curIndexSha = getIndexSha256(gitDir);
      const { result: freshResult } = computeCachedAttribution(client, project.id, repoRoot);
      if (curIndexSha !== preIndexSha || freshResult.cacheKey !== preCacheKey) {
        console.error(
          "Repository state (index or working tree) changed since preview/check. Aborting safely; run a fresh preview."
        );
        process.exitCode = 1;
        return;
      }
      if (selectedHunkIds) {
        const freshIds = new Set<string>();
        for (const f of freshResult.files) {
          for (const h of f.hunks) {
            if (h.lines.some((l) => l.owner.kind === "task" && l.owner.taskId === taskId)) {
              freshIds.add(computeStableHunkId(h));
            }
          }
        }
        for (const sid of selectedHunkIds) {
          if (!freshIds.has(sid)) {
            console.error(
              `Selected hunk ${sid} changed or became ambiguous since selection. Aborting safely; run a fresh preview.`
            );
            process.exitCode = 1;
            return;
          }
        }
      }
    }

    if (!opts.yes && !opts.interactive) {
      if (!process.stdin.isTTY) {
        console.error("Non-interactive mode requires --yes (or --dry-run).");
        process.exitCode = 1;
        return;
      }
      const ok = await askYesNo("Apply staging to git index? (y/N) ");
      if (!ok) {
        console.log("Cancelled.");
        return;
      }
      if (opts.includeAmbiguous && preview.ambiguousIncluded.length > 0) {
        const okAmb = await askYesNo("Confirm staging AMBIGUOUS lines shown above? (y/N) ");
        if (!okAmb) {
          console.log("Cancelled.");
          return;
        }
      }
    }

    const sessionId = newId();
    const backupDir = path.join(projectRoot, ".aiwork", "index-backups");
    const applied = applyStage(preview, {
      sessionId,
      backupDir,
      forceIndex: opts.forceIndex,
      expectedOriginalIndexSha256: preIndexSha,
      persistPrepared: (s) =>
        createStagingSession(client, {
          id: s.id,
          projectId: project.id,
          taskId: s.taskId,
          state: s.state,
          filesJson: s.filesJson,
          hunkCount: s.hunkCount,
          backupPath: s.backupPath,
          originalIndexSha256: s.originalIndexSha256,
          resultingIndexSha256: s.resultingIndexSha256,
          indexTreeHash: s.indexTreeHash,
        }),
      markCommitted: (id) => updateStagingSessionState(client, id, "committed"),
      markFailed: (id) => updateStagingSessionState(client, id, "failed"),
      testHooks: opts.testHooks,
    });

    console.log(
      `Staged ${applied.stagedFiles.length} file(s) (${applied.hunkCount} hunk(s)) for task ${taskId.slice(0, 10)}.`
    );
    console.log("Suggested commit message:\n");
    console.log(buildCommitMessageForTask(client, project.id, taskId));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  } finally {
    client.sqlite.close();
  }
}
