"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { can, type Role } from "@aiwork/authz";

export default function OrganizationSettingsPage() {
  const router = useRouter();
  const [orgName, setOrgName] = useState("");
  const [role, setRole] = useState<Role>("member");
  const [userId, setUserId] = useState("");
  const [ownerCount, setOwnerCount] = useState(1);
  const [members, setMembers] = useState<Array<{ user_id: string; email: string; role: Role }>>([]);
  const [transferTo, setTransferTo] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    Promise.all([
      fetch("/api/auth/me", { credentials: "include" }),
      fetch("/api/members", { credentials: "include" }),
    ]).then(async ([meRes, memRes]) => {
      if (meRes.status === 401) {
        window.location.href = "/login";
        return;
      }
      const meData = await meRes.json();
      setOrgName(meData.activeOrg?.name ?? "");
      setRole((meData.activeOrg?.role ?? "member") as Role);
      setUserId(meData.user?.id ?? "");
      if (memRes.ok) {
        const mData = await memRes.json();
        const list = (mData.members ?? []) as Array<{ user_id: string; email: string; role: Role }>;
        setMembers(list);
        setOwnerCount(list.filter((m) => m.role === "owner").length);
      }
    });
  }, []);

  async function handleRename(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setMsg(null);
    const res = await fetch("/api/orgs/current", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ name: orgName }),
    });
    const data = await res.json();
    if (!res.ok) setError(data.error ?? "Failed to rename company");
    else {
      setMsg("Company renamed.");
      router.refresh();
    }
  }

  async function handleTransfer() {
    if (!transferTo) return;
    setError(null);
    const res = await fetch("/api/orgs/transfer", {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ toUserId: transferTo }),
    });
    const data = await res.json();
    if (!res.ok) setError(data.error ?? "Failed to transfer ownership");
    else window.location.reload();
  }

  async function handleLeave() {
    setError(null);
    const res = await fetch("/api/orgs/leave", {
      method: "POST",
      credentials: "include",
    });
    const data = await res.json();
    if (!res.ok) setError(data.error ?? "Cannot leave company");
    else window.location.href = "/dashboard";
  }

  async function handleDelete() {
    if (!confirm("Delete this company and revoke all tokens?")) return;
    setError(null);
    const res = await fetch("/api/orgs/current", {
      method: "DELETE",
      credentials: "include",
    });
    const data = await res.json();
    if (!res.ok) setError(data.error ?? "Failed to delete company");
    else window.location.href = "/dashboard";
  }

  return (
    <>
      <div className="hd">
        <div>
          <h1>Company Settings</h1>
          <div className="sub">Manage workspace name, ownership, and lifecycle.</div>
        </div>
        <a href="/onboarding" className="btn">
          + New company
        </a>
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

      {can(role, "org:rename") && (
        <form onSubmit={handleRename} className="card" style={{ marginBottom: 16 }}>
          <h2>Company name</h2>
          <div className="bar" style={{ margin: 0 }}>
            <input
              type="text"
              required
              minLength={2}
              value={orgName}
              onChange={(e) => setOrgName(e.target.value)}
              className="in"
              style={{ flex: 1 }}
            />
            <button type="submit" className="btn pri">
              Save
            </button>
          </div>
        </form>
      )}

      {can(role, "org:transfer_ownership") && (
        <div className="card" style={{ marginBottom: 16 }}>
          <h2>Transfer ownership</h2>
          <div className="bar" style={{ margin: 0 }}>
            <select
              value={transferTo}
              onChange={(e) => setTransferTo(e.target.value)}
              className="in"
              style={{ flex: 1 }}
            >
              <option value="">Select member…</option>
              {members
                .filter((m) => m.user_id !== userId)
                .map((m) => (
                  <option key={m.user_id} value={m.user_id}>
                    {m.email.split("@")[0] || m.email} ({m.role})
                  </option>
                ))}
            </select>
            <button
              type="button"
              disabled={!transferTo}
              onClick={handleTransfer}
              className="btn"
            >
              Transfer
            </button>
          </div>
        </div>
      )}

      <div className="card danger">
        <h2 style={{ color: "#b91c1c" }}>Danger zone</h2>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 10 }}>
          {can(role, "org:leave", { ownerCount }) && (
            <button
              type="button"
              onClick={handleLeave}
              className="btn"
              style={{ color: "#b91c1c", borderColor: "#fca5a5" }}
            >
              Leave company
            </button>
          )}
          {can(role, "org:delete") && (
            <button
              type="button"
              onClick={handleDelete}
              className="btn"
              style={{ background: "#b91c1c", borderColor: "#b91c1c", color: "#fff" }}
            >
              Delete company
            </button>
          )}
        </div>
      </div>
    </>
  );
}
