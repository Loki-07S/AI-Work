"use client";

import { Suspense, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";

type OrgItem = { id: string; name: string; role: string };

function DeviceAuthorizeForm() {
  const searchParams = useSearchParams();
  const [userCode, setUserCode] = useState(searchParams.get("code") ?? "");
  const [orgs, setOrgs] = useState<OrgItem[]>([]);
  const [orgId, setOrgId] = useState("");
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    fetch("/api/auth/me", { credentials: "include" })
      .then(async (res) => {
        if (res.status === 401) {
          window.location.href = `/login?next=${encodeURIComponent(window.location.pathname + window.location.search)}`;
          return;
        }
        const data = await res.json();
        setOrgs(data.orgs ?? []);
        setOrgId(data.activeOrg?.id ?? data.orgs?.[0]?.id ?? "");
      })
      .catch(() => {});
  }, []);

  async function submitDecision(decision: "approve" | "deny") {
    setSubmitting(true);
    setError(null);
    setStatus(null);
    try {
      const res = await fetch("/api/auth/device/approve", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          user_code: userCode.trim().toUpperCase(),
          org_id: orgId,
          decision,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? "Failed to update device request");
      } else {
        setStatus(
          decision === "approve"
            ? "Device authorized. You can return to your terminal."
            : "Device authorization denied."
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="center">
      <div className="auth">
        <div className="card">
          <h1>Connect your CLI</h1>
          <p className="sub">Confirm this code matches the one shown in your terminal.</p>

          <div className="code">{userCode || "----"}</div>

          <label className="m" htmlFor="device-code-input">
            Device code
          </label>
          <input
            id="device-code-input"
            type="text"
            value={userCode}
            onChange={(e) => setUserCode(e.target.value.toUpperCase())}
            placeholder="ABCD-EFGH"
            className="in mono"
            style={{ margin: "6px 0 12px", textTransform: "uppercase" }}
          />

          <label className="m" htmlFor="device-org-select">
            Company
          </label>
          <select
            id="device-org-select"
            value={orgId}
            onChange={(e) => setOrgId(e.target.value)}
            className="in"
            style={{ margin: "6px 0 16px" }}
          >
            {orgs.map((o) => (
              <option key={o.id} value={o.id}>
                {o.name} ({o.role})
              </option>
            ))}
          </select>

          {status && (
            <div className="card" style={{ marginBottom: 12, borderColor: "#bbf7d0", background: "#f0fdf4", color: "#166534" }}>
              {status}
            </div>
          )}
          {error && (
            <div className="card" style={{ marginBottom: 12, borderColor: "#fecaca", background: "#fef2f2", color: "#991b1b" }}>
              {error}
            </div>
          )}

          <div style={{ display: "flex", gap: 10 }}>
            <button
              type="button"
              disabled={submitting || !userCode || !orgId}
              onClick={() => submitDecision("approve")}
              className="btn pri"
              style={{ flex: 1 }}
            >
              Approve
            </button>
            <button
              type="button"
              disabled={submitting || !userCode}
              onClick={() => submitDecision("deny")}
              className="btn"
              style={{ flex: 1 }}
            >
              Deny
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

export default function DevicePage() {
  return (
    <Suspense fallback={<div className="mx-auto max-w-md px-6 py-16 text-sm text-ink/60">Loading…</div>}>
      <DeviceAuthorizeForm />
    </Suspense>
  );
}
