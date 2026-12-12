"use client";

import { useEffect, useState } from "react";
import { useParams, useRouter } from "next/navigation";

type InvitePreview = {
  orgName: string;
  email: string;
  role: string;
  expiresAt: number;
};

export default function AcceptInvitePage() {
  const params = useParams<{ token: string }>();
  const router = useRouter();
  const token = params?.token ?? "";
  const [preview, setPreview] = useState<InvitePreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [accepting, setAccepting] = useState(false);

  useEffect(() => {
    if (!token) return;
    fetch(`/api/invites/preview?token=${encodeURIComponent(token)}`)
      .then(async (res) => {
        const data = await res.json();
        if (!res.ok) {
          setError(data.error ?? "Invite is invalid or expired");
          return;
        }
        setPreview(data);
      })
      .catch((err) => setError(err instanceof Error ? err.message : String(err)));
  }, [token]);

  async function handleAccept() {
    setAccepting(true);
    setError(null);
    try {
      const res = await fetch("/api/invites/accept", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ token }),
      });
      if (res.status === 401) {
        router.push(`/login?next=${encodeURIComponent(`/invite/${token}`)}`);
        return;
      }
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? "Failed to accept invite");
        return;
      }
      router.push("/dashboard");
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setAccepting(false);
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
          <h1>Company Invitation</h1>
          {preview ? (
            <div style={{ marginTop: 14 }}>
              <p className="sub" style={{ marginBottom: 16 }}>
                You have been invited to join <b>{preview.orgName}</b> as{" "}
                <span className="mono">{preview.role}</span> ({preview.email}).
              </p>
              <button
                type="button"
                disabled={accepting}
                onClick={handleAccept}
                className="btn pri full"
              >
                {accepting ? "Joining…" : `Accept invite to ${preview.orgName}`}
              </button>
            </div>
          ) : error ? (
            <div
              className="card"
              style={{ marginTop: 14, borderColor: "#fecaca", background: "#fef2f2", color: "#991b1b" }}
            >
              {error}
            </div>
          ) : (
            <div className="m" style={{ marginTop: 14 }}>
              Loading invite…
            </div>
          )}

          {preview && error && (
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
