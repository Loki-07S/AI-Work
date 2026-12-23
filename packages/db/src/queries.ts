import { createHash } from "node:crypto";
import { and, desc, eq, like, sql } from "drizzle-orm";
import type { AgentKind, NormalizedEvent } from "@aiwork/core";
import { newId, nowMs } from "@aiwork/core";
import { redactDeep, redactText, REDACTION_VERSION } from "@aiwork/redact";
import type { SqliteDb } from "./sqlite.js";
import { agentRuns, checkpoints, events, projectMeta, projects, tasks } from "./schema.js";
import { reconcileContinueRequests, touchActivePin } from "./continue.js";

export function getMeta(client: SqliteDb, key: string): string | null {
  const row = client.db.select().from(projectMeta).where(eq(projectMeta.key, key)).get();
  return row?.value ?? null;
}

export function setMeta(client: SqliteDb, key: string, value: string): void {
  client.sqlite
    .prepare(
      `INSERT INTO project_meta(key, value) VALUES(?, ?)
       ON CONFLICT(key) DO UPDATE SET value=excluded.value`
    )
    .run(key, value);
}

export function ensureProject(
  client: SqliteDb,
  projectRoot: string,
  name?: string,
  gitRemote?: string | null
): { id: string; name: string; rootPath: string; gitRemote: string | null } {
  const existingId = getMeta(client, "project_id");
  if (existingId) {
    const row = client.db.select().from(projects).where(eq(projects.id, existingId)).get();
    if (row) {
      let nextRemote = row.gitRemote ?? null;
      if (gitRemote && gitRemote !== nextRemote) {
        nextRemote = gitRemote;
        client.sqlite
          .prepare(`UPDATE projects SET git_remote = ?, updated_at = ? WHERE id = ?`)
          .run(gitRemote, nowMs(), row.id);
      }
      return { id: row.id, name: row.name, rootPath: row.rootPath, gitRemote: nextRemote };
    }
  }

  const id = newId();
  const ts = nowMs();
  const projectName = name ?? pathBasename(projectRoot);
  const remoteVal = gitRemote ?? null;
  client.db.insert(projects).values({
    id,
    orgId: null,
    name: projectName,
    rootPath: projectRoot,
    gitRemote: remoteVal,
    createdAt: ts,
    updatedAt: ts,
  }).run();
  setMeta(client, "project_id", id);
  return { id, name: projectName, rootPath: projectRoot, gitRemote: remoteVal };
}

function pathBasename(p: string): string {
  const parts = p.replace(/\\/g, "/").split("/").filter(Boolean);
  return parts[parts.length - 1] || "project";
}

export function getActiveTaskId(client: SqliteDb): string | null {
  const active = getMeta(client, "active_task_id");
  if (!active) return null;
  const expRaw = getMeta(client, "active_task_pin_expires_at");
  if (expRaw) {
    const exp = Number(expRaw);
    if (Number.isFinite(exp) && nowMs() > exp) {
      setActiveTaskId(client, null);
      client.sqlite
        .prepare(`DELETE FROM project_meta WHERE key IN ('pinned_remote_task_id', 'active_task_pin_expires_at')`)
        .run();
      return null;
    }
  }
  return active;
}

export function setActiveTaskId(client: SqliteDb, taskId: string | null): void {
  if (taskId == null) {
    client.sqlite.prepare(`DELETE FROM project_meta WHERE key = ?`).run("active_task_id");
    return;
  }
  setMeta(client, "active_task_id", taskId);
}

export function formatPlaceholderTitle(rawPrompt: string): string {
  const redacted = redactText(rawPrompt).text.replace(/\s+/g, " ").trim();
  if (!redacted) return "";
  return redacted.length <= 60 ? redacted : `${redacted.slice(0, 59)}…`;
}

export function createTask(
  client: SqliteDb,
  projectId: string,
  title: string,
  source: "manual" | "auto" = "manual",
  titleSource?: "prompt" | "ai" | "manual"
): string {
  const id = newId();
  const ts = nowMs();
  const resolvedTitleSource = titleSource ?? (source === "manual" ? "manual" : "prompt");
  client.db
    .insert(tasks)
    .values({
      id,
      projectId,
      title,
      titleSource: resolvedTitleSource,
      status: "open",
      source,
      createdAt: ts,
      updatedAt: ts,
    })
    .run();
  client.sqlite
    .prepare(`INSERT INTO tasks_fts(task_id, title) VALUES(?, ?)`)
    .run(id, title);
  return id;
}

export function renameTask(
  client: SqliteDb,
  taskId: string,
  newTitle: string
): { id: string; title: string; titleSource: "manual" } {
  const cleaned = redactText(newTitle).text.replace(/\s+/g, " ").trim();
  if (!cleaned) {
    throw new Error("Task title cannot be empty");
  }
  const ts = nowMs();
  const res = client.sqlite
    .prepare(`UPDATE tasks SET title = ?, title_source = 'manual', updated_at = ? WHERE id = ?`)
    .run(cleaned, ts, taskId);
  if (res.changes === 0) {
    throw new Error(`Task not found: ${taskId}`);
  }
  client.sqlite.prepare(`DELETE FROM tasks_fts WHERE task_id = ?`).run(taskId);
  client.sqlite.prepare(`INSERT INTO tasks_fts(task_id, title) VALUES(?, ?)`).run(taskId, cleaned);
  return { id: taskId, title: cleaned, titleSource: "manual" };
}

export function updateTaskTitleFromAi(
  client: SqliteDb,
  taskId: string,
  aiTitle: string
): boolean {
  const row = client.sqlite
    .prepare(`SELECT title_source as titleSource FROM tasks WHERE id = ?`)
    .get(taskId) as { titleSource: string } | undefined;
  if (!row || row.titleSource !== "prompt") {
    return false;
  }
  const ts = nowMs();
  client.sqlite
    .prepare(`UPDATE tasks SET title = ?, title_source = 'ai', updated_at = ? WHERE id = ? AND title_source = 'prompt'`)
    .run(aiTitle, ts, taskId);
  client.sqlite.prepare(`DELETE FROM tasks_fts WHERE task_id = ?`).run(taskId);
  client.sqlite.prepare(`INSERT INTO tasks_fts(task_id, title) VALUES(?, ?)`).run(taskId, aiTitle);
  return true;
}

export function listTasks(client: SqliteDb, projectId: string) {
  return client.db
    .select()
    .from(tasks)
    .where(eq(tasks.projectId, projectId))
    .orderBy(desc(tasks.updatedAt))
    .all();
}

export function getOrCreateRunForSession(
  client: SqliteDb,
  args: {
    projectId: string;
    agent: AgentKind;
    externalSessionId: string;
    model?: string | null;
    titleHint?: string;
  }
): { runId: string; taskId: string; created: boolean } {
  // 1. Check existing run for this conversation first
  const existing = client.db
    .select()
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.projectId, args.projectId),
        eq(agentRuns.agent, args.agent),
        eq(agentRuns.externalSessionId, args.externalSessionId)
      )
    )
    .get();

  if (existing) {
    if (args.model && !existing.model) {
      client.db
        .update(agentRuns)
        .set({ model: args.model, updatedAt: nowMs() })
        .where(eq(agentRuns.id, existing.id))
        .run();
    }
    if (args.titleHint) {
      const tRow = client.sqlite
        .prepare(`SELECT title_source FROM tasks WHERE id = ?`)
        .get(existing.taskId) as { title_source: string } | undefined;
      if (tRow?.title_source === "auto") {
        const nextTitle = args.titleHint.slice(0, 80);
        const tsNow = nowMs();
        client.sqlite
          .prepare(`UPDATE tasks SET title = ?, title_source = 'prompt', updated_at = ? WHERE id = ? AND title_source = 'auto'`)
          .run(nextTitle, tsNow, existing.taskId);
        client.sqlite.prepare(`DELETE FROM tasks_fts WHERE task_id = ?`).run(existing.taskId);
        client.sqlite.prepare(`INSERT INTO tasks_fts(task_id, title) VALUES(?, ?)`).run(existing.taskId, nextTitle);
      }
    }
    return { runId: existing.id, taskId: existing.taskId, created: false };
  }

  // 2. Check for a manual pin (active_task_id)
  let taskId = getActiveTaskId(client);
  if (taskId) {
    const t = client.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!t) {
      taskId = null;
    } else if (t.isRemote === 1 && getMeta(client, "pinned_remote_task_id") !== taskId) {
      // Never route new chats to a remote task unless explicitly pinned via `task continue`
      taskId = null;
    } else {
      touchActivePin(client);
    }
  }

  // 3. Create an inferred ("auto") task; auto tasks never set active_task_id
  if (!taskId) {
    const title =
      args.titleHint?.slice(0, 80) ||
      `${args.agent} session ${args.externalSessionId.slice(0, 8)}`;
    taskId = createTask(client, args.projectId, title, "auto");
  }

  const runId = newId();
  const ts = nowMs();
  client.db
    .insert(agentRuns)
    .values({
      id: runId,
      taskId,
      projectId: args.projectId,
      agent: args.agent,
      externalSessionId: args.externalSessionId,
      model: args.model ?? null,
      status: "running",
      startedAt: ts,
      endedAt: null,
      updatedAt: ts,
    })
    .run();

  return { runId, taskId, created: true };
}

function extractSearchText(ev: NormalizedEvent): { payloadText: string; filePaths: string } {
  const p = ev.payload;
  const parts: string[] = [];
  const paths: string[] = [];
  if (typeof p.text === "string") parts.push(p.text);
  if (typeof p.command === "string") parts.push(p.command);
  if (typeof p.message === "string") parts.push(p.message);
  if (typeof p.path === "string") paths.push(p.path);
  if (typeof p.tool === "string") parts.push(p.tool);
  if (typeof p.outputTruncated === "string") parts.push(p.outputTruncated.slice(0, 2000));
  if (Array.isArray(p.attachmentPaths)) {
    for (const ap of p.attachmentPaths) if (typeof ap === "string") paths.push(ap);
  }
  return { payloadText: parts.join("\n"), filePaths: paths.join(" ") };
}

export function insertNormalizedEvents(
  client: SqliteDb,
  projectId: string,
  normalized: NormalizedEvent[]
): { inserted: number; skipped: number } {
  let inserted = 0;
  let skipped = 0;

  const insertStmt = client.sqlite.prepare(`
    INSERT INTO events (
      id, project_id, task_id, agent_run_id, type, ts, agent,
      generation_id, parent_event_id, dedupe_key, summary,
      payload_json, raw_payload, is_derived, redactions, redaction_version, updated_at
    ) VALUES (
      @id, @projectId, @taskId, @agentRunId, @type, @ts, @agent,
      @generationId, @parentEventId, @dedupeKey, @summary,
      @payloadJson, @rawPayload, @isDerived, @redactions, @redactionVersion, @updatedAt
    )
  `);

  const ftsStmt = client.sqlite.prepare(`
    INSERT INTO events_fts(event_id, task_id, type, summary, payload_text, file_paths)
    VALUES (?, ?, ?, ?, ?, ?)
  `);

  const affectedTasks = new Map<
    string,
    { hasMeaningful: boolean; hasStop: boolean; hasDone: boolean; hasContradiction: boolean }
  >();

  const tx = client.sqlite.transaction((items: NormalizedEvent[]) => {
    for (const ev of items) {
      const promptText =
        ev.type === "USER_PROMPT"
          ? typeof ev.payload.text === "string"
            ? ev.payload.text
            : typeof (ev.payload.text as { text?: unknown } | undefined)?.text === "string"
              ? String((ev.payload.text as { text: string }).text)
              : ev.summary
          : undefined;
      const titleHint = promptText ? formatPlaceholderTitle(promptText) : undefined;
      const { runId, taskId } = getOrCreateRunForSession(client, {
        projectId,
        agent: ev.agent,
        externalSessionId: ev.externalSessionId,
        model: ev.model,
        titleHint,
      });

      if (ev.type === "TASK_COMPLETED" || (ev.type === "ERROR" && ev.payload.failureType === "stop_error")) {
        const status =
          ev.type === "TASK_COMPLETED"
            ? "completed"
            : String((ev.payload as { status?: string }).status ?? "error");
        client.db
          .update(agentRuns)
          .set({
            status: status === "completed" ? "completed" : status === "aborted" ? "aborted" : "error",
            endedAt: ev.ts,
            updatedAt: nowMs(),
          })
          .where(eq(agentRuns.id, runId))
          .run();
      }

      const id = newId();
      const dedupeKey = ev.dedupeKey ?? null;
      try {
        insertStmt.run({
          id,
          projectId,
          taskId,
          agentRunId: runId,
          type: ev.type,
          ts: ev.ts,
          agent: ev.agent,
          generationId: ev.generationId ?? null,
          parentEventId: ev.parentEventId ?? null,
          dedupeKey,
          summary: ev.summary,
          payloadJson: JSON.stringify(ev.payload),
          rawPayload: ev.rawPayload != null ? JSON.stringify(ev.rawPayload) : null,
          isDerived: ev.isDerived ? 1 : 0,
          redactions: ev.redactions ?? 0,
          redactionVersion: ev.redactionVersion ?? REDACTION_VERSION,
          updatedAt: nowMs(),
        });
        const search = extractSearchText(ev);
        ftsStmt.run(id, taskId, ev.type, ev.summary, search.payloadText, search.filePaths);
        client.db
          .update(tasks)
          .set({ updatedAt: nowMs() })
          .where(eq(tasks.id, taskId))
          .run();
        inserted++;

        const flags = affectedTasks.get(taskId) ?? {
          hasMeaningful: false,
          hasStop: false,
          hasDone: false,
          hasContradiction: false,
        };
        const evType: string = ev.type;
        if (["USER_PROMPT", "FILE_EDIT", "COMMAND", "TEST", "ERROR", "RESTORE", "TASK_COMPLETED", "TASK_DONE"].includes(evType)) {
          flags.hasMeaningful = true;
        }
        if (evType === "TASK_COMPLETED" || evType === "TASK_DONE" || evType === "RESTORE") {
          flags.hasStop = true;
        }
        if (evType === "TASK_DONE") flags.hasDone = true;
        if (
          evType === "ERROR" ||
          evType === "RESTORE" ||
          (evType === "TEST" && (ev.payload as { passed?: boolean }).passed === false)
        ) {
          flags.hasContradiction = true;
        }
        affectedTasks.set(taskId, flags);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("UNIQUE") || msg.includes("unique")) {
          skipped++;
        } else {
          throw err;
        }
      }
    }

    // Atomically enqueue intelligence jobs inside the same SQLite transaction
    for (const [taskId, flags] of affectedTasks.entries()) {
      const hash = computeTaskEventsHashFromDb(client, taskId);
      if (flags.hasMeaningful) {
        enqueueIntelligenceJob(client, {
          projectId,
          taskId,
          jobType: "outcome_update",
          eventsHash: hash,
          debounceMs: 2_000,
        });
      }
      if (flags.hasStop) {
        const debounceMs = flags.hasDone ? 0 : 15_000;
        enqueueIntelligenceJob(client, {
          projectId,
          taskId,
          jobType: "summary_generate",
          eventsHash: hash,
          debounceMs,
        });
        enqueueIntelligenceJob(client, {
          projectId,
          taskId,
          jobType: "decision_extract",
          eventsHash: hash,
          debounceMs,
        });
      }
      if (flags.hasContradiction) {
        const hasDecisions = Boolean(
          client.sqlite.prepare(`SELECT 1 FROM decisions WHERE task_id = ? LIMIT 1`).get(taskId)
        );
        if (hasDecisions) {
          enqueueIntelligenceJob(client, {
            projectId,
            taskId,
            jobType: "decision_reverify",
            eventsHash: hash,
            debounceMs: 5_000,
          });
        }
      }
    }
  });

  tx(normalized);
  if (inserted > 0) {
    reconcileContinueRequests(client, projectId);
  }
  return { inserted, skipped };
}

export function listEventsForTask(
  client: SqliteDb,
  taskId: string,
  limit = 500,
  opts?: { offset?: number; order?: "asc" | "desc" }
) {
  const offset = Math.max(0, opts?.offset ?? 0);
  if (opts?.order === "desc") {
    return client.db
      .select()
      .from(events)
      .where(eq(events.taskId, taskId))
      .orderBy(desc(events.ts), desc(events.id))
      .limit(limit)
      .offset(offset)
      .all()
      .reverse();
  }
  return client.db
    .select()
    .from(events)
    .where(eq(events.taskId, taskId))
    .orderBy(events.ts, events.id)
    .limit(limit)
    .offset(offset)
    .all();
}

export function countEventsForTask(client: SqliteDb, taskId: string): number {
  const row = client.sqlite
    .prepare(`SELECT COUNT(*) AS cnt FROM events WHERE task_id = ?`)
    .get(taskId) as { cnt: number } | undefined;
  return Number(row?.cnt ?? 0);
}

export function listRecentEvents(client: SqliteDb, projectId: string, limit = 50) {
  return client.db
    .select()
    .from(events)
    .where(eq(events.projectId, projectId))
    .orderBy(desc(events.ts))
    .limit(limit)
    .all();
}

export function fileChangesForTask(client: SqliteDb, taskId: string) {
  return client.db
    .select()
    .from(events)
    .where(and(eq(events.taskId, taskId), eq(events.type, "FILE_EDIT")))
    .orderBy(events.ts)
    .all();
}

export function searchLocal(client: SqliteDb, query: string, limit = 40) {
  const q = query.trim();
  if (!q) return [];

  // Prefer FTS; fall back to LIKE
  try {
    const rows = client.sqlite
      .prepare(
        `SELECT event_id, task_id, type, summary, payload_text, file_paths,
                snippet(events_fts, 3, '[', ']', '…', 12) AS snip
         FROM events_fts
         WHERE events_fts MATCH ?
         LIMIT ?`
      )
      .all(sanitizeFts(q), limit) as Array<{
      event_id: string;
      task_id: string;
      type: string;
      summary: string;
      payload_text: string;
      file_paths: string;
      snip: string;
    }>;
    return rows.map((r) => ({
      eventId: r.event_id,
      taskId: r.task_id,
      type: r.type,
      summary: r.summary,
      snippet: r.snip || r.summary,
      payloadText: r.payload_text
        ? r.payload_text.slice(0, r.type === "USER_PROMPT" ? 1500 : 500)
        : undefined,
      filePaths: r.file_paths,
    }));
  } catch {
    const likeQ = `%${q}%`;
    const rows = client.db
      .select()
      .from(events)
      .where(like(events.summary, likeQ))
      .orderBy(desc(events.ts))
      .limit(limit)
      .all();
    return rows.map((r) => ({
      eventId: r.id,
      taskId: r.taskId,
      type: r.type,
      summary: r.summary ?? "",
      snippet: r.summary ?? "",
      filePaths: "",
    }));
  }
}

function sanitizeFts(q: string): string {
  // Quote tokens for FTS5 prefix safety
  return q
    .split(/\s+/)
    .filter(Boolean)
    .map((t) => `"${t.replace(/"/g, "")}"*`)
    .join(" ");
}

export function createCheckpoint(
  client: SqliteDb,
  args: {
    projectId: string;
    taskId: string;
    agentRunId?: string | null;
    gitCommit: string;
    gitBranch?: string | null;
    dirty: boolean;
    label?: string | null;
    kind?: string | null;
    snapshotRef?: string | null;
    treeHash?: string | null;
    runId?: string | null;
    eventSeq?: number | null;
    trigger?: string | null;
    statsJson?: string | null;
    skippedJson?: string | null;
  }
): string {
  const id = newId();
  const ts = nowMs();
  const eventCountRow = client.sqlite
    .prepare(`SELECT COUNT(*) AS cnt FROM events WHERE task_id = ?`)
    .get(args.taskId) as { cnt: number } | undefined;
  const eventSeq = args.eventSeq ?? eventCountRow?.cnt ?? 0;

  client.db
    .insert(checkpoints)
    .values({
      id,
      projectId: args.projectId,
      taskId: args.taskId,
      agentRunId: args.agentRunId ?? args.runId ?? null,
      gitCommit: args.gitCommit,
      gitBranch: args.gitBranch ?? null,
      dirty: args.dirty ? 1 : 0,
      label: args.label ?? null,
      kind: args.kind ?? "commit",
      snapshotRef: args.snapshotRef ?? null,
      treeHash: args.treeHash ?? null,
      runId: args.runId ?? args.agentRunId ?? null,
      eventSeq,
      trigger: args.trigger ?? args.kind ?? "commit",
      statsJson: args.statsJson ?? null,
      skippedJson: args.skippedJson ?? null,
      createdAt: ts,
      updatedAt: ts,
    })
    .run();
  return id;
}

export function listCheckpoints(
  client: SqliteDb,
  taskId: string,
  opts: { includeTurn?: boolean } = {}
) {
  const rows = client.db
    .select()
    .from(checkpoints)
    .where(eq(checkpoints.taskId, taskId))
    .orderBy(desc(checkpoints.createdAt))
    .all();
  if (opts.includeTurn) return rows;
  return rows.filter((r) => r.kind !== "turn_start" && r.kind !== "turn_end");
}

export function listAllCheckpointsForProject(client: SqliteDb, projectId: string) {
  return client.db
    .select()
    .from(checkpoints)
    .where(eq(checkpoints.projectId, projectId))
    .orderBy(desc(checkpoints.createdAt))
    .all();
}

export function getLatestPreRestoreCheckpoint(
  client: SqliteDb,
  projectId: string,
  taskId?: string
) {
  const sqlStr = taskId
    ? `SELECT * FROM checkpoints WHERE project_id = ? AND task_id = ? AND kind = 'pre_restore' ORDER BY created_at DESC LIMIT 1`
    : `SELECT * FROM checkpoints WHERE project_id = ? AND kind = 'pre_restore' ORDER BY created_at DESC LIMIT 1`;
  const row = (taskId
    ? client.sqlite.prepare(sqlStr).get(projectId, taskId)
    : client.sqlite.prepare(sqlStr).get(projectId)) as Record<string, unknown> | undefined;
  if (!row) return undefined;
  return getCheckpoint(client, String(row.id));
}

export function getTaskTouchedPaths(client: SqliteDb, taskId: string): string[] {
  const paths = new Set<string>();
  const evRows = client.sqlite
    .prepare(`SELECT payload_json FROM events WHERE task_id = ? AND type = 'FILE_EDIT'`)
    .all(taskId) as Array<{ payload_json: string }>;
  for (const r of evRows) {
    try {
      const p = JSON.parse(r.payload_json) as { path?: string; file?: string };
      const fp = p.path ?? p.file;
      if (fp) paths.add(String(fp).replace(/\\/g, "/"));
    } catch {
      /* ignore */
    }
  }
  const cpRows = client.sqlite
    .prepare(`SELECT stats_json FROM checkpoints WHERE task_id = ? AND stats_json IS NOT NULL`)
    .all(taskId) as Array<{ stats_json: string }>;
  for (const r of cpRows) {
    try {
      const s = JSON.parse(r.stats_json) as {
        added?: string[];
        modified?: string[];
        deleted?: string[];
      };
      for (const p of [...(s.added ?? []), ...(s.modified ?? []), ...(s.deleted ?? [])]) {
        if (p) paths.add(String(p).replace(/\\/g, "/"));
      }
    } catch {
      /* ignore */
    }
  }
  return [...paths];
}

export function emitCheckpointEvent(
  client: SqliteDb,
  args: {
    projectId: string;
    taskId: string;
    agentRunId?: string | null;
    type: "CHECKPOINT" | "CHECKPOINT_RESTORED";
    summary: string;
    payload: Record<string, unknown>;
  }
): string {
  const id = newId();
  const ts = nowMs();
  let runId = args.agentRunId ?? null;
  if (!runId) {
    const r = client.sqlite
      .prepare(`SELECT id FROM agent_runs WHERE task_id = ? ORDER BY started_at DESC LIMIT 1`)
      .get(args.taskId) as { id: string } | undefined;
    if (r) {
      runId = r.id;
    } else {
      runId = newId();
      client.sqlite
        .prepare(
          `INSERT INTO agent_runs (id, task_id, project_id, agent, external_session_id, status, started_at, ended_at, updated_at)
           VALUES (?, ?, ?, 'cursor', ?, 'completed', ?, ?, ?)`
        )
        .run(runId, args.taskId, args.projectId, `manual-${runId}`, ts, ts, ts);
    }
  }
  client.sqlite
    .prepare(
      `INSERT INTO events (id, project_id, task_id, agent_run_id, type, ts, agent, summary, payload_json, is_derived, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'cursor', ?, ?, 1, ?)`
    )
    .run(
      id,
      args.projectId,
      args.taskId,
      runId,
      args.type,
      ts,
      args.summary,
      JSON.stringify(args.payload),
      ts
    );
  return id;
}

export function getCheckpoint(client: SqliteDb, id: string) {
  const exact = client.db.select().from(checkpoints).where(eq(checkpoints.id, id)).get();
  if (exact) return exact;
  if (!id || id.length < 4) return undefined;
  const rows = client.sqlite
    .prepare(
      `SELECT id, project_id as projectId, task_id as taskId, agent_run_id as agentRunId,
              git_commit as gitCommit, git_branch as gitBranch, dirty, label,
              kind, snapshot_ref as snapshotRef, tree_hash as treeHash, run_id as runId,
              event_seq as eventSeq, trigger, stats_json as statsJson, skipped_json as skippedJson,
              created_at as createdAt, updated_at as updatedAt
       FROM checkpoints WHERE id LIKE ? LIMIT 2`
    )
    .all(`${id}%`) as Array<{
      id: string;
      projectId: string;
      taskId: string;
      agentRunId: string | null;
      gitCommit: string;
      gitBranch: string | null;
      dirty: number;
      label: string | null;
      kind: string;
      snapshotRef: string | null;
      treeHash: string | null;
      runId: string | null;
      eventSeq: number | null;
      trigger: string | null;
      statsJson: string | null;
      skippedJson: string | null;
      createdAt: number;
      updatedAt: number;
    }>;
  return rows.length === 1 ? rows[0] : undefined;
}

export function insertDecisionEvent(
  client: SqliteDb,
  args: {
    projectId: string;
    taskId: string;
    agentRunId: string;
    agent: AgentKind;
    text: string;
    sourceEventIds: string[];
    confidence?: number | null;
  }
): string {
  const id = newId();
  const ts = nowMs();
  const summary = args.text.slice(0, 120);
  const payload = {
    text: args.text,
    confidence: args.confidence ?? null,
    sourceEventIds: args.sourceEventIds,
  };
  client.sqlite
    .prepare(
      `INSERT INTO events (
        id, project_id, task_id, agent_run_id, type, ts, agent,
        generation_id, parent_event_id, dedupe_key, summary,
        payload_json, raw_payload, is_derived, updated_at
      ) VALUES (?, ?, ?, ?, 'DECISION', ?, ?, NULL, NULL, ?, ?, ?, NULL, 1, ?)`
    )
    .run(
      id,
      args.projectId,
      args.taskId,
      args.agentRunId,
      ts,
      args.agent,
      `decision-${id}`,
      summary,
      JSON.stringify(payload),
      ts
    );
  client.sqlite
    .prepare(
      `INSERT INTO events_fts(event_id, task_id, type, summary, payload_text, file_paths)
       VALUES (?, ?, 'DECISION', ?, ?, '')`
    )
    .run(id, args.taskId, summary, args.text);
  return id;
}

export function countEvents(client: SqliteDb, projectId: string): number {
  const row = client.sqlite
    .prepare(`SELECT COUNT(*) as c FROM events WHERE project_id = ?`)
    .get(projectId) as { c: number };
  return row.c;
}

export type MergeTasksResult = {
  sourceTaskId: string;
  targetTaskId: string;
  movedRuns: number;
  movedEvents: number;
  movedCheckpoints: number;
  mergeEventId: string;
};

/**
 * Merge a source task into a target task: moves all agent runs, events,
 * FTS index rows, and checkpoints to targetTaskId, marks source as merged,
 * and records a TASK_MERGED audit event on targetTaskId.
 */
export function mergeTasks(
  client: SqliteDb,
  sourceTaskId: string,
  targetTaskId: string
): MergeTasksResult {
  if (sourceTaskId === targetTaskId) {
    throw new Error("Cannot merge a task into itself");
  }

  const source = client.db.select().from(tasks).where(eq(tasks.id, sourceTaskId)).get();
  if (!source) {
    throw new Error(`Source task not found: ${sourceTaskId}`);
  }
  const target = client.db.select().from(tasks).where(eq(tasks.id, targetTaskId)).get();
  if (!target) {
    throw new Error(`Target task not found: ${targetTaskId}`);
  }
  if (source.projectId !== target.projectId) {
    throw new Error("Cannot merge tasks across different projects");
  }

  const tx = client.sqlite.transaction((): MergeTasksResult => {
    const ts = nowMs();

    const movedRuns = client.sqlite
      .prepare(`UPDATE agent_runs SET task_id = ?, updated_at = ? WHERE task_id = ?`)
      .run(targetTaskId, ts, sourceTaskId).changes;

    const movedEvents = client.sqlite
      .prepare(`UPDATE events SET task_id = ?, updated_at = ? WHERE task_id = ?`)
      .run(targetTaskId, ts, sourceTaskId).changes;

    client.sqlite
      .prepare(`UPDATE events_fts SET task_id = ? WHERE task_id = ?`)
      .run(targetTaskId, sourceTaskId);

    const movedCheckpoints = client.sqlite
      .prepare(`UPDATE checkpoints SET task_id = ?, updated_at = ? WHERE task_id = ?`)
      .run(targetTaskId, ts, sourceTaskId).changes;

    if (getActiveTaskId(client) === sourceTaskId) {
      setActiveTaskId(client, targetTaskId);
    }

    client.sqlite
      .prepare(`UPDATE tasks SET status = 'merged', updated_at = ? WHERE id = ?`)
      .run(ts, sourceTaskId);

    client.sqlite
      .prepare(`UPDATE tasks SET updated_at = ? WHERE id = ?`)
      .run(ts, targetTaskId);

    const latestRun = client.sqlite
      .prepare(`SELECT id, agent FROM agent_runs WHERE task_id = ? ORDER BY started_at DESC LIMIT 1`)
      .get(targetTaskId) as { id: string; agent: string } | undefined;

    const mergeEventId = newId();
    const summary = `Merged task "${source.title}" (${sourceTaskId.slice(0, 10)})`;
    const payload = {
      sourceTaskId,
      sourceTitle: source.title,
      targetTaskId,
      movedRuns,
      movedEvents,
      movedCheckpoints,
    };

    client.sqlite
      .prepare(
        `INSERT INTO events (
          id, project_id, task_id, agent_run_id, type, ts, agent,
          generation_id, parent_event_id, dedupe_key, summary,
          payload_json, raw_payload, is_derived, updated_at
        ) VALUES (?, ?, ?, ?, 'TASK_MERGED', ?, ?, NULL, NULL, ?, ?, ?, NULL, 1, ?)`
      )
      .run(
        mergeEventId,
        target.projectId,
        targetTaskId,
        latestRun?.id ?? "system",
        ts,
        latestRun?.agent ?? "system",
        `merge-${mergeEventId}`,
        summary,
        JSON.stringify(payload),
        ts
      );

    client.sqlite
      .prepare(
        `INSERT INTO events_fts(event_id, task_id, type, summary, payload_text, file_paths)
         VALUES (?, ?, 'TASK_MERGED', ?, ?, '')`
      )
      .run(mergeEventId, targetTaskId, summary, `${source.title} ${sourceTaskId}`);

    return {
      sourceTaskId,
      targetTaskId,
      movedRuns,
      movedEvents,
      movedCheckpoints,
      mergeEventId,
    };
  });

  return tx();
}

export type TaskKind = "task" | "exploration";

export type TaskWithMeta = {
  id: string;
  projectId: string;
  title: string;
  status: string;
  source: string;
  createdAt: number;
  updatedAt: number;
  eventCount: number;
  fileEditCount: number;
  checkpointCount: number;
  kind: TaskKind;
};

/**
 * List tasks with event/file-edit/checkpoint counts and classify pure
 * read-only auto-sessions (no file edits, no checkpoints) as "exploration".
 */
export function listTasksWithMeta(
  client: SqliteDb,
  projectId: string,
  opts?: { includeMerged?: boolean }
): TaskWithMeta[] {
  const whereMerged = opts?.includeMerged ? "" : "AND t.status != 'merged'";
  const rows = client.sqlite
    .prepare(
      `SELECT t.id, t.project_id as projectId, t.title, t.status, t.source,
              t.created_at as createdAt, t.updated_at as updatedAt,
              (SELECT COUNT(*) FROM events e WHERE e.task_id = t.id) as eventCount,
              (SELECT COUNT(*) FROM events e WHERE e.task_id = t.id AND e.type = 'FILE_EDIT') as fileEditCount,
              (SELECT COUNT(*) FROM checkpoints c WHERE c.task_id = t.id) as checkpointCount
       FROM tasks t
       WHERE t.project_id = ? ${whereMerged}
       ORDER BY t.updated_at DESC`
    )
    .all(projectId) as Array<Omit<TaskWithMeta, "kind">>;

  return rows.map((r) => ({
    ...r,
    kind:
      r.source === "auto" &&
      r.status === "open" &&
      r.fileEditCount === 0 &&
      r.checkpointCount === 0
        ? "exploration"
        : "task",
  }));
}

const STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "what", "how", "why",
  "are", "was", "were", "does", "into", "about", "your", "have", "will", "can",
  "file", "files", "code", "work", "folder", "explain", "summarize", "check",
]);

function extractKeywords(text: string): Set<string> {
  const words = text.toLowerCase().match(/[a-z0-9_]{3,}/g) ?? [];
  const out = new Set<string>();
  for (const w of words) {
    if (!STOPWORDS.has(w)) out.add(w);
  }
  return out;
}

function touchedFilesForTask(client: SqliteDb, taskId: string): Set<string> {
  const rows = client.sqlite
    .prepare(
      `SELECT payload_json as payloadJson FROM events
       WHERE task_id = ? AND type IN ('FILE_EDIT', 'FILE_READ')`
    )
    .all(taskId) as Array<{ payloadJson: string }>;
  const files = new Set<string>();
  for (const r of rows) {
    try {
      const p = JSON.parse(r.payloadJson) as { path?: string };
      if (p.path) files.add(p.path.replace(/\\/g, "/").toLowerCase());
    } catch {
      /* ignore */
    }
  }
  return files;
}

export type RelatedTaskSuggestion = {
  taskId: string;
  title: string;
  status: string;
  source: string;
  kind: TaskKind;
  sharedFiles: string[];
  sharedKeywords: string[];
  score: number;
};

/**
 * Suggest related non-merged tasks in the same project based on
 * overlapping touched files (+3 each) and title keywords (+1 each).
 */
export function findRelatedTasks(
  client: SqliteDb,
  projectId: string,
  taskId: string,
  limit = 3
): RelatedTaskSuggestion[] {
  const all = listTasksWithMeta(client, projectId);
  const current = all.find((t) => t.id === taskId);
  if (!current) return [];

  const myFiles = touchedFilesForTask(client, taskId);
  const myKeywords = extractKeywords(current.title);

  const suggestions: RelatedTaskSuggestion[] = [];
  for (const other of all) {
    if (other.id === taskId) continue;

    const otherFiles = touchedFilesForTask(client, other.id);
    const sharedFiles: string[] = [];
    for (const f of myFiles) {
      if (otherFiles.has(f)) sharedFiles.push(f);
    }

    const otherKeywords = extractKeywords(other.title);
    const sharedKeywords: string[] = [];
    for (const k of myKeywords) {
      if (otherKeywords.has(k)) sharedKeywords.push(k);
    }

    const score = sharedFiles.length * 3 + sharedKeywords.length;
    if (score > 0) {
      suggestions.push({
        taskId: other.id,
        title: other.title,
        status: other.status,
        source: other.source,
        kind: other.kind,
        sharedFiles,
        sharedKeywords,
        score,
      });
    }
  }

  suggestions.sort((a, b) => b.score - a.score);
  return suggestions.slice(0, limit);
}

export function resolveTaskId(
  client: SqliteDb,
  projectId: string,
  idOrPrefix: string
): string | null {
  const rows = client.sqlite
    .prepare(`SELECT id FROM tasks WHERE project_id = ? AND (id = ? OR id LIKE ?) LIMIT 2`)
    .all(projectId, idOrPrefix, `${idOrPrefix}%`) as Array<{ id: string }>;
  return rows.length === 1 ? rows[0].id : null;
}

export type RedactExistingResult = {
  tasksUpdated: number;
  eventsUpdated: number;
  valuesRedacted: number;
};

/**
 * Scrub secrets from existing local tasks, events, and FTS rows,
 * then enable secure_delete, truncate WAL, and VACUUM so deleted
 * secret bytes do not remain in unallocated SQLite/WAL pages.
 */
export function redactExistingLocalData(client: SqliteDb): RedactExistingResult {
  client.sqlite.pragma("secure_delete = ON");

  let tasksUpdated = 0;
  let eventsUpdated = 0;
  let valuesRedacted = 0;

  const tx = client.sqlite.transaction(() => {
    const ts = nowMs();

    const taskRows = client.sqlite
      .prepare(`SELECT id, title FROM tasks`)
      .all() as Array<{ id: string; title: string }>;
    const updTask = client.sqlite.prepare(`UPDATE tasks SET title = ?, updated_at = ? WHERE id = ?`);
    const delTaskFts = client.sqlite.prepare(`DELETE FROM tasks_fts WHERE task_id = ?`);
    const insTaskFts = client.sqlite.prepare(`INSERT INTO tasks_fts(task_id, title) VALUES (?, ?)`);

    for (const t of taskRows) {
      const res = redactText(t.title);
      if (res.count > 0) {
        updTask.run(res.text, ts, t.id);
        delTaskFts.run(t.id);
        insTaskFts.run(t.id, res.text);
        tasksUpdated++;
        valuesRedacted += res.count;
      }
    }

    const eventRows = client.sqlite
      .prepare(
        `SELECT id, task_id as taskId, type, summary, payload_json as payloadJson,
                raw_payload as rawPayload, redactions
         FROM events`
      )
      .all() as Array<{
      id: string;
      taskId: string;
      type: string;
      summary: string | null;
      payloadJson: string;
      rawPayload: string | null;
      redactions: number;
    }>;

    const updEvent = client.sqlite.prepare(
      `UPDATE events
       SET summary = ?, payload_json = ?, raw_payload = ?,
           redactions = ?, redaction_version = ?, updated_at = ?
       WHERE id = ?`
    );
    const delEvFts = client.sqlite.prepare(`DELETE FROM events_fts WHERE event_id = ?`);
    const insEvFts = client.sqlite.prepare(
      `INSERT INTO events_fts(event_id, task_id, type, summary, payload_text, file_paths)
       VALUES (?, ?, ?, ?, ?, ?)`
    );

    for (const e of eventRows) {
      let rowCount = 0;

      const sumRes = e.summary ? redactText(e.summary) : { text: "", count: 0 };
      const newSummary = e.summary != null ? sumRes.text : null;
      rowCount += sumRes.count;

      let newPayloadJson = e.payloadJson;
      let parsedPayload: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(e.payloadJson) as unknown;
        const pRes = redactDeep(parsed);
        rowCount += pRes.count;
        parsedPayload = (pRes.value ?? {}) as Record<string, unknown>;
        newPayloadJson = JSON.stringify(pRes.value);
      } catch {
        const pRes = redactText(e.payloadJson);
        rowCount += pRes.count;
        newPayloadJson = pRes.text;
      }

      let newRawPayload = e.rawPayload;
      if (e.rawPayload != null) {
        try {
          const parsedRaw = JSON.parse(e.rawPayload) as unknown;
          const rRes = redactDeep(parsedRaw);
          rowCount += rRes.count;
          newRawPayload = JSON.stringify(rRes.value);
        } catch {
          const rRes = redactText(e.rawPayload);
          rowCount += rRes.count;
          newRawPayload = rRes.text;
        }
      }

      if (rowCount > 0) {
        updEvent.run(
          newSummary,
          newPayloadJson,
          newRawPayload,
          (e.redactions ?? 0) + rowCount,
          REDACTION_VERSION,
          ts,
          e.id
        );

        const parts: string[] = [];
        const paths: string[] = [];
        if (typeof parsedPayload.text === "string") parts.push(parsedPayload.text);
        if (typeof parsedPayload.command === "string") parts.push(parsedPayload.command);
        if (typeof parsedPayload.message === "string") parts.push(parsedPayload.message);
        if (typeof parsedPayload.tool === "string") parts.push(parsedPayload.tool);
        if (typeof parsedPayload.outputTruncated === "string") parts.push(parsedPayload.outputTruncated.slice(0, 2000));
        if (typeof parsedPayload.path === "string") paths.push(parsedPayload.path);

        delEvFts.run(e.id);
        insEvFts.run(e.id, e.taskId, e.type, newSummary ?? "", parts.join("\n"), paths.join(" "));

        eventsUpdated++;
        valuesRedacted += rowCount;
      }
    }
  });

  tx();
  client.sqlite.pragma("wal_checkpoint(TRUNCATE)");
  client.sqlite.exec("VACUUM");
  client.sqlite.pragma("wal_checkpoint(TRUNCATE)");

  return { tasksUpdated, eventsUpdated, valuesRedacted };
}

/**
 * Re-queue all local tasks, agent runs, events, and checkpoints for cloud sync
 * by bumping updated_at and resetting sync_state.last_push_at.
 */
export function requeueAllForSync(
  client: SqliteDb,
  projectId: string
): { tasks: number; agentRuns: number; events: number; checkpoints: number } {
  const ts = nowMs();
  const tx = client.sqlite.transaction(() => {
    const t = client.sqlite
      .prepare(`UPDATE tasks SET updated_at = ? WHERE project_id = ?`)
      .run(ts, projectId).changes;
    const r = client.sqlite
      .prepare(`UPDATE agent_runs SET updated_at = ? WHERE project_id = ?`)
      .run(ts, projectId).changes;
    const e = client.sqlite
      .prepare(`UPDATE events SET updated_at = ? WHERE project_id = ?`)
      .run(ts, projectId).changes;
    const c = client.sqlite
      .prepare(`UPDATE checkpoints SET updated_at = ? WHERE project_id = ?`)
      .run(ts, projectId).changes;
    client.sqlite
      .prepare(`UPDATE sync_state SET last_push_at = NULL WHERE project_id = ?`)
      .run(projectId);
    return { tasks: t, agentRuns: r, events: e, checkpoints: c };
  });
  return tx();
}

export function getAttributionCache(client: SqliteDb, cacheKey: string): string | null {
  const row = client.sqlite
    .prepare(`SELECT result_json FROM attribution_cache WHERE cache_key = ?`)
    .get(cacheKey) as { result_json: string } | undefined;
  return row?.result_json ?? null;
}

export function setAttributionCache(client: SqliteDb, cacheKey: string, resultJson: string): void {
  client.sqlite
    .prepare(
      `INSERT INTO attribution_cache (cache_key, result_json, created_at)
       VALUES (?, ?, ?)
       ON CONFLICT(cache_key) DO UPDATE SET result_json = excluded.result_json, created_at = excluded.created_at`
    )
    .run(cacheKey, resultJson, nowMs());
}

export type AttributionCheckpointRow = {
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

export function listSnapshotsForAttribution(
  client: SqliteDb,
  projectId: string,
  opts: { sinceTs?: number; limit?: number } = {}
): AttributionCheckpointRow[] {
  const sinceTs = opts.sinceTs ?? 0;
  const limit = opts.limit ?? 200;
  // Fetch newest up to `limit`, then sort chronologically with deterministic tie-breakers
  const rows = client.sqlite
    .prepare(
      `SELECT id, task_id AS taskId, COALESCE(agent_run_id, run_id) AS agentRunId,
              kind, git_commit AS gitCommit, snapshot_ref AS snapshotRef,
              tree_hash AS treeHash, event_seq AS eventSeq, created_at AS createdAt
       FROM checkpoints
       WHERE project_id = ? AND is_remote = 0 AND created_at >= ?
       ORDER BY created_at DESC, COALESCE(event_seq, 0) DESC, id DESC
       LIMIT ?`
    )
    .all(projectId, sinceTs, limit) as AttributionCheckpointRow[];

  return rows.sort((a, b) => {
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
    const seqA = a.eventSeq ?? 0;
    const seqB = b.eventSeq ?? 0;
    if (seqA !== seqB) return seqA - seqB;
    const refSeqA = extractRefSeq(a.snapshotRef);
    const refSeqB = extractRefSeq(b.snapshotRef);
    if (refSeqA !== refSeqB) return refSeqA - refSeqB;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

function extractRefSeq(ref: string | null): number {
  if (!ref) return 0;
  const m = ref.match(/\/(\d+)$/);
  return m ? Number(m[1]) : 0;
}

export type AttributionEventRow = {
  id: string;
  taskId: string;
  agentRunId: string;
  type: string;
  ts: number;
  payloadJson: string;
};

export function listEventsForAttribution(
  client: SqliteDb,
  projectId: string,
  opts: { sinceTs?: number } = {}
): AttributionEventRow[] {
  const sinceTs = opts.sinceTs ?? 0;
  return client.sqlite
    .prepare(
      `SELECT id, task_id AS taskId, agent_run_id AS agentRunId, type, ts, payload_json AS payloadJson
       FROM events
       WHERE project_id = ? AND is_remote = 0 AND ts >= ?
         AND type IN ('USER_PROMPT', 'TASK_COMPLETED', 'FILE_EDIT', 'COMMAND', 'TEST')
       ORDER BY ts ASC, id ASC`
    )
    .all(projectId, sinceTs) as AttributionEventRow[];
}

export function listTaskTitlesMap(client: SqliteDb, projectId: string): Record<string, string> {
  const rows = client.sqlite
    .prepare(`SELECT id, title FROM tasks WHERE project_id = ?`)
    .all(projectId) as Array<{ id: string; title: string }>;
  const out: Record<string, string> = {};
  for (const r of rows) out[r.id] = r.title;
  return out;
}

export type StagingSessionState = "prepared" | "committed" | "undone" | "failed";

export type StagingSessionRow = {
  id: string;
  projectId: string;
  taskId: string;
  state: StagingSessionState;
  filesJson: string;
  hunkCount: number;
  backupPath: string;
  originalIndexSha256: string;
  resultingIndexSha256: string;
  indexTreeHash: string;
  committedSha: string | null;
  createdAt: number;
};

export function createStagingSession(
  client: SqliteDb,
  args: Omit<StagingSessionRow, "committedSha" | "createdAt"> & { committedSha?: string | null }
): void {
  client.sqlite
    .prepare(
      `INSERT INTO staging_sessions
       (id, project_id, task_id, state, files_json, hunk_count, backup_path, original_index_sha256, resulting_index_sha256, index_tree_hash, committed_sha, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      args.id,
      args.projectId,
      args.taskId,
      args.state,
      args.filesJson,
      args.hunkCount,
      args.backupPath,
      args.originalIndexSha256,
      args.resultingIndexSha256,
      args.indexTreeHash,
      args.committedSha ?? null,
      nowMs()
    );
}

export function updateStagingSessionState(
  client: SqliteDb,
  id: string,
  state: StagingSessionState,
  committedSha?: string | null
): void {
  if (committedSha !== undefined) {
    client.sqlite
      .prepare(`UPDATE staging_sessions SET state = ?, committed_sha = ? WHERE id = ?`)
      .run(state, committedSha, id);
  } else {
    client.sqlite
      .prepare(`UPDATE staging_sessions SET state = ? WHERE id = ?`)
      .run(state, id);
  }
}

export function getLatestStagingSession(
  client: SqliteDb,
  projectId: string,
  states?: StagingSessionState[]
): StagingSessionRow | null {
  const base = `SELECT id, project_id AS projectId, task_id AS taskId, state, files_json AS filesJson,
                       hunk_count AS hunkCount, backup_path AS backupPath,
                       original_index_sha256 AS originalIndexSha256,
                       resulting_index_sha256 AS resultingIndexSha256,
                       index_tree_hash AS indexTreeHash, committed_sha AS committedSha,
                       created_at AS createdAt
                FROM staging_sessions WHERE project_id = ?`;
  if (states && states.length > 0) {
    const placeholders = states.map(() => "?").join(", ");
    const row = client.sqlite
      .prepare(`${base} AND state IN (${placeholders}) ORDER BY created_at DESC, id DESC LIMIT 1`)
      .get(projectId, ...states) as StagingSessionRow | undefined;
    return row ?? null;
  }
  const row = client.sqlite
    .prepare(`${base} ORDER BY created_at DESC, id DESC LIMIT 1`)
    .get(projectId) as StagingSessionRow | undefined;
  return row ?? null;
}

export function getCommittedStagingSessionByTree(
  client: SqliteDb,
  projectId: string,
  treeHash: string
): StagingSessionRow | null {
  const row = client.sqlite
    .prepare(
      `SELECT id, project_id AS projectId, task_id AS taskId, state, files_json AS filesJson,
              hunk_count AS hunkCount, backup_path AS backupPath,
              original_index_sha256 AS originalIndexSha256,
              resulting_index_sha256 AS resultingIndexSha256,
              index_tree_hash AS indexTreeHash, committed_sha AS committedSha,
              created_at AS createdAt
       FROM staging_sessions
       WHERE project_id = ? AND state = 'committed' AND index_tree_hash = ? AND committed_sha IS NULL
       ORDER BY created_at DESC, id DESC LIMIT 1`
    )
    .get(projectId, treeHash) as StagingSessionRow | undefined;
  return row ?? null;
}

export type IntelligenceJobType =
  | "outcome_update"
  | "summary_generate"
  | "decision_extract"
  | "decision_reverify";

export type IntelligenceJobStatus = "pending" | "running" | "succeeded" | "failed" | "skipped";

export type IntelligenceJobRow = {
  id: string;
  projectId: string;
  taskId: string;
  jobType: IntelligenceJobType;
  eventsHash: string;
  dedupeKey: string;
  status: IntelligenceJobStatus;
  attempts: number;
  maxAttempts: number;
  debounceUntil: number;
  nextRunAt: number;
  model: string | null;
  provider: string | null;
  promptVersion: string | null;
  tokensUsed: number;
  lastError: string | null;
  leaseOwner: string | null;
  leaseExpiresAt: number | null;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
};

export type TaskIntelligenceStatusRow = {
  taskId: string;
  projectId: string;
  status: "idle" | "pending" | "running" | "succeeded" | "failed" | "disabled";
  lastEventsHash: string | null;
  lastProcessedEventTs: number | null;
  lastProcessedEventId: string | null;
  lastModel: string | null;
  lastPromptVersion: string | null;
  lastUpdatedAt: number | null;
  lastError: string | null;
  pendingJobsCount: number;
  updatedAt: number;
};

export function computeTaskEventsHashFromDb(client: SqliteDb, taskId: string): string {
  const rows = client.sqlite
    .prepare(`SELECT id, type, ts FROM events WHERE task_id = ? ORDER BY ts ASC, id ASC`)
    .all(taskId) as Array<{ id: string; type: string; ts: number }>;
  const payload = rows.map((r) => `${r.id}:${r.type}:${r.ts}`).join("|");
  return createHash("sha256").update(payload).digest("hex").slice(0, 32);
}

export function refreshTaskIntelligencePendingCount(client: SqliteDb, projectId: string, taskId: string): void {
  const row = client.sqlite
    .prepare(
      `SELECT COUNT(*) AS cnt FROM intelligence_jobs
       WHERE task_id = ? AND status IN ('pending', 'running')`
    )
    .get(taskId) as { cnt: number };
  const cnt = row?.cnt ?? 0;
  const ts = nowMs();
  const existing = client.sqlite
    .prepare(`SELECT status FROM task_intelligence_status WHERE task_id = ?`)
    .get(taskId) as { status: string } | undefined;
  const nextStatus =
    cnt > 0
      ? existing?.status === "running"
        ? "running"
        : "pending"
      : existing?.status === "failed" || existing?.status === "disabled"
        ? existing.status
        : "succeeded";

  client.sqlite
    .prepare(
      `INSERT INTO task_intelligence_status (task_id, project_id, status, pending_jobs_count, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(task_id) DO UPDATE SET
         status = CASE WHEN ? > 0 THEN CASE WHEN task_intelligence_status.status = 'running' THEN 'running' ELSE 'pending' END ELSE task_intelligence_status.status END,
         pending_jobs_count = excluded.pending_jobs_count,
         updated_at = excluded.updated_at`
    )
    .run(taskId, projectId, nextStatus, cnt, ts, cnt);
}

export function enqueueIntelligenceJob(
  client: SqliteDb,
  args: {
    projectId: string;
    taskId: string;
    jobType: IntelligenceJobType;
    eventsHash: string;
    debounceMs?: number;
    maxAttempts?: number;
    force?: boolean;
  }
): string {
  const now = nowMs();
  const debounceUntil = now + (args.debounceMs ?? 0);
  const dedupeKey = `${args.taskId}:${args.jobType}:${args.eventsHash}`;

  const pendingOlder = client.sqlite
    .prepare(
      `SELECT id, events_hash FROM intelligence_jobs
       WHERE task_id = ? AND job_type = ? AND status = 'pending'
       ORDER BY created_at DESC LIMIT 1`
    )
    .get(args.taskId, args.jobType) as { id: string; events_hash: string } | undefined;

  if (pendingOlder && !args.force) {
    if (pendingOlder.events_hash === args.eventsHash) {
      client.sqlite
        .prepare(`UPDATE intelligence_jobs SET debounce_until = ?, next_run_at = ?, updated_at = ? WHERE id = ?`)
        .run(debounceUntil, debounceUntil, now, pendingOlder.id);
      refreshTaskIntelligencePendingCount(client, args.projectId, args.taskId);
      return pendingOlder.id;
    }
    client.sqlite
      .prepare(`UPDATE intelligence_jobs SET status = 'skipped', last_error = 'superseded_by_newer_events', updated_at = ? WHERE id = ?`)
      .run(now, pendingOlder.id);
  }

  const existingExact = client.sqlite
    .prepare(`SELECT id, status FROM intelligence_jobs WHERE task_id = ? AND job_type = ? AND events_hash = ?`)
    .get(args.taskId, args.jobType, args.eventsHash) as { id: string; status: string } | undefined;

  if (existingExact) {
    if (args.force || existingExact.status === "failed") {
      client.sqlite
        .prepare(
          `UPDATE intelligence_jobs
           SET status = 'pending', attempts = 0, debounce_until = ?, next_run_at = ?, last_error = NULL, updated_at = ?
           WHERE id = ?`
        )
        .run(debounceUntil, debounceUntil, now, existingExact.id);
      refreshTaskIntelligencePendingCount(client, args.projectId, args.taskId);
    }
    return existingExact.id;
  }

  const id = newId();
  client.sqlite
    .prepare(
      `INSERT INTO intelligence_jobs
       (id, project_id, task_id, job_type, events_hash, dedupe_key, status, attempts, max_attempts, debounce_until, next_run_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      args.projectId,
      args.taskId,
      args.jobType,
      args.eventsHash,
      dedupeKey,
      args.maxAttempts ?? 4,
      debounceUntil,
      debounceUntil,
      now,
      now
    );
  refreshTaskIntelligencePendingCount(client, args.projectId, args.taskId);
  return id;
}

export function recoverStaleIntelligenceJobs(
  client: SqliteDb,
  staleMs = 5 * 60 * 1000,
  now = nowMs()
): number {
  const cutoff = now - staleMs;
  const res = client.sqlite
    .prepare(
      `UPDATE intelligence_jobs
       SET status = CASE WHEN attempts < max_attempts THEN 'pending' ELSE 'failed' END,
           last_error = COALESCE(last_error, 'recovered_from_interrupted_worker'),
           lease_owner = NULL,
           lease_expires_at = NULL,
           next_run_at = ?,
           updated_at = ?
       WHERE status = 'running'
         AND ((lease_expires_at IS NOT NULL AND lease_expires_at <= ?)
              OR (lease_expires_at IS NULL AND updated_at <= ?))`
    )
    .run(now, now, now, cutoff);
  return res.changes;
}

export function renewIntelligenceJobLease(
  client: SqliteDb,
  jobId: string,
  leaseOwner: string,
  leaseMs = 60_000,
  now = nowMs()
): boolean {
  const res = client.sqlite
    .prepare(
      `UPDATE intelligence_jobs
       SET lease_expires_at = ?, updated_at = ?
       WHERE id = ? AND status = 'running' AND lease_owner = ?`
    )
    .run(now + leaseMs, now, jobId, leaseOwner);
  return res.changes === 1;
}

export function claimNextDueIntelligenceJob(
  client: SqliteDb,
  now = nowMs(),
  opts: { leaseOwner?: string; leaseMs?: number } = {}
): IntelligenceJobRow | null {
  const leaseOwner = opts.leaseOwner ?? `pid-${process.pid}`;
  const leaseExpiresAt = now + (opts.leaseMs ?? 60_000);
  const tx = client.sqlite.transaction(() => {
    const row = client.sqlite
      .prepare(
        `SELECT id, project_id AS projectId, task_id AS taskId, job_type AS jobType,
                events_hash AS eventsHash, dedupe_key AS dedupeKey, status, attempts,
                max_attempts AS maxAttempts, debounce_until AS debounceUntil, next_run_at AS nextRunAt,
                model, provider, prompt_version AS promptVersion, tokens_used AS tokensUsed,
                last_error AS lastError, lease_owner AS leaseOwner, lease_expires_at AS leaseExpiresAt,
                created_at AS createdAt, updated_at AS updatedAt, completed_at AS completedAt
         FROM intelligence_jobs
         WHERE status = 'pending' AND debounce_until <= ? AND next_run_at <= ?
         ORDER BY CASE job_type WHEN 'outcome_update' THEN 0 WHEN 'summary_generate' THEN 1 WHEN 'decision_reverify' THEN 2 ELSE 3 END,
                  created_at ASC
         LIMIT 1`
      )
      .get(now, now) as IntelligenceJobRow | undefined;
    if (!row) return null;

    const upd = client.sqlite
      .prepare(
        `UPDATE intelligence_jobs
         SET status = 'running', attempts = attempts + 1, lease_owner = ?, lease_expires_at = ?, updated_at = ?
         WHERE id = ? AND status = 'pending'`
      )
      .run(leaseOwner, leaseExpiresAt, now, row.id);
    if (upd.changes !== 1) return null;

    client.sqlite
      .prepare(
        `INSERT INTO task_intelligence_status (task_id, project_id, status, updated_at)
         VALUES (?, ?, 'running', ?)
         ON CONFLICT(task_id) DO UPDATE SET status = 'running', updated_at = excluded.updated_at`
      )
      .run(row.taskId, row.projectId, now);

    return {
      ...row,
      status: "running" as const,
      attempts: row.attempts + 1,
      leaseOwner,
      leaseExpiresAt,
    };
  });
  return tx.immediate();
}

export function listEventsAfterCursorForTask(
  client: SqliteDb,
  taskId: string,
  cursorTs: number | null,
  cursorId: string | null,
  limit = 500
) {
  if (cursorTs == null || !cursorId) {
    return client.sqlite
      .prepare(
        `SELECT id, type, ts, agent, summary, payload_json AS payloadJson, agent_run_id AS agentRunId
         FROM events
         WHERE task_id = ?
         ORDER BY ts ASC, id ASC
         LIMIT ?`
      )
      .all(taskId, limit) as Array<{
      id: string;
      type: string;
      ts: number;
      agent: string;
      summary: string | null;
      payloadJson: string;
      agentRunId: string;
    }>;
  }
  return client.sqlite
    .prepare(
      `SELECT id, type, ts, agent, summary, payload_json AS payloadJson, agent_run_id AS agentRunId
       FROM events
       WHERE task_id = ? AND (ts > ? OR (ts = ? AND id > ?))
       ORDER BY ts ASC, id ASC
       LIMIT ?`
    )
    .all(taskId, cursorTs, cursorTs, cursorId, limit) as Array<{
    id: string;
    type: string;
    ts: number;
    agent: string;
    summary: string | null;
    payloadJson: string;
    agentRunId: string;
  }>;
}

export function reconcileUnprocessedTasks(
  client: SqliteDb,
  projectId: string,
  opts: { idleFallbackMs?: number; now?: number } = {}
): number {
  const now = opts.now ?? nowMs();
  const idleCutoff = now - (opts.idleFallbackMs ?? 5 * 60 * 1000);
  const rows = client.sqlite
    .prepare(
      `SELECT t.id, t.status, t.updated_at, tis.last_events_hash
       FROM tasks t
       LEFT JOIN task_intelligence_status tis ON tis.task_id = t.id
       WHERE t.project_id = ? AND t.is_remote = 0`
    )
    .all(projectId) as Array<{
    id: string;
    status: string;
    updated_at: number;
    last_events_hash: string | null;
  }>;

  let enqueued = 0;
  for (const r of rows) {
    const hash = computeTaskEventsHashFromDb(client, r.id);
    if (!hash || hash === r.last_events_hash) continue;
    const active = client.sqlite
      .prepare(
        `SELECT 1 FROM intelligence_jobs
         WHERE task_id = ? AND events_hash = ? AND status IN ('pending', 'running') LIMIT 1`
      )
      .get(r.id, hash);
    if (active) continue;

    enqueueIntelligenceJob(client, {
      projectId,
      taskId: r.id,
      jobType: "outcome_update",
      eventsHash: hash,
      debounceMs: 0,
    });
    enqueued++;

    if (r.status === "done" || r.updated_at <= idleCutoff) {
      enqueueIntelligenceJob(client, {
        projectId,
        taskId: r.id,
        jobType: "summary_generate",
        eventsHash: hash,
        debounceMs: 0,
      });
      enqueueIntelligenceJob(client, {
        projectId,
        taskId: r.id,
        jobType: "decision_extract",
        eventsHash: hash,
        debounceMs: 0,
      });
      enqueued += 2;
    }
  }
  return enqueued;
}
