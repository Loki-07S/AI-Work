"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

export default function OnboardingPage() {
  const router = useRouter();
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function updateName(value: string) {
    setName(value);
    if (!slug || slug === slugify(name)) {
      setSlug(slugify(value));
    }
  }

  function slugify(value: string) {
    return value
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48);
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const res = await fetch("/api/orgs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ name: name.trim(), slug: slug.trim() }),
      });
      const data = await res.json();
      if (res.status === 401) {
        router.push("/login");
        return;
      }
      if (!res.ok) {
        setError(data.error ?? "Failed to create company");
        return;
      }
      router.push("/dashboard");
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="center">
      <div className="auth">
        <div className="brand" style={{ color: "var(--ink)", marginBottom: 22 }}>
          <i />
          AIWork
        </div>
        <form onSubmit={handleSubmit} className="card">
          <h1>Create your company</h1>
          <p className="sub" style={{ marginBottom: 18 }}>
            You will be the owner. Invite teammates next.
          </p>

          <label className="m" htmlFor="org-name-input">
            Company name
          </label>
          <input
            id="org-name-input"
            type="text"
            required
            minLength={2}
            maxLength={80}
            value={name}
            onChange={(e) => updateName(e.target.value)}
            placeholder="Acme Engineering"
            className="in"
            style={{ margin: "6px 0 12px" }}
          />

          <label className="m" htmlFor="org-slug-input">
            Workspace URL
          </label>
          <input
            id="org-slug-input"
            type="text"
            required
            pattern="[a-z0-9-]{2,48}"
            value={slug}
            onChange={(e) => setSlug(e.target.value)}
            placeholder="acme-engineering"
            className="in mono"
            style={{ margin: "6px 0 16px" }}
          />

          {error && (
            <div className="card" style={{ marginBottom: 12, borderColor: "#fecaca", background: "#fef2f2", color: "#991b1b" }}>
              {error}
            </div>
          )}

          <button type="submit" disabled={saving} className="btn pri full">
            {saving ? "Creating company…" : "Create company"}
          </button>
        </form>
      </div>
    </div>
  );
}
