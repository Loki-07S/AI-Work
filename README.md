# AIWork ⚡

> **Git versions *code*. AIWork versions *the work and reasoning behind the code*—turning AI coding agent sessions into 10-second task briefs, verified decisions, MCP handoffs, and safe working-tree snapshots.**

[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-blue.svg)](https://www.typescriptlang.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Architecture: Local--First](https://img.shields.io/badge/Architecture-Local--First-green.svg)](#architecture--monorepo-structure)

---

## 📌 The Problem

Developers working with AI coding agents (**Cursor** and **Claude Code**) lose critical context between chats and commits:
- **Git shows *what* changed, not *why*:** A clean commit hides the 2 approaches that failed tests, why they were abandoned, and what was decided.
- **Chat history is trapped locally:** Teammates can't fork your local Cursor chat, and switching between Cursor and Claude Code loses task context.
- **Uncommitted agent work is fragile:** You can't commit every AI turn into `git log`, and IDE-only checkpoints don't track manual edits or protect unrelated work-in-progress.

---

## 💡 What AIWork Does

**AIWork** captures agent lifecycle events locally, groups them into structured tasks, and syncs safely with your team:

```text
Organization ──> Project ──> Task ──> Agent Run ──> Turns & Events ──> Decisions & Snapshots
```

- **10-Second Task Understanding ("At a Glance"):** Automatically groups 200+ noisy tool calls into turns with deterministic outcome badges (*"Tests failed, then passed"*), top edited files, reverted attempts, and filter chips (`Edits`, `Commands & tests`, `Errors`, `Reads`).
- **Verified Decisions & Rejected Approaches:** Extracts key decisions and abandoned approaches (`rejected_approach`), then runs a second verification pass against cited event IDs—dropping unsupported claims. Includes an evaluation harness (`eval/decisions`).
- **Cross-Chat & Teammate Handoff (MCP):** Through `search_tasks`, `continue_task`, and `release_task`, a fresh Cursor or Claude Code chat can pull a clean, redacted ~6 KB brief of any past task (yours or a teammate's) without copying 200 messages of noise.
- **Private-Index Working-Tree Snapshots:** Captures modified, staged, and untracked files in a private Git index (`refs/aiwork/snapshots/...`) without ever touching `HEAD`, branches, stash, or `git log`. Supports `diff`, `--dry-run`, **task-scoped restore** (leaves unrelated WIP untouched), and `--undo` via automatic `pre_restore` backups.
- **Non-Blocking Hook Pipeline:** A single bundled Node script writes to an atomic user-level spool (`~/.aiwork/spool`) and exits (~190 ms p50 on Windows, near the Node process spawn floor), while a long-lived background daemon ingests events into local SQLite (FTS5).
- **Privacy & Team Sync:** Local secret redaction (`@aiwork/redact`) runs before anything leaves your machine. Supports `metadata_only` sync (share titles, files touched, outcomes, and checkpoints—never prompts or diffs), private tasks, and PostgreSQL Row-Level Security (RLS).

---

## 🏗️ Architecture & Monorepo Structure

```text
aiwork/
├── packages/
│   ├── authz/          # Role-based access control (owner, admin, member, viewer)
│   ├── collector/      # Hook normalization, redaction, titles, summaries, decision verification
│   ├── core/           # Event schemas, signal classification, turn grouping, Cursor/Claude normalizers
│   ├── db/             # Local SQLite (Drizzle + FTS5), task continuation, decision store
│   ├── git/            # Private-index working-tree snapshot & safe restore engine
│   ├── redact/         # High-confidence & deep secret redaction + sensitive file detection
│   └── sync/           # Local <-> Cloud delta sync obeying metadata_only / full sync levels
├── apps/
│   ├── cli/            # CLI, bundled fast hook, atomic spool, background ingestor
│   ├── extension/      # Cursor / VS Code companion extension
│   ├── mcp/            # Model Context Protocol server (search_tasks, continue_task, release_task)
│   └── web/            # Next.js 14 dashboard (team timeline, profile, invites, audit, RLS APIs)
├── eval/
│   └── decisions/      # Precision, faithfulness, and recall evaluation harness
└── scripts/            # Benchmark scripts (bench-hook.mjs, bench-snapshot.mjs) & DB utilities
```

---

## 🚀 Quickstart

### 1. Prerequisites
- **Node.js**: `v20+` (uses `module.enableCompileCache` automatically on Node `>= 22.8`)
- **pnpm**: `v9+`
- **Git**: `>= 2.25`
- **Cursor IDE** or **Claude Code**

### 2. Installation & Build

```bash
git clone https://github.com/Loki-07S/AI-Work.git
cd AI-Work
pnpm install
pnpm build
```

Initialize AIWork inside any Git repository:

```bash
aiwork init --agent cursor
```

---

## 💻 CLI Commands

| Command | Description |
| :--- | :--- |
| `aiwork init` | Initialize `.aiwork/` local DB and install agent hooks |
| `aiwork status` | Show org, project, sync level, active task, and sync errors |
| `aiwork tasks` / `aiwork timeline` | List tasks and view chronological turns/events |
| `aiwork summary [taskId]` | Print deterministic "At a Glance" task summary |
| `aiwork search "<query>"` | Full-text search across prompts, files, commands, and diffs |
| `aiwork task continue\|release\|detach` | Pin, release, or undo-attach an agent run to a task |
| `aiwork snapshot [label]` | Take a manual private-index working-tree snapshot |
| `aiwork checkpoints [--all]` | List checkpoints (`manual`, `commit`, `tests_passed`, `turn_*`) |
| `aiwork checkpoint diff <id> [<id2>]` | Diff a snapshot against the working tree or another snapshot |
| `aiwork restore <id> [--dry-run\|--undo]` | Preview and apply task-scoped, `--files`, `--all`, or `--to-branch` restore |
| `aiwork snapshots status\|prune` | Check snapshot health/mode or prune old turn snapshots |
| `aiwork decide` / `aiwork decisions` | Extract, verify, confirm, reject, or edit task decisions |
| `aiwork doctor` | Check Git version, mirror remotes, and snapshot health |
| `aiwork login` / `aiwork sync` | Authenticate CLI and sync with the team dashboard |

---

## 🔌 Agent Hooks & Performance

`aiwork init` installs lightweight hooks in `.cursor/hooks.json` (trimmed to high-signal lifecycle events; `beforeReadFile` is opt-in via `--include-read-hook` or `AIWORK_INCLUDE_READ_HOOK=1`, and `Read` tool calls still emit `FILE_READ` via `postToolUse`):

- `beforeSubmitPrompt`
- `postToolUse`
- `beforeShellExecution` / `afterShellExecution`
- `afterFileEdit`
- `afterAgentResponse`
- `stop`

### Measured Benchmarks (Windows, Node `v20.20.2`, 248-file repo)
Run locally anytime with `pnpm bench:hook` and `pnpm bench:snapshot` (warn-only thresholds):

| Benchmark | Before Optimization | After Optimization |
| :--- | :--- | :--- |
| **Hook latency (30 runs)** | `p50: 487–510 ms`, `p95: 776–862 ms` | **`p50: 189.6 ms`**, **`p95: 337.3 ms`** *(Node spawn floor: `~148 ms`)* |
| **Snapshot (cold)** | `3323.8 ms` | **`2039.5 ms`** |
| **Snapshot (warm, 10 runs)** | `p50: 2556.6 ms`, `p95: 2849.2 ms` | **`p50: 898.8 ms`**, **`p95: 1387.6 ms`** |

---

## 🌐 Web Dashboard & Cloud Sync

To run the cloud dashboard locally:

```bash
cd apps/web
# Configure .env.local (see Environment Variables below)
pnpm dev
```

Visit `http://localhost:3000/login` to sign in with GitHub or a magic link, create or join a company, and run `aiwork login` to connect your CLI.

### Environment Variables (`apps/web/.env.local`)

| Variable | Required | Description |
| :--- | :--- | :--- |
| `DATABASE_URL` | Yes | Restricted Postgres runtime URL (`aiwork_app` role with `NOBYPASSRLS`) |
| `DATABASE_ADMIN_URL` | Migrations | Admin Postgres URL used only by `apps/web/scripts/migrate.mjs` and `purge-metadata-only.mjs` |
| `APP_URL` | Yes | Public origin of the web app (e.g., `http://localhost:3000` or `https://app.example.com`) |
| `TOKEN_PEPPER` | Yes | Server-side secret (>= 32 chars) used to HMAC-SHA256 hash sessions, magic links, invites, and CLI tokens |
| `RESEND_API_KEY` | Prod | Resend API key for sending magic links and company invites (logged to server console in dev when unset) |
| `EMAIL_FROM` | Optional | Sender address for transactional emails (defaults to `AIWork <noreply@aiwork.dev>`) |
| `GITHUB_CLIENT_ID` | Optional | GitHub OAuth App Client ID |
| `GITHUB_CLIENT_SECRET` | Optional | GitHub OAuth App Client Secret |
| `AIWORK_DECISION_MODEL` | Optional | Model ID for decision extraction/verification (e.g., Gemini) |
| `DECISIONS_VISIBLE_TO_TEAM` | Optional | Set `1` to share extracted decisions with teammates (`0`/unset keeps them author-only) |

#### Restricted Runtime Role (`aiwork_app`) & Supabase Pooler Format

1. Run `apps/web/scripts/create-app-role.sql` once in the Supabase SQL Editor (after replacing `<STRONG_PASSWORD>`) to create `aiwork_app` with `NOBYPASSRLS`.
2. When connecting via the **Supabase Pooler** (Transaction or Session mode), the Postgres username **must** include your project ref:
   ```text
   postgresql://aiwork_app.<your-supabase-project-ref>:<STRONG_PASSWORD>@aws-0-<region>.pooler.supabase.com:5432/postgres
   ```
   (For a direct Postgres connection without the Supabase pooler, use `aiwork_app` directly.)

#### Generate `TOKEN_PEPPER`

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

#### GitHub OAuth Callback URLs

Configure the Authorization callback URL in your GitHub OAuth App settings:
- Local development: `http://localhost:3000/api/auth/github/callback`
- Production: `https://<your-domain>/api/auth/github/callback`

---

## 📄 License

MIT © [Loki-07S](https://github.com/Loki-07S)
