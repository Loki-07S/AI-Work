"use client";

import { useEffect, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { initialsFor, safeAvatarUrl } from "@/lib/format";
import type { NavMe } from "@/lib/server-auth";

const NO_SHELL_PREFIXES = ["/login", "/device", "/onboarding", "/magic-link", "/invite"];

export function NavHeader({
  initialMe,
  children,
}: {
  initialMe: NavMe | null;
  children?: React.ReactNode;
}) {
  const router = useRouter();
  const pathname = usePathname() || "/";
  const [me, setMe] = useState<NavMe | null>(initialMe);
  const [switching, setSwitching] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);

  useEffect(() => {
    setMe(initialMe);
  }, [initialMe]);

  useEffect(() => {
    try {
      if (localStorage.getItem("aiwork_sidebar_collapsed") === "1") {
        setCollapsed(true);
      }
    } catch {
      /* ignore */
    }
  }, []);

  function toggleSidebar() {
    setCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem("aiwork_sidebar_collapsed", next ? "1" : "0");
      } catch {
        /* ignore */
      }
      return next;
    });
  }

  async function handleSwitchOrg(orgId: string) {
    if (!orgId || orgId === me?.activeOrg?.id) return;
    setSwitching(true);
    try {
      const res = await fetch("/api/orgs/switch", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ orgId }),
      });
      if (res.ok) {
        window.location.reload();
      }
    } finally {
      setSwitching(false);
    }
  }

  async function handleSignOut() {
    await fetch("/api/auth/logout", { method: "POST", credentials: "include" });
    setMe(null);
    router.push("/login");
    router.refresh();
  }

  const hideShell =
    !me ||
    NO_SHELL_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));

  if (hideShell) {
    return <>{children}</>;
  }

  const isOwner = me.activeOrg?.role === "owner";
  const isAdminOrOwner = me.activeOrg?.role === "owner" || me.activeOrg?.role === "admin";
  const emailPrefix = me.user.email.split("@")[0] || me.user.email;
  const displayLabel = me.user.displayName?.trim() || me.user.name?.trim() || emailPrefix;
  const initials = initialsFor(displayLabel);
  const avatar = safeAvatarUrl(me.user.avatarUrl);

  const isTeamActive =
    pathname === "/team" ||
    pathname === "/dashboard" ||
    pathname.startsWith("/projects/") ||
    pathname.startsWith("/tasks/");

  return (
    <div className={`app${collapsed ? " collapsed" : ""}${mobileOpen ? " mobile-open" : ""}`}>
      <aside className="side">
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <a href="/team" className="brand">
            <i />
            AIWork
          </a>
          <button
            type="button"
            aria-label="Collapse sidebar"
            title="Collapse sidebar"
            onClick={() => {
              setMobileOpen(false);
              toggleSidebar();
            }}
            style={{
              background: "rgba(255,255,255,0.06)",
              border: 0,
              color: "#9fb0c8",
              borderRadius: 6,
              padding: "4px 8px",
              cursor: "pointer",
              fontSize: 12,
            }}
          >
            «
          </button>
        </div>

        {me.activeOrg && (
          <div className="ws">
            {me.orgs.length > 1 ? (
              <select
                aria-label="Active company"
                disabled={switching}
                value={me.activeOrg.id}
                onChange={(e) => handleSwitchOrg(e.target.value)}
                style={{
                  width: "100%",
                  background: "transparent",
                  color: "#fff",
                  border: 0,
                  font: "inherit",
                  fontWeight: 500,
                  cursor: "pointer",
                  padding: 0,
                }}
              >
                {me.orgs.map((o) => (
                  <option key={o.id} value={o.id} style={{ color: "#0f172a" }}>
                    {o.name}
                  </option>
                ))}
              </select>
            ) : (
              <div>{me.activeOrg.name}</div>
            )}
            <small>company</small>
          </div>
        )}

        <nav>
          <a href="/team" className={isTeamActive ? "on" : ""}>
            Team
          </a>
          <a href="/search" className={pathname.startsWith("/search") ? "on" : ""}>
            Search
          </a>
          <a
            href="/settings/members"
            className={
              pathname.startsWith("/settings/members") || pathname.startsWith("/members/")
                ? "on"
                : ""
            }
          >
            Members
          </a>
          <a
            href="/settings/organization"
            className={pathname.startsWith("/settings/organization") ? "on" : ""}
          >
            Company
          </a>
          <a
            href="/settings/devices"
            className={pathname.startsWith("/settings/devices") ? "on" : ""}
          >
            Devices
          </a>
          {isAdminOrOwner && (
            <a href="/settings/audit" className={pathname.startsWith("/settings/audit") ? "on" : ""}>
              Audit
            </a>
          )}
          {isOwner && (
            <a href="/billing" className={pathname.startsWith("/billing") ? "on" : ""}>
              Billing
            </a>
          )}
          <a href="/profile" className={pathname.startsWith("/profile") ? "on" : ""}>
            Profile
          </a>
        </nav>

        <div className="me" style={{ flexDirection: "column", alignItems: "stretch", gap: 8 }}>
          <a
            href="/profile"
            style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0, color: "#e2e8f0" }}
            title={displayLabel}
          >
            {avatar ? (
              <img
                src={avatar}
                alt={displayLabel}
                style={{ width: 30, height: 30, borderRadius: "50%", objectFit: "cover", flex: "none" }}
              />
            ) : (
              <span className="av">{initials}</span>
            )}
            <span
              style={{
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                fontWeight: 500,
              }}
            >
              {displayLabel}
            </span>
          </a>
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              fontSize: 12,
              color: "#7d8fa9",
            }}
          >
            <a href="/privacy" style={{ color: "inherit" }}>
              Privacy
            </a>
            <button
              type="button"
              onClick={handleSignOut}
              style={{
                background: "none",
                border: 0,
                color: "inherit",
                cursor: "pointer",
                padding: 0,
                font: "inherit",
              }}
            >
              Sign out
            </button>
          </div>
        </div>
      </aside>
      <main className="main">
        {collapsed && (
          <div style={{ marginBottom: 14 }}>
            <button
              type="button"
              aria-label="Expand sidebar"
              onClick={toggleSidebar}
              className="btn"
              style={{ padding: "5px 10px", fontSize: 12 }}
            >
              ☰ Menu
            </button>
          </div>
        )}
        {!collapsed && (
          <div className="md:hidden" style={{ marginBottom: 14 }}>
            <button
              type="button"
              aria-label="Toggle mobile menu"
              onClick={() => setMobileOpen((v) => !v)}
              className="btn"
              style={{ padding: "5px 10px", fontSize: 12 }}
            >
              ☰ Menu
            </button>
          </div>
        )}
        {children}
      </main>
    </div>
  );
}
