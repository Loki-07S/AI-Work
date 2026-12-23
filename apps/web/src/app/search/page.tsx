"use client";

import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "next/navigation";
import { agentLabel, displayEventLabel, formatExactDateTime, formatRelativeTime } from "@/lib/format";

type SearchHit = {
  id: string;
  project_id: string;
  project_name: string;
  sync_level: string;
  task_id: string;
  task_title: string;
  type: string;
  ts: number;
  agent: string;
  git_branch: string | null;
  summary: string | null;
  author_label: string;
};

function SearchContent() {
  const sp = useSearchParams();
  const [q, setQ] = useState(sp.get("q") ?? "");
  const [projectId, setProjectId] = useState(sp.get("projectId") ?? "");
  const [agent, setAgent] = useState("");
  const [branch, setBranch] = useState("");
  const [file, setFile] = useState("");
  const [type, setType] = useState("");
  const [projects, setProjects] = useState<Array<{ id: string; name: string }>>([]);
  const [results, setResults] = useState<SearchHit[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const runSearch = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams();
      if (q.trim()) params.set("q", q.trim());
      if (projectId) params.set("projectId", projectId);
      if (agent) params.set("agent", agent);
      if (branch.trim()) params.set("branch", branch.trim());
      if (file.trim()) params.set("file", file.trim());
      if (type) params.set("type", type);

      const res = await fetch(`/api/search?${params.toString()}`, { credentials: "include" });
      if (res.status === 401) {
        window.location.href = "/login";
        return;
      }
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? "Search failed");
        return;
      }
      setResults(data.results ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [q, projectId, agent, branch, file, type]);

  useEffect(() => {
    fetch("/api/projects", { credentials: "include" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (d?.projects) setProjects(d.projects);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    void runSearch();
  }, [runSearch]);

  const grouped = useMemo(() => {
    const map = new Map<
      string,
      { taskId: string; taskTitle: string; projectName: string; syncLevel: string; hits: SearchHit[] }
    >();
    for (const r of results) {
      const g = map.get(r.task_id) ?? {
        taskId: r.task_id,
        taskTitle: r.task_title,
        projectName: r.project_name,
        syncLevel: r.sync_level,
        hits: [],
      };
      g.hits.push(r);
      map.set(r.task_id, g);
    }
    return [...map.values()];
  }, [results]);

  return (
    <>
      <div className="hd">
        <div>
          <h1>Search</h1>
          <div className="sub">Find what your agents did, across projects, members and agents.</div>
        </div>
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          void runSearch();
        }}
      >
        <input
          aria-label="Search query"
          type="search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search prompts, file edits, commands, decisions…"
          className="in"
          style={{ fontSize: 16, padding: "14px 16px", marginBottom: 12 }}
        />

        <div className="bar">
          <select
            aria-label="Filter by project"
            value={projectId}
            onChange={(e) => setProjectId(e.target.value)}
            className="in"
          >
            <option value="">All projects</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <select
            aria-label="Filter by agent"
            value={agent}
            onChange={(e) => setAgent(e.target.value)}
            className="in"
          >
            <option value="">All agents</option>
            <option value="cursor">Cursor</option>
            <option value="claude_code">Claude Code</option>
            <option value="antigravity">Antigravity</option>
          </select>
          <select
            aria-label="Filter by event type"
            value={type}
            onChange={(e) => setType(e.target.value)}
            className="in"
          >
            <option value="">All event types</option>
            <option value="USER_PROMPT">Prompt</option>
            <option value="FILE_EDIT">File edit</option>
            <option value="SHELL_CMD">Command</option>
            <option value="TEST">Test</option>
            <option value="DECISION">Decision</option>
          </select>
          <input
            aria-label="Filter by branch"
            type="text"
            value={branch}
            onChange={(e) => setBranch(e.target.value)}
            placeholder="Branch…"
            className="in"
          />
          <input
            aria-label="Filter by file"
            type="text"
            value={file}
            onChange={(e) => setFile(e.target.value)}
            placeholder="File path…"
            className="in"
          />
          <button type="submit" className="btn pri">
            Search
          </button>
        </div>
      </form>

      {error && (
        <div className="card" style={{ borderColor: "#fecaca", background: "#fef2f2", color: "#991b1b", marginBottom: 16 }}>
          {error}
        </div>
      )}

      {loading ? (
        <div className="m">Searching…</div>
      ) : grouped.length === 0 ? (
        <div className="card m">No matching results.</div>
      ) : (
        <div className="card flush list">
          {grouped.map((g) => {
            const first = g.hits[0];
            const isHidden =
              g.syncLevel !== "full" &&
              first &&
              ["USER_PROMPT", "RESPONSE", "THOUGHT", "SHELL_CMD", "COMMAND"].includes(first.type);
            return (
              <a
                key={g.taskId}
                href={`/tasks/${encodeURIComponent(g.taskId)}`}
                className="row"
              >
                <div className="t">
                  <b>{g.taskTitle}</b>
                  {isHidden ? (
                    <div className="lock" style={{ marginTop: 6 }}>
                      Content not shared by this project’s settings
                    </div>
                  ) : (
                    first?.summary && <div className="m">{first.summary}</div>
                  )}
                  <div className="m" style={{ marginTop: 4 }}>
                    {first.author_label} · {agentLabel(first.agent)} ·{" "}
                    {g.projectName}
                    {first.git_branch ? ` · ${first.git_branch}` : ""} ·{" "}
                    <span title={formatExactDateTime(first.ts)}>{formatRelativeTime(first.ts)}</span>
                    {g.hits.length > 1 ? ` · ${g.hits.length} matching events` : ""}
                  </div>
                </div>
                <span className="chip">{displayEventLabel(first.type)}</span>
              </a>
            );
          })}
        </div>
      )}
    </>
  );
}

export default function SearchPage() {
  return (
    <Suspense fallback={<div className="m">Loading search…</div>}>
      <SearchContent />
    </Suspense>
  );
}
