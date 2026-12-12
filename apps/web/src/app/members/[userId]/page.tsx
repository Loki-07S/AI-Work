"use client";

import { useEffect, useState } from "react";
import { useParams } from "next/navigation";
import { formatExactDateTime, formatRelativeTime, initialsFor, safeAvatarUrl } from "@/lib/format";

type MemberInfo = {
  id: string;
  email: string;
  name: string | null;
  display_name: string | null;
  avatar_url: string | null;
  is_former_member: boolean;
  role: string | null;
};

type MemberTask = {
  id: string;
  project_id: string;
  project_name: string;
  sync_level: string;
  title: string;
  status: string;
  updated_at: number;
};

export default function MemberProfilePage() {
  const params = useParams<{ userId: string }>();
  const userId = params?.userId ?? "";
  const [member, setMember] = useState<MemberInfo | null>(null);
  const [tasks, setTasks] = useState<MemberTask[]>([]);
  const [statusFilter, setStatusFilter] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!userId) return;
    setLoading(true);
    fetch(`/api/members/${encodeURIComponent(userId)}/tasks`, { credentials: "include" })
      .then(async (res) => {
        if (res.status === 401) {
          window.location.href = "/login";
          return;
        }
        const d = await res.json();
        if (!res.ok) {
          setError(d.error ?? "Member not found");
          return;
        }
        setMember(d.member);
        setTasks(d.tasks ?? []);
      })
      .catch((err) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setLoading(false));
  }, [userId]);

  if (loading) {
    return <div className="mx-auto max-w-4xl px-6 py-10 text-sm text-ink/60">Loading member…</div>;
  }
  if (error || !member) {
    return (
      <div className="mx-auto max-w-4xl px-6 py-10">
        <div className="rounded-md border border-red-200 bg-red-50 p-4 text-sm text-red-800">
          {error ?? "Member not found"}
        </div>
      </div>
    );
  }

  const label = member.is_former_member
    ? "Former member"
    : member.display_name || member.name || member.email.split("@")[0] || member.email;
  const avatar = member.is_former_member ? null : safeAvatarUrl(member.avatar_url);
  const filtered = statusFilter ? tasks.filter((t) => t.status === statusFilter) : tasks;

  return (
    <>
      <a href="/team" className="back">
        ← Team
      </a>
      <div className="hd">
        <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
          {avatar ? (
            <img
              src={avatar}
              alt={label}
              style={{ width: 48, height: 48, borderRadius: "50%", objectFit: "cover", flex: "none" }}
            />
          ) : (
            <span className="av" style={{ width: 48, height: 48, fontSize: 16 }}>
              {initialsFor(label)}
            </span>
          )}
          <div>
            <h1>{label}</h1>
            <div className="sub">
              {member.is_former_member ? "Removed from company" : member.role ?? "member"}
            </div>
          </div>
        </div>
        <select
          aria-label="Filter member tasks by status"
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          className="in"
          style={{ width: "auto" }}
        >
          <option value="">All statuses</option>
          <option value="open">Open</option>
          <option value="done">Done</option>
        </select>
      </div>

      <h2>Tasks ({filtered.length})</h2>
      {filtered.length === 0 ? (
        <div className="card m">No visible tasks for this member.</div>
      ) : (
        <div className="card flush list">
          {filtered.map((t) => (
            <a key={t.id} href={`/tasks/${encodeURIComponent(t.id)}`} className="row">
              <div className="t">
                <b>{t.title}</b>
                <div className="m">
                  {t.project_name} · {t.sync_level}
                </div>
              </div>
              <span className={t.status === "done" ? "chip done" : "chip open"}>{t.status}</span>
              <span className="m" title={formatExactDateTime(t.updated_at)}>
                {formatRelativeTime(t.updated_at)}
              </span>
            </a>
          ))}
        </div>
      )}
    </>
  );
}
