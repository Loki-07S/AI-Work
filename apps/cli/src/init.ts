import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureAiworkDir, openSqlite, ensureProject } from "@aiwork/db";
import { gitHooksDir, gitNormalizedRemote, isGitRepo } from "./git.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Resolve absolute path to the hook entry that agents will spawn */
export function hookCommand(agent: "cursor" | "claude_code" | "antigravity"): string {
  const hookJs = path.resolve(__dirname, "hook.js");
  const agentFlag =
    agent === "claude_code"
      ? " --agent=claude_code"
      : agent === "antigravity"
        ? " --agent=antigravity"
        : " --agent=cursor";
  // Use node explicitly for Windows compatibility
  return `node "${hookJs}"${agentFlag}`;
}

const CURSOR_HOOK_EVENTS = [
  "sessionStart",
  "sessionEnd",
  "beforeSubmitPrompt",
  "afterAgentResponse",
  "postToolUse",
  "postToolUseFailure",
  "beforeShellExecution",
  "afterShellExecution",
  "beforeMCPExecution",
  "afterMCPExecution",
  "afterFileEdit",
  "subagentStart",
  "subagentStop",
  "preCompact",
  "stop",
] as const;

const DROPPED_OR_OPTIN_CURSOR_HOOKS = ["afterAgentThought", "preToolUse", "beforeReadFile"] as const;

export function initProject(
  projectRoot: string,
  opts: { agent?: "all" | "cursor" | "claude_code" | "antigravity" | "both"; includeReadHook?: boolean } = {}
): string[] {
  const agent = opts.agent ?? "all";
  const gitRoots = findGitRoots(projectRoot);
  const primaryRemote = gitRoots[0] ? gitNormalizedRemote(gitRoots[0]) : null;
  ensureAiworkDir(projectRoot);
  const client = openSqlite(projectRoot);
  ensureProject(client, projectRoot, undefined, primaryRemote);
  client.sqlite.close();

  // gitignore
  const gi = path.join(projectRoot, ".gitignore");
  const giEntry = ".aiwork/";
  if (fs.existsSync(gi)) {
    const current = fs.readFileSync(gi, "utf8");
    if (!current.split(/\r?\n/).includes(giEntry.replace("/", "")) && !current.includes(".aiwork")) {
      fs.appendFileSync(gi, `\n# AIWork local data\n${giEntry}\n`);
    }
  } else {
    fs.writeFileSync(gi, `# AIWork local data\n${giEntry}\n`);
  }

  if (agent === "all" || agent === "cursor" || agent === "both") {
    installCursorHooks(projectRoot, opts.includeReadHook);
    installCursorMcp(projectRoot);
  }
  if (agent === "all" || agent === "claude_code" || agent === "both") {
    installClaudeHooks(projectRoot);
    installClaudeMcp(projectRoot);
  }
  if (agent === "all" || agent === "antigravity") {
    installAntigravityHooks(projectRoot);
    installAntigravityMcp(projectRoot);
  }
  for (const gitRoot of gitRoots) {
    installGitPostCommitHook(projectRoot, gitRoot);
  }
  return gitRoots;
}

export function findGitRoots(projectRoot: string): string[] {
  if (isGitRepo(projectRoot)) return [projectRoot];
  const found: string[] = [];
  try {
    for (const entry of fs.readdirSync(projectRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const sub = path.join(projectRoot, entry.name);
      if (fs.existsSync(path.join(sub, ".git")) && isGitRepo(sub)) {
        found.push(sub);
      }
    }
  } catch {
    // ignore unreadable directories
  }
  return found;
}

function installGitPostCommitHook(projectRoot: string, gitRoot: string): void {
  const customHooks = gitHooksDir(gitRoot);
  const hooksDir = customHooks ? path.resolve(customHooks) : path.join(gitRoot, ".git", "hooks");
  if (!customHooks && !fs.existsSync(path.join(gitRoot, ".git"))) return;
  fs.mkdirSync(hooksDir, { recursive: true });
  const hookPath = path.join(hooksDir, "post-commit");
  const nodeExe = process.execPath.replace(/\\/g, "/");
  const binJs = path.resolve(__dirname, "bin.js").replace(/\\/g, "/");
  const normRoot = projectRoot.replace(/\\/g, "/");
  const normGit = gitRoot.replace(/\\/g, "/");
  const marker = "# AIWork auto-checkpoint";
  const snippet = [
    marker,
    `"${nodeExe}" -e "require('child_process').spawn(process.execPath, ['${binJs}', 'snapshot-trigger', '--trigger', 'commit', '--label', 'auto-commit', '--root', '${normRoot}', '--git-dir', '${normGit}'], { detached: true, stdio: 'ignore', windowsHide: true }).unref()" >/dev/null 2>&1 || true`,
  ].join("\n");

  if (fs.existsSync(hookPath)) {
    const existing = fs.readFileSync(hookPath, "utf8");
    if (existing.includes(marker)) {
      const updated = existing.replace(
        /# AIWork auto-checkpoint[\s\S]*?(?=\n#|\n*$)/,
        snippet
      );
      fs.writeFileSync(hookPath, updated, { mode: 0o755 });
    } else {
      fs.appendFileSync(hookPath, `\n${snippet}\n`);
    }
  } else {
    fs.writeFileSync(hookPath, `#!/bin/sh\n${snippet}\n`, { mode: 0o755 });
  }
  try {
    fs.chmodSync(hookPath, 0o755);
  } catch {
    // ignore chmod on Windows
  }
}

function mcpServerPath(): string {
  return path.resolve(__dirname, "..", "..", "mcp", "dist", "server.js");
}

function installMcpConfigFile(mcpPath: string, projectRoot: string): void {
  fs.mkdirSync(path.dirname(mcpPath), { recursive: true });
  let existing: { mcpServers?: Record<string, unknown> } = { mcpServers: {} };
  if (fs.existsSync(mcpPath)) {
    try {
      existing = JSON.parse(fs.readFileSync(mcpPath, "utf8"));
    } catch {
      fs.copyFileSync(mcpPath, mcpPath + ".bak");
    }
  }
  existing.mcpServers = existing.mcpServers ?? {};
  existing.mcpServers.aiwork = {
    command: "node",
    args: [mcpServerPath()],
    env: {
      AIWORK_PROJECT_ROOT: projectRoot,
    },
  };
  fs.writeFileSync(mcpPath, JSON.stringify(existing, null, 2) + "\n");
}

function installCursorMcp(projectRoot: string): void {
  installMcpConfigFile(path.join(projectRoot, ".cursor", "mcp.json"), projectRoot);
}

function installClaudeMcp(projectRoot: string): void {
  installMcpConfigFile(path.join(projectRoot, ".mcp.json"), projectRoot);
}

function installAntigravityMcp(projectRoot: string): void {
  installMcpConfigFile(path.join(projectRoot, ".agents", "mcp_config.json"), projectRoot);
}

function installAntigravityHooks(projectRoot: string): void {
  const agentsDir = path.join(projectRoot, ".agents");
  fs.mkdirSync(agentsDir, { recursive: true });
  const hooksPath = path.join(agentsDir, "hooks.json");
  const cmd = hookCommand("antigravity");

  let existing: Record<string, unknown> = {};
  if (fs.existsSync(hooksPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(hooksPath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        existing = parsed as Record<string, unknown>;
      }
    } catch {
      fs.copyFileSync(hooksPath, hooksPath + ".bak");
    }
  }

  existing.aiwork = {
    PreInvocation: [{ type: "command", command: cmd }],
    PostToolUse: [{ matcher: "*", hooks: [{ type: "command", command: cmd }] }],
    Stop: [{ type: "command", command: cmd }],
  };

  fs.writeFileSync(hooksPath, JSON.stringify(existing, null, 2) + "\n");
}

function installCursorHooks(projectRoot: string, includeReadHook = false): void {
  const cursorDir = path.join(projectRoot, ".cursor");
  fs.mkdirSync(cursorDir, { recursive: true });
  const hooksPath = path.join(cursorDir, "hooks.json");
  const cmd = hookCommand("cursor");

  let existing: { version?: number; hooks?: Record<string, Array<{ command: string }>> } = {
    version: 1,
    hooks: {},
  };
  if (fs.existsSync(hooksPath)) {
    try {
      existing = JSON.parse(fs.readFileSync(hooksPath, "utf8"));
    } catch {
      // backup and replace
      fs.copyFileSync(hooksPath, hooksPath + ".bak");
    }
  }
  existing.version = existing.version ?? 1;
  existing.hooks = existing.hooks ?? {};

  const activeEvents: string[] = [...CURSOR_HOOK_EVENTS];
  if (includeReadHook || process.env.AIWORK_INCLUDE_READ_HOOK === "1") {
    activeEvents.push("beforeReadFile");
  }

  for (const dropped of DROPPED_OR_OPTIN_CURSOR_HOOKS) {
    if (activeEvents.includes(dropped)) continue;
    const list = existing.hooks[dropped];
    if (Array.isArray(list)) {
      const filtered = list.filter(
        (h) => !(h.command.includes("hook.js") && (h.command.includes("aiwork") || h.command.includes("--agent=cursor")))
      );
      if (filtered.length > 0) existing.hooks[dropped] = filtered;
      else delete existing.hooks[dropped];
    }
  }

  for (const event of activeEvents) {
    const list = existing.hooks[event] ?? [];
    const already = list.some((h) => h.command.includes("hook.js") && h.command.includes("aiwork"));
    // Also match our absolute path pattern
    const already2 = list.some((h) => h.command.includes("apps") && h.command.includes("hook.js"));
    const already3 = list.some((h) => h.command === cmd);
    if (!already && !already2 && !already3) {
      list.push({ command: cmd });
    } else {
      // Refresh command path to current install
      for (const h of list) {
        if (
          h.command.includes("hook.js") &&
          (h.command.includes("aiwork") || h.command.includes("--agent=cursor"))
        ) {
          h.command = cmd;
        }
      }
    }
    existing.hooks[event] = list;
  }

  fs.writeFileSync(hooksPath, JSON.stringify(existing, null, 2) + "\n");
}

function installClaudeHooks(projectRoot: string): void {
  const claudeDir = path.join(projectRoot, ".claude");
  fs.mkdirSync(claudeDir, { recursive: true });
  const settingsPath = path.join(claudeDir, "settings.json");
  const cmd = hookCommand("claude_code");

  const events = [
    "UserPromptSubmit",
    "PostToolUse",
    "PostToolUseFailure",
    "Stop",
    "StopFailure",
    "SubagentStart",
    "SubagentStop",
    "SessionStart",
    "SessionEnd",
  ];

  let settings: {
    hooks?: Record<string, Array<{ matcher?: string; hooks: Array<{ type: string; command: string }> }>>;
  } = {};
  if (fs.existsSync(settingsPath)) {
    try {
      settings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    } catch {
      fs.copyFileSync(settingsPath, settingsPath + ".bak");
    }
  }
  settings.hooks = settings.hooks ?? {};

  for (const event of events) {
    const groups = settings.hooks[event] ?? [];
    const eventCmd = `${cmd} --event=${event}`;
    const has = groups.some((g) =>
      g.hooks?.some((h) => h.command.includes("hook.js") && h.command.includes("claude_code"))
    );
    if (!has) {
      groups.push({
        hooks: [{ type: "command", command: eventCmd }],
      });
    } else {
      for (const g of groups) {
        for (const h of g.hooks ?? []) {
          if (h.command.includes("hook.js") && h.command.includes("claude_code")) {
            h.command = eventCmd;
          }
        }
      }
    }
    settings.hooks[event] = groups;
  }

  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n");
}
