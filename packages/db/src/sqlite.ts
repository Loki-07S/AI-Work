import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import * as schema from "./schema.js";

export type SqliteClient = {
  db: ReturnType<typeof drizzle<typeof schema>>;
  sqlite: Database.Database;
  dbFile: string;
};

export type SqliteDb = SqliteClient;

export function ensureAiworkDir(projectRoot: string): string {
  const dir = path.join(projectRoot, ".aiwork");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function dbPathForProject(projectRoot: string): string {
  return path.join(ensureAiworkDir(projectRoot), "aiwork.db");
}

export function openSqlite(projectRoot: string): SqliteClient {
  const dbFile = dbPathForProject(projectRoot);
  const sqlite = new Database(dbFile);
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("busy_timeout = 5000");
  sqlite.pragma("foreign_keys = ON");
  try {
    migrate(sqlite);
  } catch (err) {
    sqlite.close();
    throw err;
  }
  const db = drizzle(sqlite, { schema });
  return { db, sqlite, dbFile };
}

export function migrate(sqlite: Database.Database): void {
  sqlite.exec(`
CREATE TABLE IF NOT EXISTS organizations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  stripe_customer_id TEXT,
  plan TEXT NOT NULL DEFAULT 'free',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  org_id TEXT,
  name TEXT NOT NULL,
  root_path TEXT NOT NULL,
  git_remote TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  title TEXT NOT NULL,
  title_source TEXT NOT NULL DEFAULT 'prompt',
  status TEXT NOT NULL DEFAULT 'open',
  source TEXT NOT NULL DEFAULT 'auto',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS tasks_project_idx ON tasks(project_id);

CREATE TABLE IF NOT EXISTS agent_runs (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  agent TEXT NOT NULL,
  external_session_id TEXT NOT NULL,
  model TEXT,
  status TEXT NOT NULL DEFAULT 'running',
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS agent_runs_session_uniq
  ON agent_runs(project_id, agent, external_session_id);

CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  agent_run_id TEXT NOT NULL,
  type TEXT NOT NULL,
  ts INTEGER NOT NULL,
  agent TEXT NOT NULL,
  generation_id TEXT,
  parent_event_id TEXT,
  dedupe_key TEXT,
  summary TEXT,
  payload_json TEXT NOT NULL,
  raw_payload TEXT,
  is_derived INTEGER NOT NULL DEFAULT 0,
  redactions INTEGER NOT NULL DEFAULT 0,
  redaction_version INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS events_project_ts_idx ON events(project_id, ts);
CREATE INDEX IF NOT EXISTS events_task_ts_idx ON events(task_id, ts);
CREATE UNIQUE INDEX IF NOT EXISTS events_dedupe_uniq ON events(project_id, dedupe_key)
  WHERE dedupe_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS checkpoints (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  agent_run_id TEXT,
  git_commit TEXT NOT NULL,
  git_branch TEXT,
  dirty INTEGER NOT NULL DEFAULT 0,
  label TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS checkpoints_task_idx ON checkpoints(task_id);

CREATE TABLE IF NOT EXISTS project_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sync_state (
  project_id TEXT PRIMARY KEY,
  remote_project_id TEXT,
  last_push_at INTEGER,
  last_pull_at INTEGER,
  cursor TEXT,
  paused INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
);

CREATE TABLE IF NOT EXISTS continue_requests (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  target_task_id TEXT NOT NULL,
  server_name TEXT NOT NULL DEFAULT 'aiwork',
  conversation_id TEXT,
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  matched_run_id TEXT,
  from_task_id TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS continue_requests_proj_idx ON continue_requests(project_id, status, created_at);

CREATE TABLE IF NOT EXISTS mcp_tool_dedup (
  tool_use_id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS task_summaries (
  task_id TEXT PRIMARY KEY,
  events_hash TEXT NOT NULL,
  summary_text TEXT NOT NULL,
  cited_event_ids_json TEXT NOT NULL,
  model TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS decisions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'decision',
  text TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'proposed',
  confidence REAL NOT NULL DEFAULT 0.5,
  verified INTEGER NOT NULL DEFAULT 0,
  verdict TEXT NOT NULL DEFAULT 'pending',
  source_event_ids_json TEXT NOT NULL DEFAULT '[]',
  evidence_json TEXT,
  author_user_id TEXT,
  is_remote INTEGER NOT NULL DEFAULT 0,
  task_events_hash TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS decisions_task_idx ON decisions(task_id);
`);

  // FTS tables — create if missing
  const ftsExists = sqlite
    .prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='events_fts'`
    )
    .get();
  if (!ftsExists) {
    sqlite.exec(`
CREATE VIRTUAL TABLE events_fts USING fts5(
  event_id UNINDEXED,
  task_id UNINDEXED,
  type UNINDEXED,
  summary,
  payload_text,
  file_paths,
  tokenize = 'porter'
);
CREATE VIRTUAL TABLE tasks_fts USING fts5(
  task_id UNINDEXED,
  title,
  tokenize = 'porter'
);
`);
  }

  // Idempotent column migrations for existing DBs
  const ensureCols = (table: string, defs: Array<[string, string]>) => {
    const existing = new Set(
      (sqlite.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
        (c) => c.name
      )
    );
    for (const [col, ddl] of defs) {
      if (!existing.has(col)) {
        sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl};`);
      }
    }
  };

  ensureCols("projects", [
    ["sync_level", "TEXT NOT NULL DEFAULT 'metadata_only'"],
    ["remote_project_id", "TEXT"],
  ]);
  ensureCols("tasks", [
    ["title_source", "TEXT NOT NULL DEFAULT 'prompt'"],
    ["is_remote", "INTEGER NOT NULL DEFAULT 0"],
    ["is_private", "INTEGER NOT NULL DEFAULT 0"],
    ["author_user_id", "TEXT"],
    ["author_name", "TEXT"],
  ]);
  ensureCols("agent_runs", [
    ["user_id", "TEXT"],
    ["device_id", "TEXT"],
    ["git_branch", "TEXT"],
    ["start_head_sha", "TEXT"],
    ["is_remote", "INTEGER NOT NULL DEFAULT 0"],
  ]);
  ensureCols("events", [
    ["redactions", "INTEGER NOT NULL DEFAULT 0"],
    ["redaction_version", "INTEGER NOT NULL DEFAULT 1"],
    ["user_id", "TEXT"],
    ["is_remote", "INTEGER NOT NULL DEFAULT 0"],
  ]);
  ensureCols("checkpoints", [
    ["user_id", "TEXT"],
    ["is_remote", "INTEGER NOT NULL DEFAULT 0"],
    ["kind", "TEXT NOT NULL DEFAULT 'commit'"],
    ["snapshot_ref", "TEXT"],
    ["tree_hash", "TEXT"],
    ["run_id", "TEXT"],
    ["event_seq", "INTEGER"],
    ["trigger", "TEXT"],
    ["stats_json", "TEXT"],
    ["skipped_json", "TEXT"],
  ]);
  ensureCols("sync_state", [
    ["paused", "INTEGER NOT NULL DEFAULT 0"],
    ["last_error", "TEXT"],
  ]);

  ensureCols("decisions", [
    ["verdict", "TEXT NOT NULL DEFAULT 'pending'"],
    ["category", "TEXT"],
    ["rationale", "TEXT"],
    ["rationale_type", "TEXT"],
    ["review_status", "TEXT NOT NULL DEFAULT 'unreviewed'"],
    ["prompt_version", "TEXT"],
    ["superseded_by", "TEXT"],
    ["superseded_at", "INTEGER"],
  ]);
  ensureCols("task_summaries", [
    ["prompt_version", "TEXT"],
    ["next_steps_json", "TEXT"],
    ["outcome_status", "TEXT"],
  ]);

  sqlite.exec(`
CREATE TABLE IF NOT EXISTS attribution_cache (
  cache_key TEXT PRIMARY KEY,
  result_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS staging_sessions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'prepared',
  files_json TEXT NOT NULL,
  hunk_count INTEGER NOT NULL,
  backup_path TEXT NOT NULL,
  original_index_sha256 TEXT NOT NULL,
  resulting_index_sha256 TEXT NOT NULL,
  index_tree_hash TEXT NOT NULL,
  committed_sha TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS intelligence_jobs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  job_type TEXT NOT NULL,
  events_hash TEXT NOT NULL,
  dedupe_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 4,
  debounce_until INTEGER NOT NULL,
  next_run_at INTEGER NOT NULL,
  model TEXT,
  provider TEXT,
  prompt_version TEXT,
  tokens_used INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  lease_owner TEXT,
  lease_expires_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS intelligence_jobs_dedupe_uniq
  ON intelligence_jobs(task_id, job_type, events_hash);
CREATE INDEX IF NOT EXISTS intelligence_jobs_next_idx
  ON intelligence_jobs(status, next_run_at, debounce_until);

CREATE TABLE IF NOT EXISTS task_intelligence_status (
  task_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'idle',
  last_events_hash TEXT,
  last_processed_event_ts INTEGER,
  last_processed_event_id TEXT,
  last_model TEXT,
  last_prompt_version TEXT,
  last_updated_at INTEGER,
  last_error TEXT,
  pending_jobs_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
  `);
  ensureCols("intelligence_jobs", [
    ["lease_owner", "TEXT"],
    ["lease_expires_at", "INTEGER"],
  ]);
}
