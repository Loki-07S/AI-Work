import { sql } from "drizzle-orm";
import { integer, sqliteTable, text, uniqueIndex, index } from "drizzle-orm/sqlite-core";

export const organizations = sqliteTable("organizations", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  stripeCustomerId: text("stripe_customer_id"),
  plan: text("plan").notNull().default("free"),
  createdAt: integer("created_at").notNull(),
});

export const projects = sqliteTable("projects", {
  id: text("id").primaryKey(),
  orgId: text("org_id"),
  name: text("name").notNull(),
  rootPath: text("root_path").notNull(),
  gitRemote: text("git_remote"),
  syncLevel: text("sync_level").notNull().default("metadata_only"),
  remoteProjectId: text("remote_project_id"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const tasks = sqliteTable(
  "tasks",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    title: text("title").notNull(),
    titleSource: text("title_source").notNull().default("prompt"),
    status: text("status").notNull().default("open"),
    source: text("source").notNull().default("auto"),
    isRemote: integer("is_remote").notNull().default(0),
    isPrivate: integer("is_private").notNull().default(0),
    authorUserId: text("author_user_id"),
    authorName: text("author_name"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => ({
    projectIdx: index("tasks_project_idx").on(t.projectId),
  })
);

export const agentRuns = sqliteTable(
  "agent_runs",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id").notNull(),
    projectId: text("project_id").notNull(),
    agent: text("agent").notNull(),
    externalSessionId: text("external_session_id").notNull(),
    model: text("model"),
    status: text("status").notNull().default("running"),
    userId: text("user_id"),
    deviceId: text("device_id"),
    gitBranch: text("git_branch"),
    startHeadSha: text("start_head_sha"),
    isRemote: integer("is_remote").notNull().default(0),
    startedAt: integer("started_at").notNull(),
    endedAt: integer("ended_at"),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => ({
    uniqSession: uniqueIndex("agent_runs_session_uniq").on(
      t.projectId,
      t.agent,
      t.externalSessionId
    ),
  })
);

export const events = sqliteTable(
  "events",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    taskId: text("task_id").notNull(),
    agentRunId: text("agent_run_id").notNull(),
    type: text("type").notNull(),
    ts: integer("ts").notNull(),
    agent: text("agent").notNull(),
    generationId: text("generation_id"),
    parentEventId: text("parent_event_id"),
    dedupeKey: text("dedupe_key"),
    summary: text("summary"),
    payloadJson: text("payload_json").notNull(),
    rawPayload: text("raw_payload"),
    isDerived: integer("is_derived").notNull().default(0),
    redactions: integer("redactions").notNull().default(0),
    redactionVersion: integer("redaction_version").notNull().default(1),
    userId: text("user_id"),
    isRemote: integer("is_remote").notNull().default(0),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => ({
    projectTsIdx: index("events_project_ts_idx").on(t.projectId, t.ts),
    taskTsIdx: index("events_task_ts_idx").on(t.taskId, t.ts),
    dedupeUniq: uniqueIndex("events_dedupe_uniq").on(t.projectId, t.dedupeKey),
  })
);

export const checkpoints = sqliteTable(
  "checkpoints",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    taskId: text("task_id").notNull(),
    agentRunId: text("agent_run_id"),
    gitCommit: text("git_commit").notNull(),
    gitBranch: text("git_branch"),
    dirty: integer("dirty").notNull().default(0),
    label: text("label"),
    kind: text("kind").notNull().default("commit"),
    snapshotRef: text("snapshot_ref"),
    treeHash: text("tree_hash"),
    runId: text("run_id"),
    eventSeq: integer("event_seq"),
    trigger: text("trigger"),
    statsJson: text("stats_json"),
    skippedJson: text("skipped_json"),
    userId: text("user_id"),
    isRemote: integer("is_remote").notNull().default(0),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => ({
    taskIdx: index("checkpoints_task_idx").on(t.taskId),
  })
);

export const projectMeta = sqliteTable("project_meta", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

export const attributionCache = sqliteTable("attribution_cache", {
  cacheKey: text("cache_key").primaryKey(),
  resultJson: text("result_json").notNull(),
  createdAt: integer("created_at").notNull(),
});

export const stagingSessions = sqliteTable("staging_sessions", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull(),
  taskId: text("task_id").notNull(),
  state: text("state").notNull().default("prepared"),
  filesJson: text("files_json").notNull(),
  hunkCount: integer("hunk_count").notNull(),
  backupPath: text("backup_path").notNull(),
  originalIndexSha256: text("original_index_sha256").notNull(),
  resultingIndexSha256: text("resulting_index_sha256").notNull(),
  indexTreeHash: text("index_tree_hash").notNull(),
  committedSha: text("committed_sha"),
  createdAt: integer("created_at").notNull(),
});

export const syncState = sqliteTable("sync_state", {
  projectId: text("project_id").primaryKey(),
  remoteProjectId: text("remote_project_id"),
  lastPushAt: integer("last_push_at"),
  lastPullAt: integer("last_pull_at"),
  cursor: text("cursor"),
  paused: integer("paused").notNull().default(0),
});

export const decisions = sqliteTable(
  "decisions",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    taskId: text("task_id").notNull(),
    kind: text("kind").notNull().default("decision"),
    text: text("text").notNull(),
    status: text("status").notNull().default("proposed"),
    confidence: integer("confidence").notNull().default(50),
    verified: integer("verified").notNull().default(0),
    verdict: text("verdict").notNull().default("pending"),
    sourceEventIdsJson: text("source_event_ids_json").notNull().default("[]"),
    evidenceJson: text("evidence_json"),
    authorUserId: text("author_user_id"),
    isRemote: integer("is_remote").notNull().default(0),
    taskEventsHash: text("task_events_hash"),
    category: text("category"),
    rationale: text("rationale"),
    rationaleType: text("rationale_type"),
    reviewStatus: text("review_status").notNull().default("unreviewed"),
    promptVersion: text("prompt_version"),
    supersededBy: text("superseded_by"),
    supersededAt: integer("superseded_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => ({
    taskIdx: index("decisions_task_idx").on(t.taskId),
  })
);

export const intelligenceJobs = sqliteTable(
  "intelligence_jobs",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    taskId: text("task_id").notNull(),
    jobType: text("job_type").notNull(),
    eventsHash: text("events_hash").notNull(),
    dedupeKey: text("dedupe_key").notNull(),
    status: text("status").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(4),
    debounceUntil: integer("debounce_until").notNull(),
    nextRunAt: integer("next_run_at").notNull(),
    model: text("model"),
    provider: text("provider"),
    promptVersion: text("prompt_version"),
    tokensUsed: integer("tokens_used").notNull().default(0),
    lastError: text("last_error"),
    leaseOwner: text("lease_owner"),
    leaseExpiresAt: integer("lease_expires_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    completedAt: integer("completed_at"),
  },
  (t) => ({
    dedupeUniq: uniqueIndex("intelligence_jobs_dedupe_uniq").on(t.taskId, t.jobType, t.eventsHash),
    nextRunIdx: index("intelligence_jobs_next_idx").on(t.status, t.nextRunAt, t.debounceUntil),
  })
);

export const taskIntelligenceStatus = sqliteTable("task_intelligence_status", {
  taskId: text("task_id").primaryKey(),
  projectId: text("project_id").notNull(),
  status: text("status").notNull().default("idle"),
  lastEventsHash: text("last_events_hash"),
  lastProcessedEventTs: integer("last_processed_event_ts"),
  lastProcessedEventId: text("last_processed_event_id"),
  lastModel: text("last_model"),
  lastPromptVersion: text("last_prompt_version"),
  lastUpdatedAt: integer("last_updated_at"),
  lastError: text("last_error"),
  pendingJobsCount: integer("pending_jobs_count").notNull().default(0),
  updatedAt: integer("updated_at").notNull(),
});

export const SCHEMA_SQL = sql`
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
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS events_project_ts_idx ON events(project_id, ts);
CREATE INDEX IF NOT EXISTS events_task_ts_idx ON events(task_id, ts);
CREATE UNIQUE INDEX IF NOT EXISTS events_dedupe_uniq ON events(project_id, dedupe_key);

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

CREATE TABLE IF NOT EXISTS sync_state (
  project_id TEXT PRIMARY KEY,
  remote_project_id TEXT,
  last_push_at INTEGER,
  last_pull_at INTEGER,
  cursor TEXT
);

CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
  event_id UNINDEXED,
  task_id UNINDEXED,
  type UNINDEXED,
  summary,
  payload_text,
  file_paths,
  tokenize = 'porter'
);

CREATE VIRTUAL TABLE IF NOT EXISTS tasks_fts USING fts5(
  task_id UNINDEXED,
  title,
  tokenize = 'porter'
);
`;
