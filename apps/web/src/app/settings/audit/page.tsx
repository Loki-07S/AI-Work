"use client";

import { useEffect, useState } from "react";

type AuditRow = {
  id: string;
  action: string;
  actor_email: string | null;
  target_type: string | null;
  target_id: string | null;
  created_at: number;
};

export default function AuditSettingsPage() {
  const [logs, setLogs] = useState<AuditRow[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetch("/api/audit", { credentials: "include" })
      .then(async (res) => {
        if (res.status === 401) {
          window.location.href = "/login";
          return;
        }
        const data = await res.json();
        if (!res.ok) setError(data.error ?? "Forbidden");
        else setLogs(data.logs ?? []);
      })
      .catch((err) => setError(err instanceof Error ? err.message : String(err)));
  }, []);

  return (
    <>
      <div className="hd">
        <div>
          <h1>Audit Log</h1>
          <div className="sub">Security and administrative events across your workspace.</div>
        </div>
      </div>

      {error ? (
        <div className="card" style={{ borderColor: "#fecaca", background: "#fef2f2", color: "#991b1b" }}>
          {error}
        </div>
      ) : logs.length === 0 ? (
        <div className="card m">No audit events recorded yet.</div>
      ) : (
        <div className="card flush list">
          {logs.map((l) => (
            <div key={l.id} className="row">
              <div className="t">
                <b className="mono">{l.action}</b>
                <div className="m">by {l.actor_email?.split("@")[0] ?? l.actor_email ?? "system"}</div>
              </div>
              <span className="m">{new Date(l.created_at).toLocaleString()}</span>
            </div>
          ))}
        </div>
      )}
    </>
  );
}
