"use client";

import { Suspense, useState } from "react";
import { useSearchParams } from "next/navigation";

function MagicLinkConfirm() {
  const searchParams = useSearchParams();
  const token = searchParams.get("token") ?? "";
  const nextUrl = searchParams.get("next") ?? "/team";
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleConfirm() {
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch("/api/auth/magic-link/verify", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ token, next: nextUrl }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? "Invalid or expired sign-in link");
        return;
      }
      const target =
        !data.redirectTo || data.redirectTo === "/dashboard" ? "/team" : data.redirectTo;
      window.location.href = target;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="center">
      <div className="auth">
        <div className="brand" style={{ color: "var(--ink)", marginBottom: 22 }}>
          <i />
          AIWork
        </div>
        <div className="card">
          <h1>Confirm sign-in</h1>
          <p className="sub" style={{ marginBottom: 18 }}>
            Click below to complete your sign-in to AIWork. This prevents email scanners from
            consuming your one-time link.
          </p>

          {!token ? (
            <div
              className="card"
              style={{ borderColor: "#fecaca", background: "#fef2f2", color: "#991b1b" }}
            >
              Missing magic link token.
            </div>
          ) : (
            <button
              type="button"
              disabled={submitting}
              onClick={handleConfirm}
              className="btn pri full"
            >
              {submitting ? "Signing in…" : "Complete sign-in"}
            </button>
          )}

          {error && (
            <div
              className="card"
              style={{ marginTop: 14, borderColor: "#fecaca", background: "#fef2f2", color: "#991b1b" }}
            >
              {error}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export default function MagicLinkPage() {
  return (
    <Suspense fallback={<div className="center m">Loading…</div>}>
      <MagicLinkConfirm />
    </Suspense>
  );
}
