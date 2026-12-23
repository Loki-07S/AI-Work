#!/usr/bin/env node
import { Command } from "commander";
import { exec, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gitNormalizedRemote } from "./git.js";
import { initProject } from "./init.js";
import {
  checkpointCmd,
  decideCmd,
  decideSweepCmd,
  decisionReviewCmd,
  decisionsListCmd,
  filesCmd,
  redactExistingCmd,
  restoreCmd,
  searchCmd,
  statusCmd,
  syncRequeueCmd,
  summaryCmd,
  tailCmd,
  taskCreateCmd,
  taskDoneCmd,
  taskMergeCmd,
  taskPinCmd,
  taskRelatedCmd,
  taskRenameCmd,
  tasksCmd,
  titleGenCmd,
  timelineCmd,
} from "./commands.js";
import {
  checkpointDiffCmd,
  checkpointsListV2Cmd,
  doctorCmd,
  restoreSnapshotCmd,
  snapshotCmd,
  snapshotTriggerCmd,
  snapshotsPruneCmd,
  snapshotsStatusCmd,
} from "./snapshot-cmds.js";
import { runIngestorCmd } from "./ingestor.js";
import { changesCmd, commitMsgCmd, stageCmd } from "./stage-cmds.js";
import {
  currentDeviceName,
  handleInitSharing,
  projectInfoCmd,
  projectLinkCmd,
  syncPauseResumeCmd,
  taskContinueCmd,
  taskDetachCmd,
  taskPrivateCmd,
  taskReleaseCmd,
} from "./team-cli.js";
import {
  applyPull,
  buildPushPayload,
  clearCredentials,
  credentialsPath,
  loadConfig,
  loadCredentials,
  pullFromCloud,
  pushToCloud,
  saveConfig,
  saveCredentials,
} from "@aiwork/sync";
import { ensureProject, openSqlite } from "@aiwork/db";
import { nowMs } from "@aiwork/core";

const program = new Command();
program.name("aiwork").description("AIWork — task-centric AI agent activity workspace").version("0.1.0");

function root(): string {
  return path.resolve(process.cwd());
}

program
  .command("init")
  .description("Initialize AIWork in the current project and install hooks for all supported agents")
  .option("--agent <agent>", "all | cursor | claude-code | antigravity | both", "all")
  .option("--no-prompt", "stay local without prompting")
  .option("--share", "consent to sharing this repo's activity with your company", false)
  .option("-y, --yes", "auto-confirm non-sharing prompts (never approves sharing)", false)
  .action(async (opts: { agent: string; prompt: boolean; share?: boolean; yes?: boolean }) => {
    const map: Record<string, "all" | "cursor" | "claude_code" | "antigravity" | "both"> = {
      all: "all",
      cursor: "cursor",
      "claude-code": "claude_code",
      claude_code: "claude_code",
      antigravity: "antigravity",
      both: "both",
    };
    const agent = map[opts.agent] ?? "all";
    const gitRoots = initProject(root(), { agent });
    console.log(`AIWork initialized in ${root()}`);
    console.log(
      agent === "all"
        ? "Agent hooks & MCP: all (cursor, claude_code, antigravity)"
        : `Agent hooks & MCP: ${agent}`
    );
    console.log("Tip: trust this workspace in Cursor so project hooks load.");
    await handleInitSharing(root(), gitRoots, {
      noPrompt: opts.prompt === false,
      share: Boolean(opts.share),
      yes: Boolean(opts.yes),
    });
  });

program
  .command("status")
  .description("Show local project capture status")
  .action(() => statusCmd(root()));

program
  .command("tail")
  .description("Show recent captured events")
  .option("-n, --limit <n>", "number of events", "30")
  .action((opts: { limit: string }) => tailCmd(root(), Number(opts.limit) || 30));

program
  .command("tasks")
  .description("List tasks")
  .option("--team", "show team tasks", false)
  .option("--mine", "show only my tasks", false)
  .option("--member <name>", "filter by member")
  .option("--agent <agent>", "filter by agent (cursor|claude_code)")
  .option("--status <status>", "filter by status (open|done)")
  .option("--branch <branch>", "filter by git branch")
  .action((opts: { team?: boolean; mine?: boolean; member?: string; agent?: string; status?: string; branch?: string }) =>
    tasksCmd(root(), opts)
  );

const taskCmd = program.command("task").description("Task operations");

taskCmd
  .command("create")
  .description("Create and pin a new task")
  .argument("<title>")
  .action((title: string) => taskCreateCmd(root(), title));

taskCmd
  .command("pin")
  .description("Pin an existing task (or unpin if omitted)")
  .argument("[taskId]")
  .action((taskId?: string) => taskPinCmd(root(), taskId ?? ""));

taskCmd
  .command("continue")
  .description("Pin a remote/teammate task so new chats contribute to it")
  .argument("<taskId>")
  .action(async (taskId: string) => taskContinueCmd(root(), taskId));

taskCmd
  .command("release")
  .description("Unpin the current task")
  .action(() => taskReleaseCmd(root()));

taskCmd
  .command("detach")
  .description("Detach a re-attached agent run back to its original task")
  .argument("<runId>")
  .action((runId: string) => taskDetachCmd(root(), runId));

taskCmd
  .command("private")
  .description("Mark a task local-only and exclude it from sync")
  .argument("<taskId>")
  .option("--purge-cloud", "delete any already-synced copy from the cloud", false)
  .action(async (taskId: string, opts: { purgeCloud?: boolean }) =>
    taskPrivateCmd(root(), taskId, { purgeCloud: opts.purgeCloud })
  );

taskCmd
  .command("done")
  .description("Mark a task as done")
  .argument("<taskId>")
  .action((taskId: string) => taskDoneCmd(root(), taskId));

taskCmd
  .command("rename")
  .description("Rename a task (locks title against auto-regeneration)")
  .argument("<taskId>")
  .argument("<title>")
  .action((taskId: string, title: string) => taskRenameCmd(root(), taskId, title));

taskCmd
  .command("merge")
  .description("Merge a source task into a target task")
  .argument("<sourceTaskId>")
  .argument("<targetTaskId>")
  .action((sourceId: string, targetId: string) => taskMergeCmd(root(), sourceId, targetId));

taskCmd
  .command("related")
  .description("Suggest related tasks by shared files and keywords")
  .argument("[taskId]")
  .action((taskId?: string) => taskRelatedCmd(root(), taskId));

const projectCmd = program.command("project").description("Project sharing info & linking");

projectCmd
  .command("info")
  .description("Show project sync level, remotes, and sharing status")
  .action(async () => projectInfoCmd(root()));

projectCmd
  .command("link")
  .description("Link local project to a cloud repository")
  .argument("[remoteUrl]")
  .action(async (remoteUrl?: string) => projectLinkCmd(root(), remoteUrl));

program
  .command("timeline")
  .description("Show chronological events for a task")
  .argument("[taskId]", "task id (default: active)")
  .action((taskId?: string) => timelineCmd(root(), taskId));

program
  .command("summary")
  .description("Print an at-a-glance summary of a task")
  .argument("[taskId]", "task id (default: active)")
  .action((taskId?: string) => summaryCmd(root(), taskId));

program
  .command("files")
  .description("File changes for a task")
  .argument("[taskId]", "task id (default: active)")
  .action((taskId?: string) => filesCmd(root(), taskId));

program
  .command("search")
  .description("Full-text search local history")
  .argument("<query>", "search query")
  .action((query: string) => searchCmd(root(), query));

program
  .command("snapshot")
  .description("Capture a full working-tree snapshot checkpoint (kind=manual)")
  .argument("[label]")
  .option("--quiet", "suppress stdout", false)
  .option("--git-dir <dir>", "git repository root")
  .action((label?: string, opts?: { quiet?: boolean; gitDir?: string }) =>
    snapshotCmd(root(), label, {
      quiet: opts?.quiet,
      gitDir: opts?.gitDir ? path.resolve(opts.gitDir) : undefined,
    })
  );

program
  .command("ingest-spool")
  .description("Drain spooled hook events into local SQLite (used by fast hook)")
  .option("--daemon", "stay alive until 60s idle", false)
  .action(async (opts?: { daemon?: boolean }) => {
    await runIngestorCmd({ daemon: opts?.daemon });
  });

program
  .command("snapshot-trigger")
  .description("Internal detached background snapshot trigger for hooks")
  .requiredOption("--trigger <trigger>", "turn_start | turn_end | tests_passed | commit")
  .option("--task-id <id>", "task id")
  .option("--run-id <id>", "run id")
  .option("--label <label>", "optional label")
  .option("--root <dir>", "AIWork project root")
  .option("--git-dir <dir>", "git repository root")
  .action(
    (opts: {
      trigger: "turn_start" | "turn_end" | "tests_passed" | "commit";
      taskId?: string;
      runId?: string;
      label?: string;
      root?: string;
      gitDir?: string;
    }) =>
      snapshotTriggerCmd(opts.root ? path.resolve(opts.root) : root(), {
        trigger: opts.trigger,
        taskId: opts.taskId,
        runId: opts.runId,
        label: opts.label,
        gitDir: opts.gitDir ? path.resolve(opts.gitDir) : undefined,
      })
  );

program
  .command("checkpoints")
  .description("List checkpoints for active (or given) task")
  .argument("[taskId]")
  .option("--all", "include turn_start and turn_end snapshots", false)
  .action((taskId?: string, opts?: { all?: boolean }) =>
    checkpointsListV2Cmd(root(), taskId, { all: opts?.all })
  );

const checkpointGroup = program
  .command("checkpoint")
  .description("Create or inspect git-tied checkpoints")
  .option("-l, --label <label>", "optional label")
  .option("--auto", "skip silently if no active task or unchanged HEAD", false)
  .option("--quiet", "suppress stdout", false)
  .option("--root <dir>", "AIWork project root")
  .option("--git-dir <dir>", "git repository root")
  .action((opts: { label?: string; auto?: boolean; quiet?: boolean; root?: string; gitDir?: string }) =>
    checkpointCmd(opts.root ? path.resolve(opts.root) : root(), opts.label, {
      auto: opts.auto,
      quiet: opts.quiet,
      gitDir: opts.gitDir ? path.resolve(opts.gitDir) : undefined,
    })
  );

checkpointGroup
  .command("diff")
  .description("Diff a checkpoint snapshot against the current tree or another snapshot")
  .argument("<id>")
  .argument("[id2]")
  .option("--stat", "show diffstat only", false)
  .option("--git-dir <dir>", "git repository root")
  .action((id: string, id2?: string, opts?: { stat?: boolean; gitDir?: string }) =>
    checkpointDiffCmd(root(), id, id2, {
      stat: opts?.stat,
      gitDir: opts?.gitDir ? path.resolve(opts.gitDir) : undefined,
    })
  );

const snapshotsGroup = program.command("snapshots").description("Snapshot diagnostics and retention");
snapshotsGroup
  .command("status")
  .description("Show snapshot status, mode, refs, and approximate size")
  .action(() => snapshotsStatusCmd(root()));
snapshotsGroup
  .command("prune")
  .description("Prune old turn_start/turn_end snapshot refs")
  .option("--dry-run", "preview refs that would be deleted", false)
  .action((opts: { dryRun?: boolean }) => snapshotsPruneCmd(root(), { dryRun: opts.dryRun }));

program
  .command("doctor")
  .description("Check git version, remote mirror settings, and snapshot health")
  .action(() => doctorCmd(root()));

program
  .command("changes")
  .description("Show uncommitted changes attributed by task")
  .option("--task <id>", "filter to a single task id or prefix")
  .option("--diff", "print unified diff for the selected task", false)
  .option("--json", "output attribution JSON", false)
  .action((opts: { task?: string; diff?: boolean; json?: boolean }) =>
    changesCmd(root(), { task: opts.task, diff: opts.diff, json: opts.json })
  );

program
  .command("stage")
  .description("Atomically stage only changes belonging to a single task")
  .argument("[taskId]", "task id or prefix")
  .option("--dry-run", "preview what would be staged without modifying index", false)
  .option("--files <paths>", "comma-separated file paths")
  .option("--with-deps", "include depended-on/entangled task lines in shared hunks", false)
  .option("--include-ambiguous", "include ambiguous lines (requires confirmation)", false)
  .option("--include-outside", "include outside_agent lines", false)
  .option("--force-index", "replace pre-existing staged changes on target paths", false)
  .option("--yes", "confirm non-interactively", false)
  .option("--undo", "safely undo the last AIWork staging session", false)
  .option("--check <command>", "run trusted local command against isolated staged export before staging")
  .option("--check-timeout <ms>", "timeout in ms for --check command (default 120000)")
  .option("--interactive", "interactively pick hunks for the selected task", false)
  .action(
    async (
      taskId: string | undefined,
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
        checkTimeout?: string;
        interactive?: boolean;
      }
    ) =>
      stageCmd(root(), taskId, {
        ...opts,
        checkTimeout: opts.checkTimeout ? Number(opts.checkTimeout) : undefined,
      })
  );

program
  .command("commit-msg")
  .description("Print suggested commit message and AIWork-Task trailer for a task")
  .argument("<taskId>")
  .action((taskId: string) => commitMsgCmd(root(), taskId));

program
  .command("restore")
  .description("Safely restore working tree to a checkpoint (task-scoped by default)")
  .argument("[checkpointId]")
  .option("--files <paths>", "comma-separated file paths to restore")
  .option("--all", "restore the entire working tree", false)
  .option("--to-branch <name>", "create a branch at the snapshot commit without touching worktree")
  .option("--dry-run", "preview changes without applying", false)
  .option("--yes", "skip interactive confirmation", false)
  .option("--undo", "restore the most recent pre_restore safety snapshot", false)
  .option("--keep-theirs", "keep files modified by other authors since checkpoint base", false)
  .option("--git-dir <dir>", "git repository root")
  .action(
    async (
      checkpointId?: string,
      opts?: {
        files?: string;
        all?: boolean;
        toBranch?: string;
        dryRun?: boolean;
        yes?: boolean;
        undo?: boolean;
        keepTheirs?: boolean;
        gitDir?: string;
      }
    ) => {
      const filesList = opts?.files
        ? opts.files
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined;
      await restoreSnapshotCmd(root(), checkpointId, {
        files: filesList,
        all: opts?.all,
        toBranch: opts?.toBranch,
        dryRun: opts?.dryRun,
        yes: opts?.yes,
        undo: opts?.undo,
        keepTheirs: opts?.keepTheirs,
        gitDir: opts?.gitDir ? path.resolve(opts.gitDir) : undefined,
      });
    }
  );

program
  .command("decide")
  .description("Extract and verify decisions for a task via LLM")
  .argument("[taskId]")
  .option("--dry-run", "validate and print decisions without saving", false)
  .option("--force", "re-extract even if already extracted for current events", false)
  .option("--allow-remote", "allow extracting decisions for a pulled remote task", false)
  .action(async (taskId?: string, opts?: { dryRun?: boolean; force?: boolean; allowRemote?: boolean }) => {
    await decideCmd(root(), taskId, {
      dryRun: opts?.dryRun,
      force: opts?.force,
      allowRemote: opts?.allowRemote,
    });
  });

program
  .command("decide-sweep")
  .description("Auto-extract decisions for settled/done tasks when AIWORK_AUTO_DECISIONS=1")
  .action(async () => {
    await decideSweepCmd(root());
  });

program
  .command("decisions")
  .description("List decisions for active (or given) task")
  .argument("[taskId]")
  .action((taskId?: string) => decisionsListCmd(root(), taskId));

const decisionCmd = program.command("decision").description("Review a decision");
decisionCmd
  .command("confirm")
  .description("Confirm a proposed decision")
  .argument("<id>")
  .action((id: string) => decisionReviewCmd(root(), "confirm", id));
decisionCmd
  .command("reject")
  .description("Reject a proposed decision")
  .argument("<id>")
  .action((id: string) => decisionReviewCmd(root(), "reject", id));
decisionCmd
  .command("edit")
  .description("Edit and accept a decision")
  .argument("<id>")
  .argument("<text...>")
  .action((id: string, textParts: string[]) =>
    decisionReviewCmd(root(), "edit", id, textParts.join(" "))
  );

program
  .command("login")
  .description("Authenticate CLI via browser device flow")
  .option("--api <url>", "API base URL", "http://localhost:3000")
  .option("--name <deviceName>", "device label", os.hostname())
  .action(async (opts: { api: string; name: string }) => {
    const apiBaseUrl = opts.api.replace(/\/$/, "");
    const deviceName = opts.name || os.hostname();
    const startRes = await fetch(`${apiBaseUrl}/api/auth/device/code`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        deviceName,
        os: os.platform(),
      }),
    });

    if (!startRes.ok) {
      console.error(`Failed to start device login: ${startRes.status} ${await startRes.text()}`);
      process.exitCode = 1;
      return;
    }

    const start = (await startRes.json()) as {
      device_code: string;
      user_code: string;
      verification_uri: string;
      interval: number;
      expires_in: number;
    };

    const openUrl = `${start.verification_uri}?code=${encodeURIComponent(start.user_code)}`;
    console.log(`Open this URL to authorize this device:`);
    console.log(`  ${openUrl}`);
    console.log(`Device code: ${start.user_code}`);

    const cmd =
      process.platform === "win32"
        ? `start "" "${openUrl}"`
        : process.platform === "darwin"
          ? `open "${openUrl}"`
          : `xdg-open "${openUrl}"`;
    exec(cmd, () => {});

    let intervalMs = Math.max(2, start.interval || 5) * 1000;
    const deadline = Date.now() + (start.expires_in || 600) * 1000;

    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, intervalMs));
      const pollRes = await fetch(`${apiBaseUrl}/api/auth/device/token`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          device_code: start.device_code,
        }),
      });
      const data = (await pollRes.json().catch(() => ({}))) as {
        error?: string;
        access_token?: string;
        org_id?: string;
      };

      if (pollRes.ok && data.access_token) {
        let email: string | undefined;
        let userId: string | undefined;
        let orgName: string | undefined;
        const meRes = await fetch(`${apiBaseUrl}/api/auth/me`, {
          headers: { authorization: `Bearer ${data.access_token}` },
        }).catch(() => null);
        if (meRes && meRes.ok) {
          const me = (await meRes.json()) as {
            user?: { id?: string; email?: string };
            activeOrg?: { id?: string; name?: string };
          };
          userId = me.user?.id;
          email = me.user?.email;
          orgName = me.activeOrg?.name;
        }

        saveCredentials({
          apiBaseUrl,
          accessToken: data.access_token,
          deviceName,
          userId,
          email,
          orgId: data.org_id,
          orgName,
        });
        saveConfig({
          ...loadConfig(),
          apiBaseUrl,
          userId,
          email,
          orgId: data.org_id,
          orgName,
        });
        console.log(
          `Logged in as ${email ?? "user"} (${orgName ?? data.org_id ?? "org"}). Credentials: ${credentialsPath()}`
        );
        return;
      }

      if (data.error === "authorization_pending") {
        continue;
      }
      if (data.error === "slow_down") {
        intervalMs += 5000;
        continue;
      }
      console.error(`Device login failed: ${data.error ?? pollRes.status}`);
      process.exitCode = 1;
      return;
    }

    console.error("Device login timed out.");
    process.exitCode = 1;
  });

program
  .command("logout")
  .description("Revoke CLI token and clear local credentials")
  .action(async () => {
    const creds = loadCredentials();
    if (creds?.accessToken && creds.apiBaseUrl && creds.tokenId) {
      await fetch(`${creds.apiBaseUrl.replace(/\/$/, "")}/api/tokens/${encodeURIComponent(creds.tokenId)}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${creds.accessToken}` },
      }).catch(() => {});
    }
    clearCredentials();
    console.log("Logged out.");
  });

program
  .command("whoami")
  .description("Show the currently authenticated user and company")
  .action(async () => {
    const creds = loadCredentials();
    if (!creds?.accessToken || !creds.apiBaseUrl) {
      console.error("Session expired. Run: aiwork login");
      process.exitCode = 1;
      return;
    }
    const res = await fetch(`${creds.apiBaseUrl.replace(/\/$/, "")}/api/auth/me`, {
      headers: { authorization: `Bearer ${creds.accessToken}` },
    });
    if (res.status === 401) {
      clearCredentials();
      console.error("Session expired. Run: aiwork login");
      process.exitCode = 1;
      return;
    }
    if (!res.ok) {
      console.error(`Failed to fetch identity: ${res.status}`);
      process.exitCode = 1;
      return;
    }
    const data = (await res.json()) as {
      user: { email: string };
      activeOrg?: { name: string; role: string } | null;
    };
    console.log(
      `${data.user.email} · ${data.activeOrg?.name ?? "no company"} (${data.activeOrg?.role ?? "-"}) · device: ${currentDeviceName()}`
    );
  });

const syncCmd = program
  .command("sync")
  .description("Push local history and pull remote updates")
  .option("--quiet", "suppress normal output", false)
  .option("--background", "spawn a debounced background sync and exit immediately", false)
  .option("--root <dir>", "AIWork project root")
  .action(async (opts: { quiet?: boolean; background?: boolean; root?: string }) => {
    const projectRoot = opts.root ? path.resolve(opts.root) : root();
    const creds = loadCredentials();
    if (!creds?.accessToken || !creds?.apiBaseUrl) {
      if (!opts.background && !opts.quiet) {
        console.error("Session expired. Run: aiwork login");
        process.exitCode = 1;
      }
      return;
    }

    if (opts.background) {
      const aiworkDir = path.join(projectRoot, ".aiwork");
      if (!fs.existsSync(aiworkDir)) return;
      const stampPath = path.join(aiworkDir, "last_auto_sync");
      const now = Date.now();
      const last = fs.existsSync(stampPath) ? Number(fs.readFileSync(stampPath, "utf8").trim()) || 0 : 0;
      if (now - last < 10_000) return;
      fs.writeFileSync(stampPath, String(now));
      const __dirname = path.dirname(fileURLToPath(import.meta.url));
      const binJs = path.resolve(__dirname, "bin.js");
      const child = spawn(process.execPath, [binJs, "sync", "--quiet", "--root", projectRoot], {
        cwd: projectRoot,
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
      child.unref();
      return;
    }

    const client = openSqlite(projectRoot);
    try {
      const project = ensureProject(client, projectRoot, undefined, gitNormalizedRemote(projectRoot));
      const pRow = client.sqlite
        .prepare(`SELECT sync_level FROM projects WHERE id = ?`)
        .get(project.id) as { sync_level?: string } | undefined;
      const syncRow = client.sqlite
        .prepare(`SELECT * FROM sync_state WHERE project_id = ?`)
        .get(project.id) as
        | { remote_project_id: string | null; last_push_at: number | null; last_pull_at: number | null; paused?: number }
        | undefined;
      if (syncRow?.paused) {
        if (!opts.quiet) console.log("Sync is paused. Run: aiwork sync resume");
        return;
      }
      if (pRow?.sync_level === "local_only") {
        if (!opts.quiet) console.log("Project is local_only; skipping sync.");
        return;
      }
      const since = syncRow?.last_push_at ?? null;
      const syncStartedAt = nowMs();
      const payload = buildPushPayload(client, project.id, since);
      const push = await pushToCloud(creds.apiBaseUrl, creds.accessToken, payload);
      if (!push.ok) {
        const errMsg = push.error ?? `HTTP ${push.status ?? "error"}`;
        client.sqlite
          .prepare(
            `INSERT INTO sync_state (project_id, last_error) VALUES (?, ?)
             ON CONFLICT(project_id) DO UPDATE SET last_error = excluded.last_error`
          )
          .run(project.id, errMsg);
        if (push.status === 401) {
          clearCredentials();
          if (!opts.quiet) console.error("Session expired. Run: aiwork login");
        } else if (!opts.quiet) {
          console.error("Push failed:", push.error);
        }
        process.exitCode = 1;
        return;
      }
      const rejectedMsg =
        (push.rejected ?? 0) > 0
          ? `${push.rejected} row(s) rejected by server (check permissions)`
          : null;
      client.sqlite
        .prepare(
          `INSERT INTO sync_state (project_id, last_error) VALUES (?, ?)
           ON CONFLICT(project_id) DO UPDATE SET last_error = excluded.last_error`
        )
        .run(project.id, rejectedMsg);
      if (push.syncLevel) {
        client.sqlite
          .prepare(`UPDATE projects SET sync_level = ? WHERE id = ?`)
          .run(push.syncLevel, project.id);
      }
      if (!opts.quiet) console.log(`Pushed ${push.accepted} row(s)`);

      const remoteId = push.projectId ?? syncRow?.remote_project_id ?? project.id;
      const pull = await pullFromCloud(
        creds.apiBaseUrl,
        creds.accessToken,
        remoteId,
        syncRow?.last_pull_at ?? null
      );
      if (!pull.ok) {
        if (pull.status === 401) {
          clearCredentials();
          if (!opts.quiet) console.error("Session expired. Run: aiwork login");
        } else if (!opts.quiet) {
          console.error("Pull failed:", pull.error);
        }
        process.exitCode = 1;
        return;
      }
      const applied = applyPull(
        client,
        {
          tasks: pull.tasks as Array<Record<string, unknown>>,
          agentRuns: pull.agentRuns as Array<Record<string, unknown>>,
          events: pull.events as Array<Record<string, unknown>>,
          checkpoints: pull.checkpoints as Array<Record<string, unknown>>,
          decisions: (pull.decisions ?? []) as Array<Record<string, unknown>>,
          syncLevel: pull.syncLevel,
        },
        project.id
      );
      const now = nowMs();
      client.sqlite
        .prepare(
          `INSERT INTO sync_state(project_id, remote_project_id, last_push_at, last_pull_at, cursor)
           VALUES(?, ?, ?, ?, ?)
           ON CONFLICT(project_id) DO UPDATE SET
             remote_project_id=excluded.remote_project_id,
             last_push_at=excluded.last_push_at,
             last_pull_at=excluded.last_pull_at`
        )
        .run(project.id, remoteId, syncStartedAt, now, null);
      if (!opts.quiet) console.log(`Pulled/applied ${applied} row(s)`);
    } finally {
      client.sqlite.close();
    }
  });

syncCmd
  .command("pause")
  .description("Pause automatic and manual sync for this project")
  .action(() => syncPauseResumeCmd(root(), true));

syncCmd
  .command("resume")
  .description("Resume sync for this project")
  .action(() => syncPauseResumeCmd(root(), false));

program
  .command("redact-existing")
  .description("Scrub secrets from existing local SQLite tasks, events, and FTS tables")
  .action(() => redactExistingCmd(root()));

program
  .command("sync-requeue")
  .description("Re-queue all local tasks, runs, events, and checkpoints for cloud sync")
  .action(() => syncRequeueCmd(root()));

program
  .command("title-gen")
  .description("Internal: generate AI task title for pending prompt-sourced tasks")
  .argument("[taskId]")
  .option("--force", "regenerate title even if already set", false)
  .action(async (taskId?: string, opts?: { force?: boolean }) => {
    await titleGenCmd(root(), taskId, { force: opts?.force });
  });

program
  .command("hook")
  .description("Internal: process a hook payload from stdin")
  .option("--agent <agent>", "cursor | claude_code", "cursor")
  .action(async (opts: { agent: string }) => {
    const { runHookProcess } = await import("@aiwork/collector");
    await runHookProcess(opts.agent === "claude_code" ? "claude_code" : "cursor");
  });

program.parseAsync(process.argv);
