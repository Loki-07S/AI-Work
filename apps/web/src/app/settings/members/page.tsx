"use client";

import { useCallback, useEffect, useState } from "react";
import { can, type Role } from "@aiwork/authz";

type MemberRow = {
  user_id: string;
  email: string;
  name: string | null;
  role: Role;
  created_at: number;
};

type InviteRow = {
  id: string;
  email: string;
  role: Role;
  expires_at: number;
  created_at: number;
};

export default function MembersSettingsPage() {
  const [myRole, setMyRole] = useState<Role>("member");
  const [myUserId, setMyUserId] = useState<string>("");
  const [members, setMembers] = useState<MemberRow[]>([]);
  const [invites, setInvites] = useState<InviteRow[]>([]);
  const [email, setEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<"member" | "admin">("member");
  const [msg, setMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    const meRes = await fetch("/api/auth/me", { credentials: "include" });
    if (meRes.status === 401) {
      window.location.href = "/login";
      return;
    }
    const meData = await meRes.json();
    const role = (meData.activeOrg?.role ?? "member") as Role;
    setMyRole(role);
    setMyUserId(meData.user?.id ?? "");

    const [memRes, invRes] = await Promise.all([
      fetch("/api/members", { credentials: "include" }),
      can(role, "invite:member")
        ? fetch("/api/invites", { credentials: "include" })
        : Promise.resolve(null),
    ]);

    if (memRes.ok) {
      const mData = await memRes.json();
      setMembers(mData.members ?? []);
    }
    if (invRes && invRes.ok) {
      const iData = await invRes.json();
      setInvites(iData.invites ?? []);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  async function handleInvite(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setMsg(null);
    const res = await fetch("/api/invites", {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ email, role: inviteRole }),
    });
    const data = await res.json();
    if (!res.ok) {
      setError(data.error ?? "Failed to send invite");
      return;
    }
    setEmail("");
    setMsg("Invite sent.");
    await loadAll();
  }

  async function handleRoleChange(userId: string, role: Role) {
    setError(null);
    const res = await fetch(`/api/members/${encodeURIComponent(userId)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ role }),
    });
    const data = await res.json();
    if (!res.ok) setError(data.error ?? "Failed to update role");
    else await loadAll();
  }

  async function handleRemoveMember(userId: string) {
    setError(null);
    const res = await fetch(`/api/members/${encodeURIComponent(userId)}`, {
      method: "DELETE",
      credentials: "include",
    });
    const data = await res.json();
    if (!res.ok) setError(data.error ?? "Failed to remove member");
    else await loadAll();
  }

  async function handleRevokeInvite(id: string) {
    setError(null);
    const res = await fetch(`/api/invites/${encodeURIComponent(id)}`, {
      method: "DELETE",
      credentials: "include",
    });
    if (res.ok) await loadAll();
  }

  const ownerCount = members.filter((m) => m.role === "owner").length;

  return (
    <>
      <div className="hd">
        <div>
          <h1>Members</h1>
          <div className="sub">Invite people and manage roles for your workspace.</div>
        </div>
      </div>

      {msg && (
        <div className="card" style={{ borderColor: "#bbf7d0", background: "#f0fdf4", color: "#166534", marginBottom: 16 }}>
          {msg}
        </div>
      )}
      {error && (
        <div className="card" style={{ borderColor: "#fecaca", background: "#fef2f2", color: "#991b1b", marginBottom: 16 }}>
          {error}
        </div>
      )}

      {can(myRole, "invite:member") && (
        <form onSubmit={handleInvite} className="card" style={{ marginBottom: 22 }}>
          <h2>Invite</h2>
          <div className="bar" style={{ margin: 0 }}>
            <input
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="teammate@company.com"
              className="in"
              style={{ flex: 1, minWidth: 220 }}
            />
            <select
              value={inviteRole}
              onChange={(e) => setInviteRole(e.target.value as "member" | "admin")}
              className="in"
            >
              <option value="member">Member</option>
              {can(myRole, "invite:admin") && <option value="admin">Admin</option>}
            </select>
            <button type="submit" className="btn pri">
              Send invite
            </button>
          </div>
        </form>
      )}

      <h2>Team ({members.length})</h2>
      <div className="card flush list" style={{ marginBottom: 22 }}>
        {members.map((m) => {
          const canEditRole = can(myRole, "member:change_role", {
            actorUserId: myUserId,
            targetUserId: m.user_id,
            targetRole: m.role,
            ownerCount,
          });
          const canRemove =
            m.user_id !== myUserId &&
            (can(myRole, "member:remove_member", {
              actorUserId: myUserId,
              targetUserId: m.user_id,
              targetRole: m.role,
              ownerCount,
            }) ||
              can(myRole, "member:remove_admin", {
                actorUserId: myUserId,
                targetUserId: m.user_id,
                targetRole: m.role,
                ownerCount,
              }));
          const emailPrefix = m.email.split("@")[0] || m.email;
          const label = m.name || emailPrefix;
          const initials = label.slice(0, 2).toUpperCase();

          return (
            <div key={m.user_id} className="row">
              <span className="av">{initials}</span>
              <div className="t">
                <b>{label}</b> {m.user_id === myUserId && <span className="m">(you)</span>}
                <div className="m">{m.role}</div>
              </div>
              {canEditRole ? (
                <select
                  value={m.role}
                  onChange={(e) => handleRoleChange(m.user_id, e.target.value as Role)}
                  className="in"
                  style={{ width: "auto" }}
                >
                  <option value="member">member</option>
                  <option value="admin">admin</option>
                  <option value="owner">owner</option>
                </select>
              ) : (
                <span className="chip open">{m.role}</span>
              )}
              {canRemove && (
                <button
                  type="button"
                  onClick={() => handleRemoveMember(m.user_id)}
                  className="btn"
                >
                  Remove
                </button>
              )}
            </div>
          );
        })}
      </div>

      {can(myRole, "invite:member") && (
        <>
          <h2>Pending invites ({invites.length})</h2>
          {invites.length === 0 ? (
            <div className="card m">No pending invites.</div>
          ) : (
            <div className="card flush list">
              {invites.map((inv) => (
                <div key={inv.id} className="row">
                  <div className="t">
                    <b>{inv.email}</b>
                    <div className="m">{inv.role}</div>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleRevokeInvite(inv.id)}
                    className="btn"
                  >
                    Revoke
                  </button>
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </>
  );
}
