import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDecisionsVisibleToTeam, type SqliteDb } from "@aiwork/db";
import { redactDeep } from "@aiwork/redact";
import {
  sanitizeEventForSyncLevel,
  SYNC_LEVELS,
  SYNC_LEVEL_RULES,
  type SyncLevel,
} from "./sync-levels.js";

export {
  buildContentFreeEventSummary,
  sanitizeEventForSyncLevel,
  SYNC_LEVELS,
  SYNC_LEVEL_RULES,
  type SyncLevel,
} from "./sync-levels.js";

export type GlobalConfig = {
  apiBaseUrl?: string;
  userId?: string;
  email?: string;
  orgId?: string;
  orgName?: string;
};

export type StoredCredentials = {
  apiBaseUrl: string;
  accessToken: string;
  tokenId?: string;
  deviceName?: string;
  userId?: string;
  email?: string;
  orgId?: string;
  orgName?: string;
};

export function configPath(): string {
  if (process.env.AIWORK_CONFIG_PATH) return process.env.AIWORK_CONFIG_PATH;
  return path.join(os.homedir(), ".aiwork", "config.json");
}

export function credentialsPath(): string {
  if (process.env.AIWORK_CREDENTIALS_PATH) return process.env.AIWORK_CREDENTIALS_PATH;
  return path.join(os.homedir(), ".aiwork", "credentials.json");
}

export function loadConfig(): GlobalConfig {
  const p = configPath();
  if (!fs.existsSync(p)) return {};
  try {
    return JSON.parse(fs.readFileSync(p, "utf8")) as GlobalConfig;
  } catch {
    return {};
  }
}

export function saveConfig(cfg: GlobalConfig): void {
  const dir = path.dirname(configPath());
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const clean: GlobalConfig = {
    apiBaseUrl: cfg.apiBaseUrl,
    userId: cfg.userId,
    email: cfg.email,
    orgId: cfg.orgId,
    orgName: cfg.orgName,
  };
  fs.writeFileSync(configPath(), JSON.stringify(clean, null, 2) + "\n", { mode: 0o600 });
}

export function loadCredentials(): StoredCredentials | null {
  const p = credentialsPath();
  if (!fs.existsSync(p)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(p, "utf8")) as Partial<StoredCredentials>;
    if (!parsed.accessToken || !parsed.apiBaseUrl) return null;
    return parsed as StoredCredentials;
  } catch {
    return null;
  }
}

export function saveCredentials(creds: StoredCredentials): void {
  const p = credentialsPath();
  const dir = path.dirname(p);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(p, JSON.stringify(creds, null, 2) + "\n", { mode: 0o600 });
  try {
    fs.chmodSync(p, 0o600);
  } catch {
    // Windows does not enforce POSIX 0600 chmod
  }
}

export function clearCredentials(): void {
  const p = credentialsPath();
  if (fs.existsSync(p)) {
    fs.rmSync(p, { force: true });
  }
  const cfg = loadConfig();
  saveConfig(cfg);
}

export type SyncPushPayload = {
  project: {
    id: string;
    name: string;
    rootPath: string;
    gitRemote?: string | null;
  };
  tasks: unknown[];
  agentRuns: unknown[];
  events: unknown[];
  checkpoints: unknown[];
  decisions?: unknown[];
  taskSummaries?: unknown[];
  intelligenceStatus?: unknown[];
  since: number | null;
};

export async function pushToCloud(
  apiBaseUrl: string,
  token: string,
  payload: SyncPushPayload
): Promise<{
  ok: boolean;
  accepted: number;
  rejected?: number;
  ignoredTaskUpdates?: unknown[];
  projectId?: string;
  syncLevel?: SyncLevel;
  status?: number;
  error?: string;
}> {
  let res: any;
  try {
    res = await fetch(`${apiBaseUrl.replace(/\/$/, "")}/api/sync/push`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    return {
      ok: false,
      accepted: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  if (!res.ok) {
    return { ok: false, accepted: 0, status: res.status, error: `${res.status} ${await res.text()}` };
  }
  const body = (await res.json()) as {
    accepted: number;
    rejected?: number;
    ignoredTaskUpdates?: unknown[];
    projectId?: string;
    sync_level?: SyncLevel;
  };
  return {
    ok: true,
    accepted: body.accepted ?? 0,
    rejected: body.rejected,
    ignoredTaskUpdates: body.ignoredTaskUpdates,
    projectId: body.projectId,
    syncLevel: body.sync_level,
    status: res.status,
  };
}

export async function pullFromCloud(
  apiBaseUrl: string,
  token: string,
  remoteProjectId: string,
  since: number | null,
  cursor?: string | null
): Promise<{
  ok: boolean;
  status?: number;
  syncLevel?: SyncLevel;
  nextCursor?: string | null;
  hasMore?: boolean;
  tasks: unknown[];
  agentRuns: unknown[];
  events: unknown[];
  checkpoints: unknown[];
  decisions?: unknown[];
  error?: string;
}> {
  const url = new URL(`${apiBaseUrl.replace(/\/$/, "")}/api/sync/pull`);
  url.searchParams.set("projectId", remoteProjectId);
  if (since != null) url.searchParams.set("since", String(since));
  if (cursor) url.searchParams.set("cursor", cursor);
  const res: any = await fetch(url, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      tasks: [],
      agentRuns: [],
      events: [],
      checkpoints: [],
      error: `${res.status} ${await res.text()}`,
    };
  }
  const body = (await res.json()) as {
    project?: { id: string; sync_level?: SyncLevel };
    sync_level?: SyncLevel;
    nextCursor?: string | null;
    hasMore?: boolean;
    tasks: unknown[];
    agentRuns: unknown[];
    events: unknown[];
    checkpoints: unknown[];
    decisions?: unknown[];
  };
  return {
    ok: true,
    syncLevel: body.project?.sync_level ?? body.sync_level,
    nextCursor: body.nextCursor ?? null,
    hasMore: Boolean(body.hasMore),
    tasks: body.tasks ?? [],
    agentRuns: body.agentRuns ?? [],
    events: body.events ?? [],
    checkpoints: body.checkpoints ?? [],
    decisions: body.decisions ?? [],
  };
}

export function buildPushPayload(client: SqliteDb, projectId: string, since: number | null): SyncPushPayload {
  const project = client.sqlite
    .prepare(
      `SELECT id, name, root_path as rootPath, git_remote as gitRemote, sync_level as syncLevel
       FROM projects WHERE id = ?`
    )
    .get(projectId) as {
      id: string;
      name: string;
      rootPath: string;
      gitRemote?: string | null;
      syncLevel?: SyncLevel;
    };

  const level: SyncLevel = project?.syncLevel ?? "metadata_only";
  if (level === "local_only") {
    return {
      project: { id: project.id, name: project.name, rootPath: project.rootPath, gitRemote: project.gitRemote },
      tasks: [],
      agentRuns: [],
      events: [],
      checkpoints: [],
      since,
    };
  }

  const sinceClause = since != null ? ` AND updated_at > ?` : "";
  const params = since != null ? [projectId, since] : [projectId];

  // Exclude remote (pulled) rows and private tasks to prevent echo loops & privacy leaks
  const tasks = client.sqlite
    .prepare(`SELECT * FROM tasks WHERE project_id = ? AND is_remote = 0 AND is_private = 0${sinceClause}`)
    .all(...params);
  const agentRuns = client.sqlite
    .prepare(
      `SELECT r.* FROM agent_runs r
       JOIN tasks t ON t.id = r.task_id
       WHERE r.project_id = ? AND r.is_remote = 0 AND t.is_private = 0${
         since != null ? " AND r.updated_at > ?" : ""
       }`
    )
    .all(...params);
  const decisionsVisible = isDecisionsVisibleToTeam();
  const events = client.sqlite
    .prepare(
      `SELECT e.* FROM events e
       JOIN tasks t ON t.id = e.task_id
       WHERE e.project_id = ? AND e.is_remote = 0 AND t.is_private = 0${
         decisionsVisible ? "" : " AND e.type != 'DECISION'"
       }${
         since != null ? " AND e.updated_at > ?" : ""
       }`
    )
    .all(...params);
  const checkpoints = client.sqlite
    .prepare(
      `SELECT c.* FROM checkpoints c
       JOIN tasks t ON t.id = c.task_id
       WHERE c.project_id = ? AND c.is_remote = 0 AND t.is_private = 0${
         since != null ? " AND c.updated_at > ?" : ""
       }`
    )
    .all(...params);
  const decisions = decisionsVisible
    ? client.sqlite
        .prepare(
          `SELECT d.* FROM decisions d
           JOIN tasks t ON t.id = d.task_id
           WHERE d.project_id = ? AND d.is_remote = 0 AND t.is_private = 0${
             since != null ? " AND d.updated_at > ?" : ""
           }`
        )
        .all(...params)
    : [];

  const redactedTasks = (tasks as Array<Record<string, unknown>>).map(
    (t) => redactDeep(t).value
  );
  const redactedEvents = (events as Array<Record<string, unknown>>).map((e) =>
    sanitizeEventForSyncLevel(e, level)
  );
  const redactedCheckpoints = (checkpoints as Array<Record<string, unknown>>).map((c) => {
    const clean = redactDeep(c).value as Record<string, unknown>;
    // Never leak local snapshot ref path or file contents; metadata_only allows paths/counts
    const out: Record<string, unknown> = {
      id: clean.id,
      project_id: clean.project_id,
      task_id: clean.task_id,
      agent_run_id: clean.agent_run_id ?? clean.run_id ?? null,
      git_commit: clean.git_commit,
      git_branch: clean.git_branch ?? null,
      dirty: clean.dirty ?? 0,
      label: clean.label ?? null,
      kind: clean.kind ?? "commit",
      trigger: clean.trigger ?? clean.kind ?? "commit",
      event_seq: clean.event_seq ?? null,
      tree_hash: clean.tree_hash ?? null,
      stats_json: clean.stats_json ?? null,
      skipped_json: clean.skipped_json ?? null,
      user_id: clean.user_id ?? null,
      created_at: clean.created_at,
      updated_at: clean.updated_at,
    };
    return out;
  });
  const redactedDecisions = (decisions as Array<Record<string, unknown>>).map(
    (d) => redactDeep(d).value
  );

  const rawSummaries = client.sqlite
    .prepare(
      `SELECT ts.* FROM task_summaries ts
       JOIN tasks t ON t.id = ts.task_id
       WHERE t.project_id = ? AND t.is_private = 0${since != null ? " AND ts.created_at > ?" : ""}`
    )
    .all(...params) as Array<Record<string, unknown>>;

  const taskSummaries = rawSummaries.map((s) => {
    const clean = redactDeep(s).value as Record<string, unknown>;
    return {
      task_id: clean.task_id,
      project_id: project.id,
      events_hash: clean.events_hash,
      summary_text: level === "full" ? clean.summary_text : "",
      cited_event_ids_json: level === "full" ? clean.cited_event_ids_json : "[]",
      model: clean.model ?? null,
      prompt_version: clean.prompt_version ?? null,
      next_steps_json: level === "full" ? (clean.next_steps_json ?? null) : null,
      outcome_status: clean.outcome_status ?? null,
      created_at: clean.created_at,
      updated_at: clean.updated_at ?? clean.created_at,
    };
  });

  const rawIntelStatus = client.sqlite
    .prepare(
      `SELECT tis.* FROM task_intelligence_status tis
       JOIN tasks t ON t.id = tis.task_id
       WHERE tis.project_id = ? AND t.is_private = 0${since != null ? " AND tis.updated_at > ?" : ""}`
    )
    .all(...params) as Array<Record<string, unknown>>;

  const intelligenceStatus = rawIntelStatus.map((row) => {
    const clean = redactDeep(row).value as Record<string, unknown>;
    return {
      task_id: clean.task_id,
      project_id: clean.project_id,
      status: clean.status,
      last_events_hash: clean.last_events_hash ?? null,
      last_processed_event_ts: clean.last_processed_event_ts ?? null,
      last_processed_event_id: clean.last_processed_event_id ?? null,
      last_model: clean.last_model ?? null,
      last_prompt_version: clean.last_prompt_version ?? null,
      last_updated_at: clean.last_updated_at ?? null,
      last_error: clean.last_error ?? null,
      pending_jobs_count: clean.pending_jobs_count ?? 0,
      updated_at: clean.updated_at,
    };
  });

  return {
    project,
    tasks: redactedTasks,
    agentRuns,
    events: redactedEvents,
    checkpoints: redactedCheckpoints,
    decisions: redactedDecisions,
    taskSummaries,
    intelligenceStatus,
    since,
  };
}

export function applyPull(
  client: SqliteDb,
  data: {
    tasks: Array<Record<string, unknown>>;
    agentRuns: Array<Record<string, unknown>>;
    events: Array<Record<string, unknown>>;
    checkpoints: Array<Record<string, unknown>>;
    decisions?: Array<Record<string, unknown>>;
    taskSummaries?: Array<Record<string, unknown>>;
    intelligenceStatus?: Array<Record<string, unknown>>;
    syncLevel?: SyncLevel;
  },
  localProjectId?: string
): number {
  const decisionsVisible = isDecisionsVisibleToTeam();
  let n = 0;
  if (localProjectId && data.syncLevel) {
    client.sqlite
      .prepare(`UPDATE projects SET sync_level = ? WHERE id = ?`)
      .run(data.syncLevel, localProjectId);
  }
  const mapRow = (
    row: Record<string, unknown>,
    extra: Record<string, unknown> = {}
  ): Record<string, unknown> =>
    localProjectId
      ? { ...row, project_id: localProjectId, is_remote: 1, ...extra }
      : { ...row, is_remote: 1, ...extra };
  const toSqliteParam = (v: unknown): number | string | bigint | Buffer | null => {
    if (v === null || v === undefined) return null;
    if (typeof v === "boolean") return v ? 1 : 0;
    if (typeof v === "number" || typeof v === "string" || typeof v === "bigint" || Buffer.isBuffer(v)) {
      return v;
    }
    return JSON.stringify(v);
  };
  const upsert = (table: string, row: Record<string, unknown>, cols: string[]) => {
    const placeholders = cols.map(() => "?").join(",");
    const updates = cols
      .filter((c) => c !== "id" && c !== "is_remote")
      .map((c) => `${c}=excluded.${c}`)
      .join(",");
    client.sqlite
      .prepare(
        `INSERT INTO ${table} (${cols.join(",")}) VALUES (${placeholders})
         ON CONFLICT(id) DO UPDATE SET ${updates}`
      )
      .run(...cols.map((c) => toSqliteParam(row[c])));
    n++;
  };

  for (const t of data.tasks) {
    const row = mapRow(snakeToRow(t), {
      author_user_id: t.created_by_user_id ?? t.author_user_id ?? null,
      title_source: t.title_source ?? "prompt",
    });
    upsert("tasks", row, [
      "id",
      "project_id",
      "title",
      "title_source",
      "status",
      "source",
      "is_remote",
      "author_user_id",
      "created_at",
      "updated_at",
    ]);
  }
  for (const r of data.agentRuns) {
    upsert("agent_runs", mapRow(snakeToRow(r)), [
      "id",
      "task_id",
      "project_id",
      "agent",
      "external_session_id",
      "model",
      "status",
      "user_id",
      "device_id",
      "git_branch",
      "start_head_sha",
      "is_remote",
      "started_at",
      "ended_at",
      "updated_at",
    ]);
  }
  for (const e of data.events) {
    if (!decisionsVisible && String(e.type ?? "") === "DECISION") continue;
    const row = mapRow(snakeToRow(e));
    upsert("events", row, [
      "id",
      "project_id",
      "task_id",
      "agent_run_id",
      "type",
      "ts",
      "agent",
      "generation_id",
      "parent_event_id",
      "dedupe_key",
      "summary",
      "payload_json",
      "raw_payload",
      "is_derived",
      "user_id",
      "is_remote",
      "updated_at",
    ]);
    try {
      client.sqlite.prepare(`DELETE FROM events_fts WHERE event_id = ?`).run(row.id ?? null);
      client.sqlite
        .prepare(
          `INSERT INTO events_fts (event_id, task_id, type, summary, payload_text, file_paths) VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(
          row.id ?? null,
          row.task_id ?? null,
          String(row.type ?? ""),
          String(row.summary ?? ""),
          String(row.payload_json ?? ""),
          ""
        );
    } catch {
      // ignore FTS sync failure on pull
    }
  }
  for (const c of data.checkpoints) {
    upsert("checkpoints", mapRow(snakeToRow(c)), [
      "id",
      "project_id",
      "task_id",
      "agent_run_id",
      "git_commit",
      "git_branch",
      "dirty",
      "label",
      "kind",
      "trigger",
      "event_seq",
      "tree_hash",
      "stats_json",
      "skipped_json",
      "user_id",
      "is_remote",
      "created_at",
      "updated_at",
    ]);
  }
  if (decisionsVisible && Array.isArray(data.decisions)) {
    for (const d of data.decisions) {
      const mapped = mapRow(snakeToRow(d));
      const existing = client.sqlite
        .prepare(`SELECT updated_at, review_status, verdict FROM decisions WHERE id = ?`)
        .get(String(mapped.id ?? "")) as
        | { updated_at: number; review_status?: string; verdict?: string }
        | undefined;
      // Never overwrite newer verified/human-reviewed local knowledge with stale pulled data
      if (existing) {
        const incomingUpdated = Number(mapped.updated_at ?? 0);
        if (existing.updated_at > incomingUpdated) continue;
        if (
          (existing.review_status === "accepted" || existing.review_status === "rejected") &&
          String(mapped.review_status ?? "unreviewed") === "unreviewed"
        ) {
          continue;
        }
      }
      upsert("decisions", mapped, [
        "id",
        "project_id",
        "task_id",
        "kind",
        "text",
        "status",
        "confidence",
        "verified",
        "verdict",
        "source_event_ids_json",
        "evidence_json",
        "author_user_id",
        "is_remote",
        "task_events_hash",
        "category",
        "rationale",
        "rationale_type",
        "review_status",
        "prompt_version",
        "superseded_by",
        "superseded_at",
        "created_at",
        "updated_at",
      ]);
    }
  }
  if (Array.isArray(data.taskSummaries)) {
    for (const s of data.taskSummaries) {
      const row = snakeToRow(s);
      client.sqlite
        .prepare(
          `INSERT INTO task_summaries (task_id, events_hash, summary_text, cited_event_ids_json, model, prompt_version, next_steps_json, outcome_status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(task_id) DO UPDATE SET
             events_hash = excluded.events_hash,
             summary_text = CASE WHEN excluded.summary_text != '' THEN excluded.summary_text ELSE task_summaries.summary_text END,
             cited_event_ids_json = CASE WHEN excluded.cited_event_ids_json != '[]' THEN excluded.cited_event_ids_json ELSE task_summaries.cited_event_ids_json END,
             model = COALESCE(excluded.model, task_summaries.model),
             prompt_version = COALESCE(excluded.prompt_version, task_summaries.prompt_version),
             next_steps_json = COALESCE(excluded.next_steps_json, task_summaries.next_steps_json),
             outcome_status = COALESCE(excluded.outcome_status, task_summaries.outcome_status)`
        )
        .run(
          String(row.task_id ?? ""),
          String(row.events_hash ?? ""),
          String(row.summary_text ?? ""),
          String(row.cited_event_ids_json ?? "[]"),
          row.model ? String(row.model) : null,
          row.prompt_version ? String(row.prompt_version) : null,
          row.next_steps_json ? String(row.next_steps_json) : null,
          row.outcome_status ? String(row.outcome_status) : null,
          Number(row.created_at ?? Date.now())
        );
      n++;
    }
  }
  if (Array.isArray(data.intelligenceStatus)) {
    for (const tis of data.intelligenceStatus) {
      const row = snakeToRow(tis);
      client.sqlite
        .prepare(
          `INSERT INTO task_intelligence_status (
             task_id, project_id, status, last_events_hash, last_processed_event_ts,
             last_processed_event_id, last_model, last_prompt_version, last_updated_at,
             last_error, pending_jobs_count, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(task_id) DO UPDATE SET
             status = excluded.status,
             last_events_hash = COALESCE(excluded.last_events_hash, task_intelligence_status.last_events_hash),
             last_model = COALESCE(excluded.last_model, task_intelligence_status.last_model),
             last_prompt_version = COALESCE(excluded.last_prompt_version, task_intelligence_status.last_prompt_version),
             last_updated_at = COALESCE(excluded.last_updated_at, task_intelligence_status.last_updated_at),
             last_error = excluded.last_error,
             updated_at = excluded.updated_at
           WHERE excluded.updated_at >= task_intelligence_status.updated_at`
        )
        .run(
          String(row.task_id ?? ""),
          String(row.project_id ?? ""),
          String(row.status ?? "idle"),
          row.last_events_hash ? String(row.last_events_hash) : null,
          row.last_processed_event_ts != null ? Number(row.last_processed_event_ts) : null,
          row.last_processed_event_id ? String(row.last_processed_event_id) : null,
          row.last_model ? String(row.last_model) : null,
          row.last_prompt_version ? String(row.last_prompt_version) : null,
          row.last_updated_at != null ? Number(row.last_updated_at) : null,
          row.last_error ? String(row.last_error) : null,
          Number(row.pending_jobs_count ?? 0),
          Number(row.updated_at ?? Date.now())
        );
      n++;
    }
  }
  return n;
}

function snakeToRow(row: Record<string, unknown>): Record<string, unknown> {
  // Accept either snake_case (from sqlite) or already flat
  return row;
}
