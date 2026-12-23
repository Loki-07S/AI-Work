"use client";

import { useCallback, useEffect, useState } from "react";
import { can, type Role } from "@aiwork/authz";
import {
  agentLabel,
  displayEventLabel,
  formatExactDateTime,
  formatRelativeTime,
  initialsFor,
  safeAvatarUrl,
} from "@/lib/format";

type TeamProject = {
  id: string;
  name: string;
  sync_level: string;
  git_remote: string | null;
  updated_at: number;
  task_count: number;
  active_members: number;
};

type TeamMember = {
  user_id: string;
  role: Role;
  email: string;
  name: string | null;
  display_name: string | null;
  avatar_url: string | null;
  last_active_at: number | null;
  task_count: number;
};

type ActivityRow = {
  id: string;
  project_id: string;
  project_name: string;
  task_id: string;
  task_title: string;
  type: string;
  ts: number;
  agent: string;
  summary: string | null;
  author_label: string;
};

const AVATAR_COLORS = ["#7c3aed", "#c2410c", "#0d9488", "#2563eb", "#be185d"];

function avatarColor(key: string): string {
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  return AVATAR_COLORS[h % AVATAR_COLORS.length];
}

function eventChipClass(type: string): string {
  switch (type) {
    case "USER_PROMPT":
      return "chip prm";
    case "FILE_EDIT":
    case "FILE_READ":
    case "DECISION":
      return "chip edt";
    case "TEST":
      return "chip tst";
    case "SHELL_CMD":
    case "COMMAND":
      return "chip cmd";
    case "CHECKPOINT":
    case "STOP":
      return "chip done";
    default:
      return "chip";
  }
}

export default function TeamHomePage() {
  const [myRole, setMyRole] = useState<Role>("member");
  const [projects, setProjects] = useState<TeamProject[]>([]);
  const [members, setMembers] = useState<TeamMember[]>([]);
  const [activity, setActivity] = useState<ActivityRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [meRes, teamRes] = await Promise.all([
        fetch("/api/auth/me", { credentials: "include", cache: "no-store" }),
        fetch("/api/team", { credentials: "include", cache: "no-store" }),
      ]);
      if (meRes.status === 401 || teamRes.status === 401) {
        window.location.href = "/login";
        return;
      }
      const meData = await meRes.json();
      if (
        teamRes.status === 403 &&
        String((await teamRes.clone().json()).error ?? "").includes("organization")
      ) {
        window.location.href = "/onboarding";
        return;
      }
      const teamData = await teamRes.json();
      if (!teamRes.ok) {
        setError(teamData.error ?? "Failed to load team workspace");
        return;
      }
      setMyRole((meData.activeOrg?.role ?? "member") as Role);
      setProjects(teamData.projects ?? []);
      setMembers(teamData.members ?? []);
      setActivity(teamData.recentActivity ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const totalOpenTasks = projects.reduce((sum, p) => sum + Number(p.task_count || 0), 0);
  const weekAgo = Date.now() - 7 * 86_400_000;
  const activeMembers7d = members.filter(
    (m) => m.last_active_at != null && m.last_active_at >= weekAgo
  ).length;

  return (
    <>
      <div className="hd">
        <div>
          <h1>Team workspace</h1>
          <div className="sub">Shared repositories, agent activity and active members.</div>
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <button type="button" onClick={() => void load()} className="btn">
            Refresh
          </button>
          {can(myRole, "invite:member") && (
            <a href="/settings/members" className="btn pri">
              Invite member
            </a>
          )}
        </div>
      </div>

      {error && (
        <div className="card" style={{ borderColor: "#fecaca", background: "#fef2f2", color: "#991b1b", marginBottom: 18 }}>
          {error}
        </div>
      )}

      {loading ? (
        <div className="m" style={{ padding: "32px 0" }}>
          Loading team workspace…
        </div>
      ) : (
        <>
          <div className="grid g3">
            <div className="card stat">
              <b>{totalOpenTasks}</b>
              <span>Open tasks</span>
            </div>
            <div className="card stat">
              <b>{activeMembers7d}</b>
              <span>Active members (7 days)</span>
            </div>
            <div className="card stat">
              <b>{projects.length}</b>
              <span>Shared projects</span>
            </div>
          </div>

          <h2>Projects ({projects.length})</h2>
          {projects.length === 0 ? (
            <div className="card" style={{ marginBottom: 22 }}>
              <span className="m">
                No shared projects yet. Run <code className="mono">aiwork init</code> in a git repo to connect one.
              </span>
            </div>
          ) : (
            <div className="grid g3">
              {projects.map((p) => (
                <a
                  key={p.id}
                  href={`/projects/${encodeURIComponent(p.id)}`}
                  className="card"
                  style={{ display: "block" }}
                >
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                    <b style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={p.name}>
                      {p.name}
                    </b>
                    <span className="chip">{p.sync_level.replace("_", " ")}</span>
                  </div>
                  <div
                    className="mono m"
                    style={{
                      margin: "6px 0",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {p.git_remote || "no remote linked"}
                  </div>
                  <div className="m" title={formatExactDateTime(p.updated_at)}>
                    {p.task_count} open · {p.active_members} active · {formatRelativeTime(p.updated_at)}
                  </div>
                </a>
              ))}
            </div>
          )}

          <div className="grid g2" style={{ gridTemplateColumns: "minmax(0, 1.6fr) minmax(0, 1fr)" }}>
            <div>
              <h2>Recent activity</h2>
              {activity.length === 0 ? (
                <div className="card m">No recent activity.</div>
              ) : (
                <div className="card flush list">
                  {activity.map((ev) => (
                    <a
                      key={ev.id}
                      href={`/tasks/${encodeURIComponent(ev.task_id)}`}
                      className="row"
                    >
                      <span className="av" style={{ background: avatarColor(ev.author_label) }}>
                        {initialsFor(ev.author_label)}
                      </span>
                      <div className="t">
                        <div style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          <b>{ev.author_label}</b> on <b>{ev.task_title}</b>
                        </div>
                        <div className="m" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {ev.project_name} · {agentLabel(ev.agent)}
                          {ev.summary ? ` — ${ev.summary}` : ""}
                        </div>
                      </div>
                      <span className={eventChipClass(ev.type)}>{displayEventLabel(ev.type)}</span>
                      <span className="m" style={{ whiteSpace: "nowrap" }} title={formatExactDateTime(ev.ts)}>
                        {formatRelativeTime(ev.ts)}
                      </span>
                    </a>
                  ))}
                </div>
              )}
            </div>

            <div>
              <h2>Members ({members.length})</h2>
              <div className="card flush list">
                {members.map((m) => {
                  const display = m.display_name || m.name || m.email.split("@")[0] || m.email;
                  const avatar = safeAvatarUrl(m.avatar_url);
                  return (
                    <a
                      key={m.user_id}
                      href={`/members/${encodeURIComponent(m.user_id)}`}
                      className="row"
                    >
                      {avatar ? (
                        <img
                          src={avatar}
                          alt={display}
                          style={{ width: 30, height: 30, borderRadius: "50%", objectFit: "cover", flex: "none" }}
                        />
                      ) : (
                        <span className="av" style={{ background: avatarColor(display) }}>
                          {initialsFor(display)}
                        </span>
                      )}
                      <div className="t">
                        <b style={{ display: "block", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {display}
                        </b>
                        <div className="m">
                          {m.role} · {m.task_count} task{m.task_count === 1 ? "" : "s"}
                        </div>
                      </div>
                      <span className="m" style={{ whiteSpace: "nowrap" }} title={formatExactDateTime(m.last_active_at)}>
                        {formatRelativeTime(m.last_active_at)}
                      </span>
                    </a>
                  );
                })}
              </div>
            </div>
          </div>
        </>
      )}
    </>
  );
}
