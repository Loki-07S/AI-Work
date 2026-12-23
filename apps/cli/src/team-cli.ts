import os from "node:os";
import readline from "node:readline/promises";
import {
  continueTask,
  detachTaskRun,
  ensureProject,
  getMeta,
  openSqlite,
  releaseTask,
  resolveTaskId,
  setActiveTaskId,
  setMeta,
  type SqliteDb,
} from "@aiwork/db";
import {
  buildPushPayload,
  clearCredentials,
  loadCredentials,
  type SyncLevel,
} from "@aiwork/sync";
import { gitNormalizedRemote, normalizeGitRemote } from "./git.js";

export function describeSyncLevel(level: string): string {
  if (level === "local_only") {
    return "Nothing is shared with the cloud (local-only).";
  }
  if (level === "full") {
    return "Task metadata plus redacted prompts, responses, commands, outputs, and bounded diffs.";
  }
  return "Task titles, status, author, agent, branch, timestamps, files touched, event labels, checkpoints, and decisions. Prompts, responses, commands, outputs, and diffs stay local.";
}

export function formatCliTime(ms: number | null | undefined): string {
  if (!ms) return "never";
  const d = new Date(Number(ms));
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${d.getDate()} ${months[d.getMonth()]} ${d.getFullYear()}, ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export async function defaultPrompt(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

export async function handleInitSharing(
  projectRoot: string,
  gitRoots: string[],
  opts: {
    noPrompt?: boolean;
    share?: boolean;
    yes?: boolean;
    promptFn?: (q: string) => Promise<string>;
    fetchFn?: typeof fetch;
  } = {}
): Promise<{ shared: boolean; syncLevel: SyncLevel; remoteProjectId: string | null }> {
  const creds = loadCredentials();
  const ask = opts.promptFn ?? defaultPrompt;
  const doFetch = opts.fetchFn ?? fetch;

  const client = openSqlite(projectRoot);
  try {
    const primaryGitRoot = gitRoots[0];
    const remote = primaryGitRoot ? gitNormalizedRemote(primaryGitRoot) : null;
    const project = ensureProject(client, projectRoot, undefined, remote);

    // --yes must NEVER approve sharing; only --share or interactive 'y' approves sharing
    if (opts.noPrompt || (!opts.share && opts.yes)) {
      client.sqlite.prepare(`UPDATE projects SET sync_level = 'local_only' WHERE id = ?`).run(project.id);
      return { shared: false, syncLevel: "local_only", remoteProjectId: null };
    }

    if (!remote) {
      if (!opts.noPrompt && !opts.share) {
        const name = await ask(`No git remote found. Local project name [${project.name}]: `);
        if (name) {
          client.sqlite.prepare(`UPDATE projects SET name = ? WHERE id = ?`).run(name, project.id);
        }
      }
      client.sqlite.prepare(`UPDATE projects SET sync_level = 'local_only' WHERE id = ?`).run(project.id);
      console.log("No git remote detected — staying local until `aiwork project link`.");
      return { shared: false, syncLevel: "local_only", remoteProjectId: null };
    }

    if (!creds?.accessToken || !creds?.apiBaseUrl) {
      client.sqlite.prepare(`UPDATE projects SET sync_level = 'local_only' WHERE id = ?`).run(project.id);
      console.log("Not logged in — staying local. Run `aiwork login` and `aiwork project link` to share.");
      return { shared: false, syncLevel: "local_only", remoteProjectId: null };
    }

    const baseUrl = creds.apiBaseUrl.replace(/\/$/, "");
    const checkRes = await doFetch(`${baseUrl}/api/projects/resolve`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${creds.accessToken}`,
      },
      body: JSON.stringify({
        remoteNormalized: remote,
        name: project.name,
        rootPath: projectRoot,
        createIfMissing: false,
      }),
    });
    if (checkRes.status === 401) {
      clearCredentials();
      console.error("Session expired. Run: aiwork login");
      process.exitCode = 1;
      return { shared: false, syncLevel: "local_only", remoteProjectId: null };
    }

    const checkData = (await checkRes.json().catch(() => ({}))) as {
      project?: { id: string; name: string; sync_level: SyncLevel } | null;
    };
    const existing = checkData.project;
    const targetLevel: SyncLevel = existing?.sync_level ?? "metadata_only";
    const orgLabel = creds.orgName ?? "your organization";

    console.log(
      existing
        ? `Found project "${existing.name}" in ${orgLabel} (sync level: ${targetLevel}).`
        : `No cloud project yet for ${remote} in ${orgLabel} (default sync level: ${targetLevel}).`
    );
    console.log(`Shared at ${targetLevel}: ${describeSyncLevel(targetLevel)}`);

    let consent = Boolean(opts.share);
    if (!consent) {
      const ans = await ask(
        existing
          ? `Share this repo's activity with ${orgLabel}? (y/N) `
          : `Create project "${project.name}" and share with ${orgLabel}? (y/N) `
      );
      consent = ans.toLowerCase() === "y" || ans.toLowerCase() === "yes";
    }

    if (!consent) {
      client.sqlite.prepare(`UPDATE projects SET sync_level = 'local_only' WHERE id = ?`).run(project.id);
      console.log("Staying local-only.");
      return { shared: false, syncLevel: "local_only", remoteProjectId: null };
    }

    const createRes = await doFetch(`${baseUrl}/api/projects/resolve`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${creds.accessToken}`,
      },
      body: JSON.stringify({
        remoteNormalized: remote,
        name: project.name,
        rootPath: projectRoot,
        createIfMissing: true,
      }),
    });
    if (createRes.status === 401) {
      clearCredentials();
      console.error("Session expired. Run: aiwork login");
      process.exitCode = 1;
      return { shared: false, syncLevel: "local_only", remoteProjectId: null };
    }
    if (!createRes.ok) {
      const errBody = await createRes.text().catch(() => "");
      console.error(`Failed to create cloud project (${createRes.status}): ${errBody || createRes.statusText}`);
      return { shared: false, syncLevel: "local_only", remoteProjectId: null };
    }
    const created = (await createRes.json()) as {
      created?: boolean;
      project?: { id: string; name: string; sync_level: SyncLevel };
    };
    const remoteId = created.project?.id ?? project.id;
    const finalLevel = created.project?.sync_level ?? targetLevel;
    if (created.project?.id) {
      console.log(
        `${created.created ? "Created" : "Linked"} cloud project "${created.project.name}" (${created.project.id}).`
      );
    }

    client.sqlite
      .prepare(`UPDATE projects SET sync_level = ?, remote_project_id = ? WHERE id = ?`)
      .run(finalLevel, remoteId, project.id);
    client.sqlite
      .prepare(
        `INSERT INTO sync_state(project_id, remote_project_id, last_push_at, last_pull_at, cursor)
         VALUES(?, ?, NULL, NULL, NULL)
         ON CONFLICT(project_id) DO UPDATE SET remote_project_id = excluded.remote_project_id`
      )
      .run(project.id, remoteId);

    return { shared: true, syncLevel: finalLevel, remoteProjectId: remoteId };
  } finally {
    client.sqlite.close();
  }
}

export function pendingOutboxCount(client: SqliteDb, projectId: string): number {
  const syncRow = client.sqlite
    .prepare(`SELECT last_push_at FROM sync_state WHERE project_id = ?`)
    .get(projectId) as { last_push_at: number | null } | undefined;
  const payload = buildPushPayload(client, projectId, syncRow?.last_push_at ?? null);
  return (
    payload.tasks.length +
    payload.agentRuns.length +
    payload.events.length +
    payload.checkpoints.length
  );
}

export async function taskContinueCmd(projectRoot: string, idOrPrefix: string): Promise<void> {
  const creds = loadCredentials();
  const client = openSqlite(projectRoot);
  try {
    const project = ensureProject(client, projectRoot);
    const localId = resolveTaskId(client, project.id, idOrPrefix);
    if (localId) {
      const res = continueTask(client, project.id, localId);
      console.log(
        `Pinned task ${res.taskId.slice(0, 10)}: ${res.title} (author: ${res.author})`
      );
      return;
    }

    if (!creds?.accessToken || !creds?.apiBaseUrl) {
      console.error("Session expired. Run: aiwork login");
      process.exitCode = 1;
      return;
    }
    const res = await fetch(
      `${creds.apiBaseUrl.replace(/\/$/, "")}/api/tasks/${encodeURIComponent(idOrPrefix)}`,
      { headers: { authorization: `Bearer ${creds.accessToken}` } }
    );
    if (res.status === 401) {
      clearCredentials();
      console.error("Session expired. Run: aiwork login");
      process.exitCode = 1;
      return;
    }
    if (!res.ok) {
      console.error(`Task not found (${res.status}).`);
      process.exitCode = 1;
      return;
    }
    const data = (await res.json()) as {
      task: {
        id: string;
        project_id: string;
        title: string;
        status: string;
        source: string;
        created_by_user_id: string | null;
        created_at: number;
        updated_at: number;
      };
      contributors?: Array<{ user_id: string; label: string }>;
    };
    const authorLabel =
      data.contributors?.find((c) => c.user_id === data.task.created_by_user_id)?.label ??
      data.task.created_by_user_id ??
      "teammate";

    client.sqlite
      .prepare(
        `INSERT INTO tasks (id, project_id, title, status, source, is_remote, author_user_id, author_name, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET title = excluded.title, status = excluded.status`
      )
      .run(
        data.task.id,
        project.id,
        data.task.title,
        data.task.status,
        data.task.source,
        data.task.created_by_user_id,
        authorLabel,
        data.task.created_at,
        data.task.updated_at
      );
    const contRes = continueTask(client, project.id, data.task.id);
    console.log(`Pinned task ${contRes.taskId.slice(0, 10)}: ${contRes.title} (author: ${authorLabel})`);
  } finally {
    client.sqlite.close();
  }
}

export function taskReleaseCmd(projectRoot: string): void {
  const client = openSqlite(projectRoot);
  try {
    releaseTask(client);
    console.log("Unpinned active/remote task.");
  } finally {
    client.sqlite.close();
  }
}

export function taskDetachCmd(projectRoot: string, runId: string): void {
  const client = openSqlite(projectRoot);
  try {
    const project = ensureProject(client, projectRoot);
    const res = detachTaskRun(client, project.id, runId);
    console.log(
      `Detached run ${res.runId.slice(0, 10)} from ${res.fromTaskId.slice(0, 10)} back to ${res.restoredTaskId.slice(0, 10)}.`
    );
  } finally {
    client.sqlite.close();
  }
}

export async function taskPrivateCmd(
  projectRoot: string,
  idOrPrefix: string,
  opts: { purgeCloud?: boolean } = {}
): Promise<void> {
  const client = openSqlite(projectRoot);
  try {
    const project = ensureProject(client, projectRoot);
    const id = resolveTaskId(client, project.id, idOrPrefix);
    if (!id) {
      console.error("Task not found.");
      process.exitCode = 1;
      return;
    }
    client.sqlite.prepare(`UPDATE tasks SET is_private = 1 WHERE id = ?`).run(id);
    console.log(`Task ${id.slice(0, 10)} marked private (excluded from sync).`);

    if (opts.purgeCloud) {
      const creds = loadCredentials();
      if (!creds?.accessToken || !creds?.apiBaseUrl) {
        console.error("Session expired. Run: aiwork login");
        process.exitCode = 1;
        return;
      }
      const res = await fetch(
        `${creds.apiBaseUrl.replace(/\/$/, "")}/api/tasks/${encodeURIComponent(id)}/purge`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${creds.accessToken}` },
        }
      );
      if (res.status === 401) {
        clearCredentials();
        console.error("Session expired. Run: aiwork login");
        process.exitCode = 1;
        return;
      }
      if (!res.ok) {
        console.error(`Cloud purge failed: ${res.status} ${await res.text()}`);
        process.exitCode = 1;
        return;
      }
      console.log(`Purged cloud copy of task ${id.slice(0, 10)}.`);
    }
  } finally {
    client.sqlite.close();
  }
}

export function syncPauseResumeCmd(projectRoot: string, paused: boolean): void {
  const client = openSqlite(projectRoot);
  try {
    const project = ensureProject(client, projectRoot);
    client.sqlite
      .prepare(
        `INSERT INTO sync_state(project_id, paused) VALUES(?, ?)
         ON CONFLICT(project_id) DO UPDATE SET paused = excluded.paused`
      )
      .run(project.id, paused ? 1 : 0);
    console.log(paused ? "Sync paused." : "Sync resumed.");
  } finally {
    client.sqlite.close();
  }
}

export async function projectInfoCmd(projectRoot: string): Promise<void> {
  const creds = loadCredentials();
  const client = openSqlite(projectRoot);
  try {
    const project = ensureProject(client, projectRoot);
    const row = client.sqlite
      .prepare(`SELECT sync_level, git_remote, remote_project_id FROM projects WHERE id = ?`)
      .get(project.id) as {
        sync_level: string;
        git_remote: string | null;
        remote_project_id: string | null;
      };
    console.log(`Project: ${project.name} (${project.id})`);
    console.log(`Sync level: ${row?.sync_level ?? "metadata_only"}`);
    console.log(`Remote: ${row?.git_remote ?? "(none)"}`);

    if (creds?.accessToken && creds?.apiBaseUrl && row?.remote_project_id) {
      const res = await fetch(
        `${creds.apiBaseUrl.replace(/\/$/, "")}/api/projects/${encodeURIComponent(row.remote_project_id)}`,
        { headers: { authorization: `Bearer ${creds.accessToken}` } }
      );
      if (res.status === 401) {
        clearCredentials();
        console.error("Session expired. Run: aiwork login");
        process.exitCode = 1;
        return;
      }
      if (res.ok) {
        const d = (await res.json()) as { remotes?: Array<{ remote_normalized: string }> };
        if (d.remotes?.length) {
          console.log(`Cloud remotes: ${d.remotes.map((r) => r.remote_normalized).join(", ")}`);
        }
      }
    }
  } finally {
    client.sqlite.close();
  }
}

export async function projectLinkCmd(projectRoot: string, remoteArg?: string): Promise<void> {
  const creds = loadCredentials();
  if (!creds?.accessToken || !creds?.apiBaseUrl) {
    console.error("Session expired. Run: aiwork login");
    process.exitCode = 1;
    return;
  }
  const normalized = remoteArg
    ? normalizeGitRemote(remoteArg) ?? remoteArg.trim().toLowerCase()
    : gitNormalizedRemote(projectRoot);
  if (!normalized) {
    console.error("No git remote found. Pass a remote URL: aiwork project link <url>");
    process.exitCode = 1;
    return;
  }

  const client = openSqlite(projectRoot);
  try {
    const project = ensureProject(client, projectRoot, undefined, normalized);
    const res = await fetch(`${creds.apiBaseUrl.replace(/\/$/, "")}/api/projects/resolve`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${creds.accessToken}`,
      },
      body: JSON.stringify({
        remoteNormalized: normalized,
        name: project.name,
        rootPath: projectRoot,
        createIfMissing: true,
      }),
    });
    if (res.status === 401) {
      clearCredentials();
      console.error("Session expired. Run: aiwork login");
      process.exitCode = 1;
      return;
    }
    const d = (await res.json()) as { project?: { id: string; name: string; sync_level: string } };
    if (!res.ok || !d.project) {
      console.error("Failed to link project.");
      process.exitCode = 1;
      return;
    }
    client.sqlite
      .prepare(`UPDATE projects SET git_remote = ?, sync_level = ?, remote_project_id = ? WHERE id = ?`)
      .run(normalized, d.project.sync_level, d.project.id, project.id);
    client.sqlite
      .prepare(
        `INSERT INTO sync_state(project_id, remote_project_id) VALUES(?, ?)
         ON CONFLICT(project_id) DO UPDATE SET remote_project_id = excluded.remote_project_id`
      )
      .run(project.id, d.project.id);
    console.log(`Linked ${project.name} -> ${d.project.name} (${d.project.id}, ${d.project.sync_level})`);
  } finally {
    client.sqlite.close();
  }
}

export function currentDeviceName(): string {
  return loadCredentials()?.deviceName ?? os.hostname();
}
