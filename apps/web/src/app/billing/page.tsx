"use client";

import { useEffect, useState } from "react";

export default function BillingPage() {
  const [role, setRole] = useState<string | null>(null);
  const [loading, setLoading] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  useEffect(() => {
    fetch("/api/auth/me", { credentials: "include" })
      .then(async (res) => {
        if (!res.ok) return null;
        return res.json();
      })
      .then((data) => {
        setRole(data?.activeOrg?.role ?? null);
      })
      .catch(() => {});
  }, []);

  async function checkout(plan: "pro" | "team") {
    setLoading(plan);
    setMsg(null);
    try {
      const res = await fetch("/api/billing/checkout", {
        method: "POST",
        headers: {
          "content-type": "application/json",
        },
        credentials: "include",
        body: JSON.stringify({ plan }),
      });
      const data = await res.json();
      if (data.url) window.location.href = data.url;
      else setMsg(data.error ?? "Could not start checkout");
    } finally {
      setLoading(null);
    }
  }

  const isOwner = role === "owner";

  return (
    <>
      <div className="hd">
        <div>
          <h1>Billing</h1>
          <div className="sub">Plan, seats and subscriptions. Local capture is always free and unlimited.</div>
        </div>
      </div>

      {role && !isOwner && (
        <div className="card" style={{ borderColor: "#fcd34d", background: "#fffbeb", color: "#92400e", marginBottom: 18 }}>
          Only company owners can manage billing and subscriptions.
        </div>
      )}
      {msg && (
        <div className="card" style={{ borderColor: "#fecaca", background: "#fef2f2", color: "#991b1b", marginBottom: 18 }}>
          {msg}
        </div>
      )}

      <div className="grid g3">
        <div className="card">
          <h2>Local Free</h2>
          <b style={{ fontSize: 24, display: "block", marginBottom: 6 }}>$0</b>
          <div className="m">Full SQLite capture, MCP, checkpoints.</div>
        </div>
        <div className="card" style={{ borderColor: "var(--acc)" }}>
          <h2>Cloud Pro</h2>
          <b style={{ fontSize: 24, display: "block", marginBottom: 6 }}>$19 / mo</b>
          <div className="m" style={{ marginBottom: 16 }}>
            Encrypted cloud sync + multi-device search.
          </div>
          <button
            type="button"
            disabled={loading === "pro" || !isOwner}
            onClick={() => checkout("pro")}
            className="btn pri full"
          >
            {loading === "pro" ? "Redirecting…" : "Upgrade to Pro"}
          </button>
        </div>
        <div className="card">
          <h2>Team</h2>
          <b style={{ fontSize: 24, display: "block", marginBottom: 6 }}>$39 / seat</b>
          <div className="m" style={{ marginBottom: 16 }}>
            Shared org workspace + team search.
          </div>
          <button
            type="button"
            disabled={loading === "team" || !isOwner}
            onClick={() => checkout("team")}
            className="btn dark full"
          >
            {loading === "team" ? "Redirecting…" : "Upgrade to Team"}
          </button>
        </div>
      </div>
    </>
  );
}
