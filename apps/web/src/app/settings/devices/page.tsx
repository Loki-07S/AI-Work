"use client";

import { useCallback, useEffect, useState } from "react";
import { formatExactDateTime, formatRelativeTime } from "@/lib/format";

type TokenRow = {
  id: string;
  name: string;
  device_name?: string;
  device_os?: string | null;
  user_email?: string;
  user_label?: string;
  last_seen_at?: number | null;
  last_used_at: number | null;
  created_at: number;
  revoked_at: number | null;
};

export default function DevicesSettingsPage() {
  const [tokens, setTokens] = useState<TokenRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadTokens = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/tokens", { credentials: "include" });
      if (res.status === 401) {
        window.location.href = "/login";
        return;
      }
      const data = await res.json();
      if (res.ok) setTokens(data.tokens ?? []);
      else setError(data.error ?? "Failed to load devices");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadTokens();
  }, [loadTokens]);

  async function revoke(id: string) {
    const res = await fetch(`/api/tokens/${encodeURIComponent(id)}`, {
      method: "DELETE",
      credentials: "include",
    });
    if (res.ok) await loadTokens();
  }

  return (
    <>
      <div className="hd">
        <div>
          <h1>CLI Devices & Tokens</h1>
          <div className="sub">
            Devices authorized via <code className="mono">aiwork login</code>.
          </div>
        </div>
      </div>

      {error && (
        <div className="card" style={{ borderColor: "#fecaca", background: "#fef2f2", color: "#991b1b", marginBottom: 16 }}>
          {error}
        </div>
      )}

      {loading ? (
        <div className="card m">Loading devices…</div>
      ) : tokens.length === 0 ? (
        <div className="card m">No authorized CLI devices.</div>
      ) : (
        <div className="card flush list">
          {tokens.map((t) => {
            const lastSeen = t.last_seen_at ?? t.last_used_at;
            return (
              <div key={t.id} className="row">
                <div className="t">
                  <b>{t.device_name ?? t.name}</b>{" "}
                  {t.device_os && <span className="chip mono">{t.device_os}</span>}
                  <div className="m">
                    {t.user_label ?? t.user_email?.split("@")[0] ?? "Member"} · Created{" "}
                    <span title={formatExactDateTime(t.created_at)}>
                      {formatRelativeTime(t.created_at)}
                    </span>
                    {lastSeen ? (
                      <>
                        {" "}
                        · Last seen{" "}
                        <span title={formatExactDateTime(lastSeen)}>
                          {formatRelativeTime(lastSeen)}
                        </span>
                      </>
                    ) : null}
                  </div>
                </div>
                {t.revoked_at ? (
                  <span className="chip">Revoked</span>
                ) : (
                  <button
                    type="button"
                    onClick={() => revoke(t.id)}
                    className="btn"
                    style={{ color: "#b91c1c" }}
                  >
                    Revoke
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </>
  );
}
