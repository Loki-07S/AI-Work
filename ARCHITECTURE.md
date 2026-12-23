# AIWork Architecture

AIWork is a local-first, privacy-enforced engineering memory system for AI coding agents (**Cursor** and **Claude Code**). It separates fast, non-blocking event capture from asynchronous intelligence extraction, Git working-tree attribution, MCP handoff, and multi-tenant cloud synchronization.

---

## 1. End-to-End Data Flow

```text
Cursor / Claude Hook
  │  (light redaction, ~190ms p50)
  ▼
Atomic Spool (~/.aiwork/spool/*.json)
  │
  ▼  (150ms poll, non-blocking)
Ingestor Daemon (`ingest-spool --daemon`)
  ├──► Authoritative Redaction (`@aiwork/redact`)
  ├──► SQLite Transaction (`insertNormalizedEvents`)
  │      ├── events / tasks / agent_runs (FTS5 indexed)
  │      └── intelligence_jobs (debounced, deduplicated)
  │
  └──► Async Intelligence Worker (`processNextIntelligenceJob`)
         ├── outcome_update       (deterministic, no LLM)
         ├── summary_generate     (cited task summary)
         ├── decision_extract     (turn-grouped extract + verify + contradiction)
         └── decision_reverify    (re-check active decisions on conflicting events)
               │
               ├──► MCP Server (`apps/mcp`) -> `get_task_memory`, `get_decision`, `continue_task`
               └──► Delta Sync (`@aiwork/sync`) -> Postgres (`FORCE ROW LEVEL SECURITY`) -> Web Dashboard
```

---

## 2. Capture & Background Intelligence Queue

### Hook & Spool Pipeline (`apps/cli`)
- **Fast hook (`hook-fast.ts`):** Bundled single-file Node entrypoint using `module.enableCompileCache` (on Node `>= 22.8`). Performs high-confidence secret redaction, writes `<ts>-<seq>-<pid>-<id>.tmp` then renames to `.json` in `~/.aiwork/spool`, checks the ingestor lock file, spawns the detached ingestor if not running, and exits `0`.
- **Ingestor daemon (`ingestor.ts`):** Drains the spool in timestamp/sequence order with event-ID deduplication, runs authoritative redaction, and inserts events into `.aiwork/aiwork.db` (WAL mode, `busy_timeout = 5000`).

### Durable Intelligence Queue (`packages/db`, `packages/collector`)
- **Atomic enqueue:** `insertNormalizedEvents` inserts events and enqueues/coalesces `intelligence_jobs` (`outcome_update`, `summary_generate`, `decision_extract`, `decision_reverify`) inside the **same SQLite transaction**, keyed by `(task_id, job_type, events_hash)`.
- **Non-blocking worker:** `runIngestorCmd` runs one async `workerInFlight` loop alongside spool draining so slow or unavailable LLM APIs never delay event capture.
- **Multi-daemon lease & crash recovery:**
  - `claimNextDueIntelligenceJob` uses `BEGIN IMMEDIATE` (`tx.immediate()`) and sets `lease_owner` + `lease_expires_at`.
  - A background heartbeat (`renewIntelligenceJobLease`) keeps slow-but-healthy LLM requests from being reclaimed by another daemon.
  - `recoverStaleIntelligenceJobs` re-queues expired `running` jobs (or marks `failed` once `attempts >= max_attempts`), and `reconcileUnprocessedTasks` schedules missed tasks whose `computeTaskEventsHashFromDb` differs from `task_intelligence_status.last_events_hash`.
- **Incremental cursor:** Uses a composite `(ts, id)` cursor (`listEventsAfterCursorForTask`) plus task event hashing so same-timestamp or late-arriving events are never skipped.

---

## 3. Enhanced At a Glance & Evidence-Backed Decisions

### Enhanced At a Glance (`packages/core/src/timeline.ts`)
- Deterministically classifies events (`eventSignal`) and separates **Recorded Facts** from **AI-Generated Interpretations**:
  - `outcomeStatus`: `completed | partially_completed | blocked | unknown` (never infers `completed` from a passing build alone; clears resolved blockers when later test/command runs pass).
  - Separates test runs, test cases, shell commands, and errors (never displays misleading `"0 tests (5 failed)"`).
  - Normalizes paths to repository-relative paths.

### Decision Extraction, Verification & Supersession (`packages/collector/src/decisions.ts`)
- **Turn-grouped extraction (`decisions-v3`):** Extracts `title`, `category` (`architecture | implementation | debugging | trade_off | rejected_approach`), `rationale`, `rationale_type` (`explicit | inferred`), `alternatives`, `origin` (`user_explicit | agent_suggested | inferred`), and exact `source_event_ids`.
- **Two-pass verification:**
  - Deterministically rejects missing, fabricated, or cross-task citations (only event IDs from the same `task_id` are valid).
  - Verifies cited events into independent `verdict` states: `supported | partial | unsupported | pending`.
  - Unapproved `agent_suggested` claims without execution/user-approval events are capped at `partial`.
  - AI extraction **never** sets `status = 'confirmed'` or `review_status = 'accepted'`; human review (`unreviewed | accepted | rejected`) remains strictly independent of `verdict`.
- **Contradiction & supersession:** `detectAndHandleContradictions` links contradicted historical decisions via `superseded_by` and `superseded_at` without overwriting historical text or citations.
- **Evaluation (`eval/decisions/`):** 8-scenario benchmark measuring `precision`, `recall`, `citationValidity`, `falsePositiveRate`, `verificationAccuracy`, and `faithfulness`.

---

## 4. Privacy, Sync Levels & Multi-Tenant Security

### Local Storage vs. Cloud Sync vs. External LLM Processing
1. **Local storage:** Events, turns, and SQLite state are always stored locally in `.aiwork/aiwork.db`.
2. **Cloud sync (`projects.sync_level`):**
   - `local_only`: Never pushes or pulls to the cloud (`403` on `/api/sync/push`).
   - `metadata_only`: Syncs task titles, file paths/counts, outcomes, checkpoints, and `intelligenceStatus`, while stripping prompts, responses, diffs, `summary_text`, `cited_event_ids_json`, and `next_steps_json`.
   - `full`: Syncs redacted prompts, responses, commands, diffs, and summaries.
   - `is_private = 1` tasks (and their decisions, summaries, and intelligence status) are always excluded from cloud sync.
3. **External LLM consent (`checkExternalLlmPrivacy`):**
   - Strictly monotonic: the most restrictive setting across `AIWORK_LLM_ENABLED`, `AIWORK_ALLOW_LOCAL_LLM`, and `meta.allow_external_llm` wins.
   - `is_private = 1` tasks remain blocked from external LLMs unless both `allow_private_external_llm = '1'` and an audit record (`private_external_llm_audit`) exist.

### PostgreSQL RLS & RBAC (`apps/web`, `packages/authz`)
- **Row-Level Security:** `projects`, `project_remotes`, `tasks`, `agent_runs`, `events`, `checkpoints`, `devices`, `decisions`, `task_summaries`, `intelligence_jobs`, and `task_intelligence_status` enforce `ENABLE` + `FORCE ROW LEVEL SECURITY` scoped to `current_setting('app.org_id', true)` via `withTenantTx`.
- **Runtime role:** `aiwork_app` is configured with `NOBYPASSRLS` (`apps/web/scripts/create-app-role.sql`).
- **Dedicated RBAC permissions:**
  - `intelligence:retry_own` / `intelligence:retry_any` (`POST /api/tasks/[id]/intelligence`)
  - `decision:review_own` / `decision:review_any` & `decision:edit_own` / `decision:edit_any` (`PATCH /api/decisions/[id]`)

---

## 5. Git Snapshots, Line-Level Attribution & MCP

- **Private-index snapshots (`packages/git`):** Uses `<gitdir>/aiwork/index` and `refs/aiwork/snapshots/<projectId>/<taskId>/<seq>` to capture tracked, modified, and untracked files (excluding `.aiwork/`, `.gitignore`d files, `@aiwork/redact` sensitive paths, and `> 5 MB` files) without touching the user's index, `HEAD`, branch, or stash.
- **Line-level attribution & staging (`aiwork changes`, `aiwork stage`):** Computes per-line ownership across turns (`taskId | outside_agent | ambiguous | baseline`) and atomically replaces the Git index (`index.lock` + `prepared`/`committed` session recovery + idempotent `--undo`).
- **MCP task memory (`apps/mcp`):** Exposes `get_task_memory` (objective, `outcomeStatus`, separated `verifiedDecisions` vs `unverifiedOrPendingDecisions`, `rejectedApproaches`, `supersededDecisions`, `unresolvedBlockers`, task-scoped `sourceEventRefs`, and `handoffContext`) alongside `get_decision`, `get_task`, `search_tasks`, `continue_task`, and `release_task`, blocking `is_private` tasks unless `allow_private_mcp = '1'`.
