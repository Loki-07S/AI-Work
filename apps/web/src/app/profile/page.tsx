"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import {
  formatExactDateTime,
  formatRelativeTime,
  initialsFor,
  safeAvatarUrl,
} from "@/lib/format";

type ProfileUser = {
  id: string;
  email: string;
  name: string | null;
  display_name: string | null;
  avatar_url: string | null;
  github_id: string | null;
  email_verified_at: number | null;
  timezone: string;
  theme: "system" | "light" | "dark";
  show_all_events: boolean;
  private_by_default: boolean;
  created_at: number;
};

type SessionItem = {
  id: string;
  isCurrent: boolean;
  activeOrgId: string | null;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  userAgent: string | null;
  ip: string | null;
};

type TokenItem = {
  id: string;
  name: string;
  org_id: string;
  org_name: string | null;
  last_used_at: number | null;
  created_at: number;
};

type CompanyItem = {
  id: string;
  name: string;
  slug: string | null;
  role: "owner" | "admin" | "member";
  joined_at: number;
  owner_count: number;
};

const TIMEZONES = [
  "UTC",
  "Asia/Kolkata",
  "America/New_York",
  "America/Los_Angeles",
  "Europe/London",
  "Europe/Berlin",
  "Asia/Tokyo",
];

export default function ProfilePage() {
  const router = useRouter();
  const [user, setUser] = useState<ProfileUser | null>(null);
  const [sessions, setSessions] = useState<SessionItem[]>([]);
  const [tokens, setTokens] = useState<TokenItem[]>([]);
  const [companies, setCompanies] = useState<CompanyItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [displayName, setDisplayName] = useState("");
  const [timezone, setTimezone] = useState("UTC");
  const [theme, setTheme] = useState<"system" | "light" | "dark">("system");
  const [showAllEvents, setShowAllEvents] = useState(false);
  const [privateByDefault, setPrivateByDefault] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/profile", { credentials: "include" });
      if (res.status === 401) {
        window.location.href = "/login";
        return;
      }
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? "Failed to load profile");
        return;
      }
      setUser(data.user);
      setSessions(data.sessions ?? []);
      setTokens(data.tokens ?? []);
      setCompanies(data.companies ?? []);

      const fallback = data.user.email?.split("@")[0] ?? "";
      setDisplayName(data.user.display_name || data.user.name || fallback);
      setTimezone(data.user.timezone || "UTC");
      setTheme(data.user.theme || "system");
      setShowAllEvents(Boolean(data.user.show_all_events));
      setPrivateByDefault(Boolean(data.user.private_by_default));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function savePatch(patch: Record<string, unknown>, successText: string) {
    setSaving(true);
    setError(null);
    setMsg(null);
    try {
      const res = await fetch("/api/profile", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        credentials: "include",
        body: JSON.stringify(patch),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? "Failed to update profile");
        return;
      }
      setUser(data.user);
      setMsg(successText);
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  async function handleSaveIdentity(e: React.FormEvent) {
    e.preventDefault();
    await savePatch(
      {
        displayName,
        timezone,
        theme,
        showAllEvents,
        privateByDefault,
      },
      "Profile updated."
    );
  }

  async function revokeSession(sessionId: string) {
    setError(null);
    const res = await fetch("/api/profile/sessions", {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ sessionId }),
    });
    if (res.ok) {
      await load();
    } else {
      const d = await res.json().catch(() => ({}));
      setError(d.error ?? "Failed to revoke session");
    }
  }

  async function revokeOtherSessions() {
    setError(null);
    const res = await fetch("/api/profile/sessions", {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ others: true }),
    });
    if (res.ok) {
      setMsg("Signed out of all other sessions.");
      await load();
    }
  }

  async function revokeToken(tokenId: string) {
    setError(null);
    const res = await fetch(`/api/profile/tokens/${encodeURIComponent(tokenId)}`, {
      method: "DELETE",
      credentials: "include",
    });
    if (res.ok) {
      setMsg("CLI token revoked.");
      await load();
    } else {
      const d = await res.json().catch(() => ({}));
      setError(d.error ?? "Failed to revoke token");
    }
  }

  async function leaveCompany(orgId: string) {
    setError(null);
    const res = await fetch("/api/orgs/leave", {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ orgId }),
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) {
      setError(d.error ?? "Failed to leave company");
      return;
    }
    setMsg("Left company.");
    await load();
    router.refresh();
  }

  async function deleteAccount() {
    setError(null);
    const res = await fetch("/api/profile", {
      method: "DELETE",
      credentials: "include",
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) {
      setError(d.error ?? "Failed to delete account");
      setConfirmDelete(false);
      return;
    }
    window.location.href = "/login";
  }

  if (loading) {
    return <div className="m" style={{ padding: "32px 0" }}>Loading profile…</div>;
  }

  if (!user) {
    return (
      <div className="card" style={{ borderColor: "#fecaca", background: "#fef2f2", color: "#991b1b" }}>
        {error ?? "Profile not found"}
      </div>
    );
  }

  const emailPrefix = user.email.split("@")[0] || user.email;
  const effectiveName = user.display_name || user.name || emailPrefix;
  const avatar = safeAvatarUrl(user.avatar_url);
  const soleOwnerAnywhere = companies.some((c) => c.role === "owner" && c.owner_count <= 1);

  return (
    <>
      <div className="hd">
        <div>
          <h1>Profile</h1>
          <div className="sub">Your account, preferences and security.</div>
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

      <form onSubmit={handleSaveIdentity} className="card" style={{ marginBottom: 18 }}>
        <h2>Identity</h2>
        <div style={{ display: "flex", gap: 20, alignItems: "flex-start", flexWrap: "wrap" }}>
          {avatar ? (
            <img
              src={avatar}
              alt={effectiveName}
              style={{ width: 72, height: 72, borderRadius: "50%", objectFit: "cover", flex: "none" }}
            />
          ) : (
            <span className="av" style={{ width: 72, height: 72, fontSize: 24, background: "#7c3aed" }}>
              {initialsFor(effectiveName)}
            </span>
          )}
          <div style={{ flex: 1, minWidth: 260 }}>
            <div className="field">
              <label htmlFor="dn">Display name</label>
              <input
                id="dn"
                className="in"
                value={displayName}
                minLength={1}
                maxLength={60}
                required
                onChange={(e) => setDisplayName(e.target.value)}
              />
            </div>
            <div className="field">
              <label htmlFor="profile-email">Email</label>
              <input id="profile-email" className="in" value={user.email} disabled />
              <span className="m">
                {user.email_verified_at ? "Verified" : "Unverified"} · managed by your sign-in provider
              </span>
            </div>
            <div className="field">
              <label>Connected account</label>
              {user.github_id ? (
                <>
                  <span className="chip done">GitHub</span>{" "}
                  <span className="mono m">ID {user.github_id}</span>
                </>
              ) : (
                <span className="chip">Email magic link</span>
              )}
            </div>
            <button type="submit" disabled={saving} className="btn pri">
              {saving ? "Saving…" : "Save changes"}
            </button>
          </div>
        </div>
      </form>

      <div className="grid g2">
        <div className="card">
          <h2>Preferences</h2>
          <div className="field">
            <label htmlFor="tz">Time zone</label>
            <select
              id="tz"
              className="in"
              value={timezone}
              onChange={(e) => {
                const next = e.target.value;
                setTimezone(next);
                void savePatch({ timezone: next }, "Time zone updated.");
              }}
            >
              {TIMEZONES.map((z) => (
                <option key={z} value={z}>
                  {z}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="th">Theme</label>
            <select
              id="th"
              className="in"
              value={theme}
              onChange={(e) => {
                const next = e.target.value as "system" | "light" | "dark";
                setTheme(next);
                void savePatch({ theme: next }, "Theme preference updated.");
              }}
            >
              <option value="system">Match system</option>
              <option value="light">Light</option>
              <option value="dark">Dark</option>
            </select>
          </div>
          <div className="split2">
            <span>Show all events in timelines by default</span>
            <button
              type="button"
              role="switch"
              aria-checked={showAllEvents}
              aria-label="Show all events in timelines by default"
              onClick={() => {
                const next = !showAllEvents;
                setShowAllEvents(next);
                void savePatch({ showAllEvents: next }, "Timeline preference updated.");
              }}
              className={showAllEvents ? "sw" : "sw off"}
            />
          </div>
        </div>

        <div className="card">
          <h2>Privacy</h2>
          <div className="split2">
            <div>
              Make my new tasks private by default
              <div className="m">Private tasks stay on this machine and never sync.</div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={privateByDefault}
              aria-label="Make my new tasks private by default"
              onClick={() => {
                const next = !privateByDefault;
                setPrivateByDefault(next);
                void savePatch({ privateByDefault: next }, "Privacy preference updated.");
              }}
              className={privateByDefault ? "sw" : "sw off"}
            />
          </div>
          <div className="lock" style={{ marginTop: 14 }}>
            Teammates see your name, avatar and the activity in projects that share it. Sync levels
            are set per project by owners and admins.
          </div>
        </div>
      </div>

      <h2>Security</h2>
      <div className="card flush list" style={{ marginBottom: 22 }}>
        {sessions.map((s) => (
          <div key={s.id} className="row">
            <div className="t">
              <b>{s.userAgent ? s.userAgent.slice(0, 60) : "Browser session"}</b>{" "}
              {s.isCurrent && <span className="chip open">This session</span>}
              <div className="m">
                {s.ip ? `${s.ip} · ` : ""}
                {s.isCurrent ? "active now" : `last active ${formatRelativeTime(s.lastSeenAt)}`}
              </div>
            </div>
            {!s.isCurrent && (
              <button type="button" onClick={() => void revokeSession(s.id)} className="btn">
                Sign out
              </button>
            )}
          </div>
        ))}
        {tokens.map((t) => (
          <div key={t.id} className="row">
            <div className="t">
              <b>{t.name} · CLI</b>
              <div className="m">
                {t.org_name ? `${t.org_name} · ` : ""}
                {t.last_used_at ? `Last used ${formatRelativeTime(t.last_used_at)}` : "Never used"}
              </div>
            </div>
            <button type="button" onClick={() => void revokeToken(t.id)} className="btn">
              Revoke
            </button>
          </div>
        ))}
        <div className="row">
          <div className="t">Sign out everywhere else</div>
          <button type="button" onClick={() => void revokeOtherSessions()} className="btn">
            Sign out all other sessions
          </button>
        </div>
      </div>

      <h2>Companies ({companies.length})</h2>
      <div className="card flush list" style={{ marginBottom: 22 }}>
        {companies.length === 0 ? (
          <div className="row m">You are not a member of any company.</div>
        ) : (
          companies.map((c) => {
            const isLastOwner = c.role === "owner" && c.owner_count <= 1;
            return (
              <div key={c.id} className="row">
                <div className="t">
                  <b>{c.name}</b>
                  <div className="m">Joined {formatExactDateTime(c.joined_at)}</div>
                </div>
                <span className={c.role === "owner" ? "chip open" : "chip"}>{c.role}</span>
                <button
                  type="button"
                  disabled={isLastOwner}
                  title={isLastOwner ? "Transfer ownership before leaving" : "Leave company"}
                  onClick={() => void leaveCompany(c.id)}
                  className="btn"
                >
                  Leave
                </button>
              </div>
            );
          })
        )}
      </div>

      <div className="card danger">
        <h2>Your data</h2>
        <div className="split2" style={{ marginBottom: 14 }}>
          <div>
            Export my data
            <div className="m">Tasks, events and decisions you created, as JSON.</div>
          </div>
          <a href="/api/profile/export" className="btn">
            Request export
          </a>
        </div>
        <div className="split2">
          <div>
            Delete my account
            <div className="m">
              Your tasks stay with the company as “Former member”. Owners must transfer ownership first.
            </div>
          </div>
          {confirmDelete ? (
            <div style={{ display: "flex", gap: 8 }}>
              <button
                type="button"
                disabled={soleOwnerAnywhere}
                onClick={() => void deleteAccount()}
                className="btn"
                style={{ background: "#b91c1c", borderColor: "#b91c1c", color: "#fff" }}
              >
                Confirm delete
              </button>
              <button type="button" onClick={() => setConfirmDelete(false)} className="btn">
                Cancel
              </button>
            </div>
          ) : (
            <button
              type="button"
              disabled={soleOwnerAnywhere}
              title={soleOwnerAnywhere ? "Transfer ownership before deleting your account" : "Delete account"}
              onClick={() => setConfirmDelete(true)}
              className="btn"
              style={{ color: "#b91c1c", borderColor: "#fca5a5" }}
            >
              Delete account…
            </button>
          )}
        </div>
      </div>
    </>
  );
}
