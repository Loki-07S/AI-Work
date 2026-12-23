import { getAttributionSummaryLines, getPendingStageRecoveryLine } from "./stage-cmds.js";
import {
  createCheckpoint,
  ensureProject,
  getActiveTaskId,
  getCheckpoint,
  listCheckpoints,
  listEventsForTask,
  listRecentEvents,
  listTasks,
  openSqlite,
  searchLocal,
  setActiveTaskId,
  createTask,
  countEvents,
  fileChangesForTask,
  insertDecisionEvent,
  listTasksWithMeta,
  findRelatedTasks,
  mergeTasks,
  redactExistingLocalData,
  renameTask,
  requeueAllForSync,
  resolveTaskId,
  listDecisionsForTask,
  resolveDecisionId,
  updateDecisionReview,
} from "@aiwork/db";
import {
  computeTaskEventsHash,
  createDefaultLlmCaller,
  extractAndVerifyDecisionsFromEvents,
  extractDecisionsForTask,
  generateTaskTitle,
  getCachedTaskSummary,
  sweepPendingDecisionExtractions,
} from "@aiwork/collector";
import { buildTaskGlance, newId } from "@aiwork/core";
import {
  gitBranch,
  gitCommitExists,
  gitHead,
  gitIsDirty,
  gitRestoreToCommit,
  isGitRepo,
} from "./git.js";
import { loadCredentials } from "@aiwork/sync";
import { describeSyncLevel, formatCliTime, pendingOutboxCount } from "./team-cli.js";
import { buildDecisionEvidence, parseAndValidateDecisions } from "./decide.js";

export function withDb<T>(projectRoot: string, fn: (client: ReturnType<typeof openSqlite>, projectId: string) => T): T {
  const client = openSqlite(projectRoot);
  try {
    const project = ensureProject(client, projectRoot);
    return fn(client, project.id);
  } finally {
    client.sqlite.close();
  }
}

export async function withDbAsync<T>(
  projectRoot: string,
  fn: (client: ReturnType<typeof openSqlite>, projectId: string) => Promise<T>
): Promise<T> {
  const client = openSqlite(projectRoot);
  try {
    const project = ensureProject(client, projectRoot);
    return await fn(client, project.id);
  } finally {
    client.sqlite.close();
  }
}

export function statusCmd(projectRoot: string): void {
  const creds = loadCredentials();
  withDb(projectRoot, (client, projectId) => {
    const project = ensureProject(client, projectRoot);
    const pRow = client.sqlite
      .prepare(`SELECT sync_level FROM projects WHERE id = ?`)
      .get(projectId) as { sync_level?: string } | undefined;
    const syncRow = client.sqlite
      .prepare(`SELECT paused, last_push_at, last_error FROM sync_state WHERE project_id = ?`)
      .get(projectId) as { paused?: number; last_push_at?: number | null; last_error?: string | null } | undefined;
    const privRow = client.sqlite
      .prepare(`SELECT COUNT(*) AS cnt FROM tasks WHERE project_id = ? AND is_private = 1`)
      .get(projectId) as { cnt: number } | undefined;
    const tasks = listTasks(client, projectId);
    const active = getActiveTaskId(client);
    const n = countEvents(client, projectId);
    const syncLevel = pRow?.sync_level ?? "metadata_only";
    const pending = pendingOutboxCount(client, projectId);

    console.log(`Org: ${creds?.orgName ?? "(not logged in)"}`);
    console.log(`Project: ${project.name} (${projectId})`);
    console.log(`Sync level: ${syncLevel} — ${describeSyncLevel(syncLevel)}`);
    console.log(`Sync state: ${syncRow?.paused ? "paused" : "active"}`);
    if (syncRow?.last_error) {
      console.log(`Last sync error: ${syncRow.last_error}`);
    }
    console.log(`Private tasks: ${privRow?.cnt ?? 0}`);
    console.log(`Last sync: ${formatCliTime(syncRow?.last_push_at ?? null)}`);
    console.log(`Pending outbox: ${pending} row(s)`);
    console.log(`DB: ${client.dbFile}`);
    console.log(`Events: ${n}`);
    console.log(`Tasks: ${tasks.length}`);
    console.log(`Active task: ${active ?? "(none)"}`);
    for (const t of tasks.slice(0, 10)) {
      const mark = t.id === active ? "*" : " ";
      console.log(` ${mark} [${t.status}] ${t.title} (${t.id.slice(0, 10)})`);
    }
    for (const line of getAttributionSummaryLines(client, projectId, projectRoot)) {
      console.log(line);
    }
    const recoveryLine = getPendingStageRecoveryLine(client, projectId);
    if (recoveryLine) {
      console.log(recoveryLine);
    }
  });
}

export function tailCmd(projectRoot: string, limit = 30): void {
  withDb(projectRoot, (client, projectId) => {
    const rows = listRecentEvents(client, projectId, limit);
    for (const r of rows.reverse()) {
      const t = new Date(r.ts).toISOString().slice(11, 19);
      console.log(`${t} ${r.agent.padEnd(11)} ${r.type.padEnd(16)} ${r.summary ?? ""}`);
    }
  });
}

export function tasksCmd(
  projectRoot: string,
  opts: {
    team?: boolean;
    mine?: boolean;
    member?: string;
    agent?: string;
    status?: string;
    branch?: string;
  } = {}
): void {
  const creds = loadCredentials();
  withDb(projectRoot, (client, projectId) => {
    const active = getActiveTaskId(client);
    const rows = client.sqlite
      .prepare(
        `SELECT t.id, t.title, t.status, t.updated_at, t.is_remote, t.is_private,
                t.author_name, t.author_user_id,
                (SELECT r1.agent FROM agent_runs r1 WHERE r1.task_id = t.id ORDER BY r1.started_at DESC LIMIT 1) AS agent,
                (SELECT r2.git_branch FROM agent_runs r2 WHERE r2.task_id = t.id AND r2.git_branch IS NOT NULL ORDER BY r2.started_at DESC LIMIT 1) AS branch
         FROM tasks t
         WHERE t.project_id = ? AND t.status != 'merged'
         ORDER BY t.updated_at DESC`
      )
      .all(projectId) as Array<{
        id: string;
        title: string;
        status: string;
        updated_at: number;
        is_remote: number;
        is_private: number;
        author_name: string | null;
        author_user_id: string | null;
        agent: string | null;
        branch: string | null;
      }>;

    const filtered = rows.filter((t) => {
      if (opts.mine && t.is_remote === 1 && t.author_user_id !== creds?.userId) return false;
      if (opts.member) {
        const needle = opts.member.toLowerCase();
        const author = (t.author_name ?? t.author_user_id ?? "local").toLowerCase();
        if (!author.includes(needle)) return false;
      }
      if (opts.agent && t.agent !== opts.agent) return false;
      if (opts.status && t.status !== opts.status) return false;
      if (opts.branch && t.branch !== opts.branch) return false;
      return true;
    });

    if (filtered.length === 0) {
      console.log("No tasks yet.");
      return;
    }

    for (const t of filtered) {
      const mark = t.id === active ? "*" : " ";
      const author = (t.author_name ?? (t.is_remote ? t.author_user_id : "me") ?? "me").slice(0, 14);
      const agent = (t.agent ?? "-").slice(0, 11);
      const branch = (t.branch ?? "-").slice(0, 16);
      const priv = t.is_private ? " [private]" : "";
      console.log(
        `${mark} ${t.id.slice(0, 10)}  ${t.status.padEnd(6)}  ${author.padEnd(14)}  ${agent.padEnd(11)}  ${branch.padEnd(16)}  ${formatCliTime(t.updated_at)}  ${t.title}${priv}`
      );
    }
  });
}

export function taskDoneCmd(projectRoot: string, taskId: string): void {
  withDb(projectRoot, (client, projectId) => {
    const id = resolveTaskId(client, projectId, taskId);
    if (!id) {
      console.error("Task not found.");
      process.exitCode = 1;
      return;
    }
    client.sqlite.prepare(`UPDATE tasks SET status = 'done', updated_at = ? WHERE id = ?`).run(Date.now(), id);
    console.log(`Marked task ${id.slice(0, 10)} done.`);
  });
}

export function taskCreateCmd(projectRoot: string, title: string): void {
  withDb(projectRoot, (client, projectId) => {
    const id = createTask(client, projectId, title, "manual");
    setActiveTaskId(client, id);
    console.log(`Created and pinned task ${id}: ${title}`);
  });
}

export function taskPinCmd(projectRoot: string, taskId: string): void {
  withDb(projectRoot, (client, projectId) => {
    const resolved = resolveTaskId(client, projectId, taskId);
    if (!resolved) {
      console.error(`Task not found (or ambiguous prefix): ${taskId}`);
      process.exitCode = 1;
      return;
    }
    setActiveTaskId(client, resolved);
    console.log(`Active task set to ${resolved}`);
  });
}

export function taskMergeCmd(projectRoot: string, sourceId: string, targetId: string): void {
  withDb(projectRoot, (client, projectId) => {
    const src = resolveTaskId(client, projectId, sourceId);
    const dst = resolveTaskId(client, projectId, targetId);
    if (!src) {
      console.error(`Source task not found (or ambiguous prefix): ${sourceId}`);
      process.exitCode = 1;
      return;
    }
    if (!dst) {
      console.error(`Target task not found (or ambiguous prefix): ${targetId}`);
      process.exitCode = 1;
      return;
    }
    const res = mergeTasks(client, src, dst);
    console.log(
      `Merged ${src.slice(0, 10)} -> ${dst.slice(0, 10)} (${res.movedRuns} run(s), ${res.movedEvents} event(s), ${res.movedCheckpoints} checkpoint(s))`
    );
  });
}

export function taskRelatedCmd(projectRoot: string, taskId?: string): void {
  withDb(projectRoot, (client, projectId) => {
    const rawId = taskId ?? getActiveTaskId(client) ?? listTasks(client, projectId)[0]?.id;
    if (!rawId) {
      console.error("No tasks found.");
      process.exitCode = 1;
      return;
    }
    const resolved = resolveTaskId(client, projectId, rawId) ?? rawId;
    const related = findRelatedTasks(client, projectId, resolved);
    if (related.length === 0) {
      console.log("No related tasks found.");
      return;
    }
    console.log(
      `Related to ${resolved.slice(0, 10)}:`
    );
    for (const r of related) {
      const reasons = [
        r.sharedFiles.length > 0 ? `${r.sharedFiles.length} shared file(s)` : "",
        r.sharedKeywords.length > 0 ? `keywords: ${r.sharedKeywords.join(", ")}` : "",
      ]
        .filter(Boolean)
        .join(" · ");
      console.log(`  ${r.taskId.slice(0, 10)}  [${r.kind}]  ${r.title}  (${reasons})`);
    }
  });
}

export function taskRenameCmd(projectRoot: string, taskId: string, title: string): void {
  withDb(projectRoot, (client, projectId) => {
    const resolved = resolveTaskId(client, projectId, taskId);
    if (!resolved) {
      console.error(`Task not found (or ambiguous prefix): ${taskId}`);
      process.exitCode = 1;
      return;
    }
    const res = renameTask(client, resolved, title);
    console.log(`Renamed ${res.id.slice(0, 10)} -> "${res.title}" (manual)`);
  });
}

export async function titleGenCmd(
  projectRoot: string,
  taskId?: string,
  opts: { force?: boolean } = {}
): Promise<void> {
  await withDbAsync(projectRoot, async (client, projectId) => {
    if (taskId) {
      const resolved = resolveTaskId(client, projectId, taskId) ?? taskId;
      const res = await generateTaskTitle(client, resolved, { force: opts.force });
      if (res.updated) {
        client.sqlite.prepare(`UPDATE tasks SET is_remote = 0 WHERE id = ?`).run(resolved);
      }
      console.log(`${resolved.slice(0, 10)}: ${res.updated ? `"${res.title}"` : `skipped (${res.reason})`}`);
      return;
    }
    const pending = client.sqlite
      .prepare(
        `SELECT id FROM tasks WHERE project_id = ? AND title_source = 'prompt' AND status != 'merged' ORDER BY updated_at DESC LIMIT 5`
      )
      .all(projectId) as Array<{ id: string }>;
    if (pending.length === 0) {
      console.log("No pending tasks with title_source='prompt'.");
      return;
    }
    for (const t of pending) {
      const res = await generateTaskTitle(client, t.id);
      if (res.updated) {
        client.sqlite.prepare(`UPDATE tasks SET is_remote = 0 WHERE id = ?`).run(t.id);
      }
      console.log(`${t.id.slice(0, 10)}: ${res.updated ? `"${res.title}"` : `skipped (${res.reason})`}`);
    }
  });
}

export function timelineCmd(projectRoot: string, taskId?: string): void {
  withDb(projectRoot, (client, projectId) => {
    const id = taskId ?? getActiveTaskId(client) ?? listTasks(client, projectId)[0]?.id;
    if (!id) {
      console.error("No tasks found.");
      process.exitCode = 1;
      return;
    }
    for (const r of listEventsForTask(client, id)) {
      const t = new Date(r.ts).toISOString().slice(11, 19);
      console.log(`${t} ${r.agent.padEnd(11)} ${r.type.padEnd(16)} ${r.summary ?? ""}`);
    }
  });
}

export function summaryCmd(projectRoot: string, taskId?: string): void {
  withDb(projectRoot, (client, projectId) => {
    const rawId = taskId ?? getActiveTaskId(client) ?? listTasks(client, projectId)[0]?.id;
    if (!rawId) {
      console.error("No tasks found.");
      process.exitCode = 1;
      return;
    }
    const id = resolveTaskId(client, projectId, rawId) ?? rawId;
    const task = client.sqlite
      .prepare(`SELECT id, title, status FROM tasks WHERE id = ?`)
      .get(id) as { id: string; title: string; status: string } | undefined;
    if (!task) {
      console.error("Task not found.");
      process.exitCode = 1;
      return;
    }
    const evs = listEventsForTask(client, id, 1000);
    const cps = listCheckpoints(client, id).map((c) => ({
      id: c.id,
      git_commit: c.gitCommit,
      label: c.label,
      created_at: c.createdAt,
    }));
    const glance = buildTaskGlance(evs, {
      checkpoints: cps,
      taskStatus: task.status,
      repoRoot: projectRoot,
      syncLevel: "full",
    });
    const mins = Math.round(glance.durationMs / 60_000);

    console.log(`Task: ${task.title} (${task.id.slice(0, 10)}) [${task.status}]`);
    if (glance.objective.text) {
      console.log(`Objective: ${glance.objective.text}`);
    }
    console.log(`Outcome: ${glance.outcome} (${glance.outcomeStatus})`);
    console.log(`Duration: ${mins} min | Agents: ${glance.agents.join(", ") || "—"}`);
    console.log(`Counts: ${glance.countsSummary}`);
    if (glance.recordedFacts.unresolvedBlockers.length > 0) {
      console.log("Unresolved blockers:");
      for (const b of glance.recordedFacts.unresolvedBlockers) {
        console.log(`  - ${b.label} [${b.eventId}]`);
      }
    }
    if (glance.recordedFacts.problems.length > 0) {
      console.log("Problems encountered:");
      for (const pr of glance.recordedFacts.problems.slice(0, 5)) {
        console.log(`  - [${pr.kind}] ${pr.label}`);
      }
    }
    if (glance.topFiles.length > 0) {
      console.log("Top files:");
      for (const f of glance.topFiles) {
        console.log(`  - ${f.path} (${f.edits})`);
      }
    }
    if (glance.keyMoments.length > 0) {
      console.log("Key moments:");
      for (const km of glance.keyMoments) {
        console.log(`  - ${new Date(km.ts).toISOString().slice(11, 19)} ${km.label}`);
      }
    }
    if (glance.whatWasTried.length > 0) {
      console.log("What was tried:");
      for (const w of glance.whatWasTried) {
        console.log(`  - ${w}`);
      }
    }
    const cached = getCachedTaskSummary(client, id, computeTaskEventsHash(evs));
    if (cached) {
      console.log(`\nAI generated summary:\n${cached.summaryText}`);
    }
  });
}

export function filesCmd(projectRoot: string, taskId?: string): void {
  withDb(projectRoot, (client, projectId) => {
    const id = taskId ?? getActiveTaskId(client) ?? listTasks(client, projectId)[0]?.id;
    if (!id) {
      console.error("No tasks found.");
      process.exitCode = 1;
      return;
    }
    const seen = new Map<string, number>();
    for (const r of fileChangesForTask(client, id)) {
      try {
        const p = JSON.parse(r.payloadJson) as { path?: string };
        if (p.path) seen.set(p.path, (seen.get(p.path) ?? 0) + 1);
      } catch {
        /* ignore */
      }
    }
    for (const [path, count] of seen) {
      console.log(`${String(count).padStart(3)}  ${path}`);
    }
  });
}

export function searchCmd(projectRoot: string, query: string): void {
  withDb(projectRoot, (client) => {
    const results = searchLocal(client, query);
    if (results.length === 0) {
      console.log("No matches.");
      return;
    }
    for (const r of results) {
      console.log(`${r.type.padEnd(16)} task=${r.taskId.slice(0, 10)}  ${r.snippet}`);
      if (r.filePaths) console.log(`                 files: ${r.filePaths}`);
    }
  });
}

export function checkpointCmd(
  projectRoot: string,
  label?: string,
  opts: { auto?: boolean; quiet?: boolean; gitDir?: string } = {}
): void {
  const gitRoot = opts.gitDir ?? projectRoot;
  withDb(projectRoot, (client, projectId) => {
    if (!isGitRepo(gitRoot)) {
      if (!opts.auto) {
        console.error("Not a git repository.");
        process.exitCode = 1;
      }
      return;
    }
    const taskId = getActiveTaskId(client) ?? listTasks(client, projectId)[0]?.id ?? null;
    if (!taskId) {
      if (!opts.auto) {
        console.error("No active task to attach checkpoint to.");
        process.exitCode = 1;
      }
      return;
    }
    const commit = gitHead(gitRoot);
    const branch = gitBranch(gitRoot);
    const dirty = gitIsDirty(gitRoot);

    if (opts.auto) {
      const latest = listCheckpoints(client, taskId)[0];
      if (latest && latest.gitCommit === commit && Boolean(latest.dirty) === dirty) {
        return;
      }
    }

    const id = createCheckpoint(client, {
      projectId,
      taskId,
      gitCommit: commit,
      gitBranch: branch,
      dirty,
      label: label ?? (opts.auto ? "auto-commit" : null),
    });
    if (!opts.quiet) {
      console.log(`Checkpoint ${id}`);
      console.log(`  commit: ${commit}`);
      console.log(`  branch: ${branch}`);
      console.log(`  dirty:  ${dirty}`);
    }
  });
}

export function checkpointsListCmd(projectRoot: string, taskId?: string): void {
  withDb(projectRoot, (client, projectId) => {
    const rawId = taskId ?? getActiveTaskId(client) ?? listTasks(client, projectId)[0]?.id;
    if (!rawId) {
      console.error("No active task.");
      process.exitCode = 1;
      return;
    }
    const id = resolveTaskId(client, projectId, rawId) ?? rawId;
    const cps = listCheckpoints(client, id);
    if (cps.length === 0) {
      console.log(`No checkpoints for task ${id.slice(0, 10)}.`);
      return;
    }
    for (const c of cps) {
      console.log(
        `${c.id.slice(0, 10)}  ${c.gitCommit.slice(0, 10)}  dirty=${c.dirty}  ${c.label ?? ""}`
      );
    }
  });
}

export function restoreCmd(
  projectRoot: string,
  checkpointId: string,
  opts: { force?: boolean; gitDir?: string } = {}
): void {
  const gitRoot = opts.gitDir ?? projectRoot;
  withDb(projectRoot, (client) => {
    const cp = getCheckpoint(client, checkpointId);
    if (!cp) {
      console.error("Checkpoint not found.");
      process.exitCode = 1;
      return;
    }
    if (!gitCommitExists(gitRoot, cp.gitCommit)) {
      console.error("Commit not found locally. Run: git fetch");
      process.exitCode = 1;
      return;
    }
    const result = gitRestoreToCommit(gitRoot, cp.gitCommit, { force: opts.force });
    if (!result.ok) {
      console.error(result.reason);
      process.exitCode = 1;
      return;
    }
    console.log(`Restored to ${cp.gitCommit}`);
    if (result.backupRef) console.log(`Backup ref: ${result.backupRef}`);
    if (result.stashed) console.log("Previous dirty state stashed.");
  });
}

export async function decideCmd(
  projectRoot: string,
  taskId?: string,
  opts: { dryRun?: boolean; force?: boolean; allowRemote?: boolean } = {}
): Promise<void> {
  const caller = createDefaultLlmCaller();
  if (!caller) {
    console.error("Set GEMINI_API_KEY or ANTHROPIC_API_KEY to generate decisions.");
    process.exitCode = 1;
    return;
  }

  await withDbAsync(projectRoot, async (client, projectId) => {
    const rawId = taskId ?? getActiveTaskId(client) ?? listTasks(client, projectId)[0]?.id;
    if (!rawId) {
      console.error("No tasks found.");
      process.exitCode = 1;
      return;
    }
    const id = resolveTaskId(client, projectId, rawId) ?? rawId;
    const evs = listEventsForTask(client, id, 2000);
    if (evs.length === 0) {
      console.log("No events in task.");
      return;
    }

    if (opts.dryRun) {
      const out = await extractAndVerifyDecisionsFromEvents(evs as any, caller);
      for (const d of out.verified) {
        console.log(
          `${d.kind.toUpperCase()} [dry-run] (${d.verdict}, ${Math.round(d.confidence * 100)}%): ${d.text}`
        );
        console.log(`  sources: ${d.sourceEventIds.join(", ")}`);
      }
      console.log(
        `Dry run: ${out.verified.length} verified, ${out.droppedUnsupported} unsupported dropped, ${out.tokensUsed} tokens.`
      );
      return;
    }

    const res = await extractDecisionsForTask(client, id, {
      force: true,
      allowRemote: Boolean(opts.allowRemote || taskId),
      caller,
    });
    if (res.skipped) {
      console.log(`Skipped extraction (${res.skipReason}).`);
      return;
    }
    for (const d of res.decisions) {
      console.log(
        `${d.kind.toUpperCase()} ${d.id.slice(0, 10)} [${d.status}] (${d.verdict}, ${Math.round(
          d.confidence * 100
        )}%): ${d.text}`
      );
      console.log(`  sources: ${d.sourceEventIds.join(", ")}`);
    }
    console.log(
      `Stored ${res.decisions.length} decision(s) (${res.droppedUnsupported} unsupported dropped, ${res.tokensUsed} tokens).`
    );
  });
}

export async function decideSweepCmd(projectRoot: string): Promise<void> {
  await withDbAsync(projectRoot, async (client, projectId) => {
    const results = await sweepPendingDecisionExtractions(client, projectId);
    const extracted = results.filter((r) => !r.skipped).length;
    if (extracted > 0) {
      console.log(`Extracted decisions for ${extracted} task(s).`);
    }
  });
}

export function decisionsListCmd(projectRoot: string, taskId?: string): void {
  withDb(projectRoot, (client, projectId) => {
    const rawId = taskId ?? getActiveTaskId(client) ?? listTasks(client, projectId)[0]?.id;
    if (!rawId) {
      console.error("No active task.");
      process.exitCode = 1;
      return;
    }
    const id = resolveTaskId(client, projectId, rawId) ?? rawId;
    const rows = listDecisionsForTask(client, id, { includeRejected: true });
    if (rows.length === 0) {
      console.log("No decisions for this task.");
      return;
    }
    for (const d of rows) {
      const conf = `${Math.round(d.confidence * 100)}%`;
      const kind = d.kind === "rejected_approach" ? "rejected_approach" : "decision";
      console.log(
        `${d.id.slice(0, 10)}  ${d.status.padEnd(9)}  ${kind.padEnd(17)}  ${d.verdict.padEnd(11)}  ${conf.padStart(4)}  ${d.text}`
      );
    }
  });
}

export function decisionReviewCmd(
  projectRoot: string,
  action: "confirm" | "reject" | "edit",
  decisionId: string,
  text?: string
): void {
  withDb(projectRoot, (client) => {
    const resolved = resolveDecisionId(client, decisionId);
    if (!resolved) {
      console.error("Decision not found.");
      process.exitCode = 1;
      return;
    }
    if (action === "edit" && (!text || !text.trim())) {
      console.error("Provide updated decision text for `edit`.");
      process.exitCode = 1;
      return;
    }
    const updated = updateDecisionReview(client, resolved, action, text);
    if (!updated) {
      console.error("Decision not found.");
      process.exitCode = 1;
      return;
    }
    console.log(`Decision ${updated.id.slice(0, 10)} -> ${updated.status}: ${updated.text}`);
  });
}

export function redactExistingCmd(projectRoot: string): void {
  withDb(projectRoot, (client) => {
    const res = redactExistingLocalData(client);
    console.log(
      `Redacted ${res.valuesRedacted} secret value(s) across ${res.tasksUpdated} task(s) and ${res.eventsUpdated} event(s) (WAL truncated & VACUUMed).`
    );
  });
}

export function syncRequeueCmd(projectRoot: string): void {
  withDb(projectRoot, (client, projectId) => {
    const res = requeueAllForSync(client, projectId);
    console.log(
      `Re-queued for sync: ${res.tasks} task(s), ${res.agentRuns} run(s), ${res.events} event(s), ${res.checkpoints} checkpoint(s).`
    );
    console.log("Run `aiwork sync` to push redacted rows to the cloud.");
  });
}
