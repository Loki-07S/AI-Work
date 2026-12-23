"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { can, type Role } from "@aiwork/authz";
import {
  agentChipClass,
  agentLabel,
  displayEventLabel,
  formatExactDateTime,
  formatRelativeTime,
  initialsFor,
  safeAvatarUrl,
} from "@/lib/format";

type ProjectDetail = {
  id: string;
  name: string;
  git_remote: string | null;
  sync_level: "local_only" | "metadata_only" | "full";
  default_branch: string | null;
  archived_at: number | null;
};

type RemoteRow = { id: string; remote_normalized: string; created_at: number };

type TaskItem = {
  id: string;
  title: string;
  status: string;
  author_label: string;
  author_avatar_url: string | null;
  is_former_member: boolean;
  primary_agent: string | null;
  agents?: string[];
  git_branch: string | null;
  contributor_count: number;
  updated_at: number;
};

type ActivityItem = {
  id: string;
  task_id: string;
  task_title: string;
  type: string;
  ts: number;
  summary: string | null;
  author_label: string;
};

type FileEventRow = {
  id: string;
  task_id: string;
  task_title: string;
  ts: number;
  type: string;
  payload_json: string;
  author_label: string;
};

export default function ProjectPage() {
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const projectId = params?.id ?? "";

  const [tab, setTab] = useState<"tasks" | "activity" | "files" | "settings">("tasks");
  const [myRole, setMyRole] = useState<Role>("member");
  const [project, setProject] = useState<ProjectDetail | null>(null);
  const [remotes, setRemotes] = useState<RemoteRow[]>([]);
  const [members, setMembers] = useState<Array<{ user_id: string; email: string; display_name?: string | null; name?: string | null }>>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  // Tasks tab state
  const [tasks, setTasks] = useState<TaskItem[]>([]);
  const [tasksHasMore, setTasksHasMore] = useState(false);
  const [tasksCursor, setTasksCursor] = useState<string | null>(null);
  const [mineOnly, setMineOnly] = useState(false);
  const [filterMember, setFilterMember] = useState("");
  const [filterAgent, setFilterAgent] = useState("");
  const [filterStatus, setFilterStatus] = useState("");
  const [filterBranch, setFilterBranch] = useState("");
  const [filterFrom, setFilterFrom] = useState("");
  const [filterTo, setFilterTo] = useState("");
  const [searchQ, setSearchQ] = useState("");
  const [searchHits, setSearchHits] = useState<Array<{ id: string; task_id: string; task_title: string; type: string; ts: number; summary: string | null; author_label: string }> | null>(null);

  // Activity tab state
  const [activity, setActivity] = useState<ActivityItem[]>([]);
  const [actCursor, setActCursor] = useState<number | null>(null);
  const [actHasMore, setActHasMore] = useState(false);

  // Files tab state
  const [fileEvents, setFileEvents] = useState<FileEventRow[]>([]);
  const [fileSearch, setFileSearch] = useState("");
  const [selectedFile, setSelectedFile] = useState<string | null>(null);

  // Settings tab state
  const [nameDraft, setNameDraft] = useState("");
  const [newRemote, setNewRemote] = useState("");
  const [pendingSyncLevel, setPendingSyncLevel] = useState<"local_only" | "metadata_only" | "full" | null>(null);
  const [purgeOnLower, setPurgeOnLower] = useState(true);
  const [deleteConfirm, setDeleteConfirm] = useState("");
  const [settingsMsg, setSettingsMsg] = useState<string | null>(null);

  const loadMeta = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [meRes, projRes, memRes] = await Promise.all([
        fetch("/api/auth/me", { credentials: "include" }),
        fetch(`/api/projects/${encodeURIComponent(projectId)}`, { credentials: "include" }),
        fetch("/api/members", { credentials: "include" }),
      ]);
      if (meRes.status === 401 || projRes.status === 401) {
        window.location.href = "/login";
        return;
      }
      const meData = await meRes.json();
      setMyRole((meData.activeOrg?.role ?? "member") as Role);
      const projData = await projRes.json();
      if (!projRes.ok) {
        setError(projData.error ?? "Project not found");
        return;
      }
      setProject(projData.project);
      setNameDraft(projData.project.name);
      setRemotes(projData.remotes ?? []);
      if (memRes.ok) {
        const mData = await memRes.json();
        setMembers(mData.members ?? []);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  const loadTasks = useCallback(
    async (cursor?: string | null) => {
      const sp = new URLSearchParams();
      if (mineOnly) sp.set("mine", "1");
      else if (filterMember) sp.set("userId", filterMember);
      if (filterAgent) sp.set("agent", filterAgent);
      if (filterStatus) sp.set("status", filterStatus);
      if (filterBranch.trim()) sp.set("branch", filterBranch.trim());
      if (filterFrom) sp.set("from", String(new Date(filterFrom).getTime()));
      if (filterTo) sp.set("to", String(new Date(filterTo).getTime() + 86_399_999));
      if (cursor) sp.set("cursor", cursor);

      const res = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/tasks?${sp.toString()}`,
        { credentials: "include" }
      );
      if (!res.ok) return;
      const data = await res.json();
      if (cursor) {
        setTasks((prev) => {
          const seen = new Set(prev.map((t) => t.id));
          return [...prev, ...(data.items ?? []).filter((t: TaskItem) => !seen.has(t.id))];
        });
      } else {
        setTasks(data.items ?? []);
      }
      setTasksCursor(data.nextCursor ?? null);
      setTasksHasMore(Boolean(data.hasMore));
    },
    [projectId, mineOnly, filterMember, filterAgent, filterStatus, filterBranch, filterFrom, filterTo]
  );

  const loadActivity = useCallback(
    async (cursor?: number | null) => {
      const sp = new URLSearchParams();
      if (cursor != null) sp.set("cursor", String(cursor));
      const res = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/activity?${sp.toString()}`,
        { credentials: "include" }
      );
      if (!res.ok) return;
      const data = await res.json();
      if (cursor != null) {
        setActivity((prev) => [...prev, ...(data.items ?? [])]);
      } else {
        setActivity(data.items ?? []);
      }
      setActCursor(data.nextCursor ?? null);
      setActHasMore(Boolean(data.hasMore));
    },
    [projectId]
  );

  const loadFiles = useCallback(async () => {
    const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/files`, {
      credentials: "include",
    });
    if (!res.ok) return;
    const data = await res.json();
    setFileEvents(data.files ?? []);
  }, [projectId]);

  useEffect(() => {
    if (projectId) void loadMeta();
  }, [projectId, loadMeta]);

  useEffect(() => {
    if (projectId && tab === "tasks") void loadTasks(null);
    if (projectId && tab === "activity") void loadActivity(null);
    if (projectId && tab === "files") void loadFiles();
  }, [projectId, tab, loadTasks, loadActivity, loadFiles]);

  async function runScopedSearch(e: React.FormEvent) {
    e.preventDefault();
    if (!searchQ.trim()) {
      setSearchHits(null);
      return;
    }
    const res = await fetch(
      `/api/search?projectId=${encodeURIComponent(projectId)}&q=${encodeURIComponent(searchQ.trim())}`,
      { credentials: "include" }
    );
    if (res.ok) {
      const d = await res.json();
      setSearchHits(d.results ?? []);
    }
  }

  const fileList = useMemo(() => {
    const map = new Map<string, FileEventRow[]>();
    for (const ev of fileEvents) {
      let filePath = "";
      try {
        const p = JSON.parse(ev.payload_json) as { path?: string; file?: string };
        filePath = p.path ?? p.file ?? "";
      } catch {
        /* ignore */
      }
      if (!filePath) continue;
      if (fileSearch.trim() && !filePath.toLowerCase().includes(fileSearch.trim().toLowerCase())) {
        continue;
      }
      const arr = map.get(filePath) ?? [];
      arr.push(ev);
      map.set(filePath, arr);
    }
    return [...map.entries()];
  }, [fileEvents, fileSearch]);

  async function saveName(e: React.FormEvent) {
    e.preventDefault();
    setSettingsMsg(null);
    const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ name: nameDraft }),
    });
    if (res.ok) {
      setSettingsMsg("Project updated.");
      await loadMeta();
    }
  }

  async function confirmSyncLevel() {
    if (!pendingSyncLevel) return;
    const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      credentials: "include",
      body: JSON.stringify({
        syncLevel: pendingSyncLevel,
        purgeExcluded: purgeOnLower,
      }),
    });
    if (res.ok) {
      setPendingSyncLevel(null);
      setSettingsMsg("Sync level updated.");
      await loadMeta();
    }
  }

  async function addRemote(e: React.FormEvent) {
    e.preventDefault();
    if (!newRemote.trim()) return;
    const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/remotes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ remoteNormalized: newRemote.trim() }),
    });
    if (res.ok) {
      setNewRemote("");
      await loadMeta();
    }
  }

  async function removeRemote(remoteId: string) {
    const res = await fetch(
      `/api/projects/${encodeURIComponent(projectId)}/remotes/${encodeURIComponent(remoteId)}`,
      { method: "DELETE", credentials: "include" }
    );
    if (res.ok) await loadMeta();
  }

  async function toggleArchive() {
    if (!project) return;
    const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ archived: !project.archived_at }),
    });
    if (res.ok) await loadMeta();
  }

  async function deleteProject() {
    if (!project || deleteConfirm !== project.name) return;
    const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}`, {
      method: "DELETE",
      credentials: "include",
    });
    if (res.ok) router.push("/team");
  }

  if (loading) {
    return <div className="m" style={{ padding: "32px 0" }}>Loading project…</div>;
  }
  if (error || !project) {
    return (
      <div className="card" style={{ borderColor: "#fecaca", background: "#fef2f2", color: "#991b1b" }}>
        {error ?? "Project not found"}
      </div>
    );
  }

  const isAdmin = can(myRole, "project:update");

  return (
    <>
      <a href="/team" className="back">
        ← Team
      </a>
      <div className="hd">
        <div>
          <h1>{project.name}</h1>
          <div className="mono m" style={{ marginTop: 6 }}>
            {project.git_remote ?? "No remote"} ·{" "}
            <span className="chip">sync: {project.sync_level.replace("_", " ")}</span>
            {project.archived_at ? <span className="chip err" style={{ marginLeft: 6 }}>ARCHIVED</span> : null}
          </div>
        </div>
      </div>

      <div role="tablist" aria-label="Project sections" className="tabs">
        {(["tasks", "activity", "files", "settings"] as const).map((t) => (
          <button
            key={t}
            role="tab"
            aria-selected={tab === t}
            type="button"
            onClick={() => setTab(t)}
            className={tab === t ? "on" : ""}
            style={{ textTransform: "capitalize" }}
          >
            {t}
          </button>
        ))}
      </div>

      {tab === "tasks" && (
        <div>
          <div className="bar">
            <button
              type="button"
              onClick={() => setMineOnly(false)}
              className={!mineOnly ? "btn dark" : "btn"}
            >
              Team tasks
            </button>
            <button
              type="button"
              onClick={() => setMineOnly(true)}
              className={mineOnly ? "btn dark" : "btn"}
            >
              My tasks
            </button>
            <select
              aria-label="Filter by member"
              disabled={mineOnly}
              value={filterMember}
              onChange={(e) => setFilterMember(e.target.value)}
              className="in"
            >
              <option value="">All members</option>
              {members.map((m) => (
                <option key={m.user_id} value={m.user_id}>
                  {m.display_name || m.name || m.email}
                </option>
              ))}
            </select>
            <select
              aria-label="Filter by agent"
              value={filterAgent}
              onChange={(e) => setFilterAgent(e.target.value)}
              className="in"
            >
              <option value="">All agents</option>
              <option value="cursor">Cursor</option>
              <option value="claude_code">Claude Code</option>
              <option value="antigravity">Antigravity</option>
            </select>
            <select
              aria-label="Filter by status"
              value={filterStatus}
              onChange={(e) => setFilterStatus(e.target.value)}
              className="in"
            >
              <option value="">All statuses</option>
              <option value="open">Open</option>
              <option value="done">Done</option>
            </select>
            <input
              aria-label="Filter by branch"
              type="text"
              value={filterBranch}
              onChange={(e) => setFilterBranch(e.target.value)}
              placeholder="Branch…"
              className="in"
            />
            <input
              aria-label="From date"
              type="date"
              value={filterFrom}
              onChange={(e) => setFilterFrom(e.target.value)}
              className="in"
            />
            <input
              aria-label="To date"
              type="date"
              value={filterTo}
              onChange={(e) => setFilterTo(e.target.value)}
              className="in"
            />
            <form onSubmit={runScopedSearch} style={{ display: "flex", gap: 8, marginLeft: "auto" }}>
              <input
                aria-label="Search within project"
                type="search"
                value={searchQ}
                onChange={(e) => setSearchQ(e.target.value)}
                placeholder="Search tasks…"
                className="in"
                style={{ minWidth: 200 }}
              />
              <button type="submit" className="btn pri">
                Search
              </button>
            </form>
          </div>

          {searchHits && (
            <div className="card" style={{ marginBottom: 16 }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 10 }}>
                <h2 style={{ margin: 0 }}>Search results ({searchHits.length})</h2>
                <button
                  type="button"
                  onClick={() => setSearchHits(null)}
                  className="btn"
                  style={{ padding: "4px 10px", fontSize: 12 }}
                >
                  Clear search
                </button>
              </div>
              {searchHits.length === 0 ? (
                <div className="m">No matching results.</div>
              ) : (
                <div className="list">
                  {searchHits.map((h) => (
                    <a key={h.id} href={`/tasks/${encodeURIComponent(h.task_id)}`} className="row">
                      <div className="t">
                        <b>{h.task_title}</b>
                        <div className="m">
                          {displayEventLabel(h.type)} · {h.author_label}
                          {project.sync_level === "full"
                            ? h.summary ? ` — ${h.summary}` : ""
                            : " — Not shared by this project's settings"}
                        </div>
                      </div>
                    </a>
                  ))}
                </div>
              )}
            </div>
          )}

          {tasks.length === 0 ? (
            <div className="card m">No tasks match the current filters.</div>
          ) : (
            <div className="card flush list">
              {tasks.map((t) => {
                const avatar = safeAvatarUrl(t.author_avatar_url);
                return (
                  <a
                    key={t.id}
                    href={`/tasks/${encodeURIComponent(t.id)}`}
                    className="row"
                  >
                    {avatar ? (
                      <img
                        src={avatar}
                        alt={t.author_label}
                        style={{ width: 30, height: 30, borderRadius: "50%", objectFit: "cover", flex: "none" }}
                      />
                    ) : (
                      <span className="av">{initialsFor(t.author_label)}</span>
                    )}
                    <div className="t">
                      <b style={{ display: "block", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={t.title}>
                        {t.title}
                      </b>
                      <div className="m">
                        {t.author_label}
                        {t.git_branch ? ` · ${t.git_branch}` : ""} · {t.contributor_count} contributor
                        {t.contributor_count === 1 ? "" : "s"}
                      </div>
                    </div>
                    {(() => {
                      const list =
                        Array.isArray(t.agents) && t.agents.length > 0
                          ? t.agents
                          : t.primary_agent
                            ? [t.primary_agent]
                            : [];
                      return list.map((ag) => (
                        <span key={ag} className={agentChipClass(ag)}>
                          {agentLabel(ag)}
                        </span>
                      ));
                    })()}
                    <span className={t.status === "done" ? "chip done" : "chip open"}>{t.status}</span>
                    <span className="m" style={{ whiteSpace: "nowrap" }} title={formatExactDateTime(t.updated_at)}>
                      {formatRelativeTime(t.updated_at)}
                    </span>
                  </a>
                );
              })}
            </div>
          )}

          {tasksHasMore && (
            <button
              type="button"
              onClick={() => void loadTasks(tasksCursor)}
              className="btn full"
              style={{ marginTop: 14 }}
            >
              Load more tasks
            </button>
          )}
        </div>
      )}

      {tab === "activity" && (
        <div>
          {activity.length === 0 ? (
            <div className="card m">No activity yet.</div>
          ) : (
            <div className="card flush list">
              {activity.map((ev) => (
                <a key={ev.id} href={`/tasks/${encodeURIComponent(ev.task_id)}`} className="row">
                  <span className="av">{initialsFor(ev.author_label)}</span>
                  <div className="t">
                    <b>{ev.task_title}</b>
                    <div className="m">{ev.author_label}</div>
                  </div>
                  <span className="chip">{displayEventLabel(ev.type)}</span>
                  <span className="m" style={{ whiteSpace: "nowrap" }} title={formatExactDateTime(ev.ts)}>
                    {formatRelativeTime(ev.ts)}
                  </span>
                </a>
              ))}
            </div>
          )}
          {actHasMore && (
            <button
              type="button"
              onClick={() => void loadActivity(actCursor)}
              className="btn full"
              style={{ marginTop: 14 }}
            >
              Load more activity
            </button>
          )}
        </div>
      )}

      {tab === "files" && (
        <div className="grid g2" style={{ gridTemplateColumns: "1fr 1.4fr" }}>
          <div>
            <input
              aria-label="Filter files"
              type="search"
              value={fileSearch}
              onChange={(e) => setFileSearch(e.target.value)}
              placeholder="Filter file paths…"
              className="in"
              style={{ marginBottom: 12 }}
            />
            {fileList.length === 0 ? (
              <div className="card m">No file events found.</div>
            ) : (
              <div className="card flush list" style={{ maxHeight: 520, overflowY: "auto" }}>
                {fileList.map(([fp, rows]) => (
                  <button
                    key={fp}
                    type="button"
                    onClick={() => setSelectedFile(fp)}
                    className="row"
                    style={{
                      width: "100%",
                      textAlign: "left",
                      background: selectedFile === fp ? "rgba(13, 148, 136, 0.08)" : "transparent",
                      borderLeft: 0,
                      borderRight: 0,
                      borderBottom: 0,
                      cursor: "pointer",
                      fontFamily: "var(--font-mono), monospace",
                      fontSize: 12,
                    }}
                  >
                    <span className="t" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {fp}
                    </span>
                    <span className="chip">{rows.length}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
          <div>
            <div className="card">
              {selectedFile ? (
                <>
                  <h2 className="mono" style={{ textTransform: "none", wordBreak: "break-all" }}>
                    {selectedFile}
                  </h2>
                  <div className="list">
                    {(fileList.find(([fp]) => fp === selectedFile)?.[1] ?? []).map((ev) => (
                      <a key={ev.id} href={`/tasks/${encodeURIComponent(ev.task_id)}`} className="row">
                        <div className="t">
                          <b>{ev.task_title}</b>
                          <div className="m">
                            {ev.type} by {ev.author_label}
                          </div>
                        </div>
                        <span className="m" title={formatExactDateTime(ev.ts)}>
                          {formatRelativeTime(ev.ts)}
                        </span>
                      </a>
                    ))}
                  </div>
                </>
              ) : (
                <div className="m">Select a file to inspect its history.</div>
              )}
            </div>
          </div>
        </div>
      )}

      {tab === "settings" && (
        <div style={{ maxWidth: 680, display: "flex", flexDirection: "column", gap: 16 }}>
          {settingsMsg && (
            <div className="card" style={{ borderColor: "#bbf7d0", background: "#f0fdf4", color: "#166534" }}>
              {settingsMsg}
            </div>
          )}

          <form onSubmit={saveName} className="card">
            <h2>Project name</h2>
            <div className="bar" style={{ marginBottom: 0 }}>
              <input
                aria-label="Project name"
                disabled={!isAdmin}
                value={nameDraft}
                onChange={(e) => setNameDraft(e.target.value)}
                className="in"
                style={{ flex: 1 }}
              />
              {isAdmin && (
                <button type="submit" className="btn pri">
                  Save
                </button>
              )}
            </div>
          </form>

          <div className="card">
            <h2>Sync level</h2>
            <p className="m" style={{ marginBottom: 12 }}>
              Current: <span className="mono">{project.sync_level}</span>.{" "}
              {!isAdmin && "(Only owners and admins can change sync level.)"}
            </p>
            <div className="bar" style={{ marginBottom: 0 }}>
              {(["local_only", "metadata_only", "full"] as const).map((lvl) => (
                <button
                  key={lvl}
                  type="button"
                  disabled={!isAdmin || project.sync_level === lvl}
                  onClick={() => setPendingSyncLevel(lvl)}
                  className={project.sync_level === lvl ? "btn dark mono" : "btn mono"}
                >
                  {lvl}
                </button>
              ))}
            </div>
            {pendingSyncLevel && (
              <div className="card" style={{ marginTop: 14, borderColor: "#fcd34d", background: "#fffbeb" }}>
                <b style={{ display: "block", marginBottom: 6 }}>
                  Change sync level from {project.sync_level} to {pendingSyncLevel}?
                </b>
                <p className="m" style={{ marginBottom: 10 }}>
                  {pendingSyncLevel === "local_only"
                    ? "Nothing will sync to the cloud."
                    : pendingSyncLevel === "metadata_only"
                      ? "Prompts, responses, commands, outputs, and diffs will no longer be shared."
                      : "Redacted prompts, commands, outputs, and bounded diffs will be shared."}
                </p>
                {pendingSyncLevel !== "full" && (
                  <label style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 10, fontSize: 13 }}>
                    <input
                      type="checkbox"
                      checked={purgeOnLower}
                      onChange={(e) => setPurgeOnLower(e.target.checked)}
                    />
                    <span>Purge now-excluded fields already in the cloud</span>
                  </label>
                )}
                <div style={{ display: "flex", gap: 8 }}>
                  <button type="button" onClick={() => void confirmSyncLevel()} className="btn pri">
                    Confirm
                  </button>
                  <button type="button" onClick={() => setPendingSyncLevel(null)} className="btn">
                    Cancel
                  </button>
                </div>
              </div>
            )}
          </div>

          <div className="card">
            <h2>Remote aliases</h2>
            <div className="list" style={{ marginBottom: 12 }}>
              {remotes.map((r) => (
                <div key={r.id} className="row" style={{ padding: "8px 0" }}>
                  <span className="t mono">{r.remote_normalized}</span>
                  {isAdmin && (
                    <button
                      type="button"
                      onClick={() => void removeRemote(r.id)}
                      className="btn"
                      style={{ color: "#b91c1c" }}
                    >
                      Remove
                    </button>
                  )}
                </div>
              ))}
            </div>
            {isAdmin && (
              <form onSubmit={addRemote} className="bar" style={{ marginBottom: 0 }}>
                <input
                  aria-label="Add remote alias"
                  value={newRemote}
                  onChange={(e) => setNewRemote(e.target.value)}
                  placeholder="github.com/org/fork"
                  className="in mono"
                  style={{ flex: 1 }}
                />
                <button type="submit" className="btn">
                  Add remote
                </button>
              </form>
            )}
          </div>

          {isAdmin && (
            <div className="card" style={{ borderColor: "#fecaca" }}>
              <h2 style={{ color: "#b91c1c" }}>Danger zone</h2>
              <button
                type="button"
                onClick={() => void toggleArchive()}
                className="btn"
                style={{ marginBottom: 14 }}
              >
                {project.archived_at ? "Unarchive project" : "Archive project"}
              </button>
              <div style={{ borderTop: "1px solid var(--ln)", paddingTop: 12 }}>
                <p className="m" style={{ marginBottom: 8 }}>
                  Type <b className="mono">{project.name}</b> to delete this project permanently:
                </p>
                <div className="bar" style={{ marginBottom: 0 }}>
                  <input
                    aria-label="Confirm project name for deletion"
                    value={deleteConfirm}
                    onChange={(e) => setDeleteConfirm(e.target.value)}
                    className="in"
                    style={{ flex: 1 }}
                  />
                  <button
                    type="button"
                    disabled={deleteConfirm !== project.name}
                    onClick={() => void deleteProject()}
                    className="btn"
                    style={{ background: "#b91c1c", borderColor: "#b91c1c", color: "#fff" }}
                  >
                    Delete project
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </>
  );
}
