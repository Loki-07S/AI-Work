"use client";

import { Suspense, useState } from "react";
import { useSearchParams } from "next/navigation";

function LoginForm() {
  const searchParams = useSearchParams();
  const nextParam = searchParams.get("next") ?? "/dashboard";
  const oauthError = searchParams.get("error");
  const [email, setEmail] = useState("");
  const [sending, setSending] = useState(false);
  const [sentMessage, setSentMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(oauthError);

  async function handleMagicLink(e: React.FormEvent) {
    e.preventDefault();
    setSending(true);
    setError(null);
    setSentMessage(null);
    try {
      const res = await fetch("/api/auth/magic-link/request", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, next: nextParam }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? "Failed to send sign-in link");
      } else {
        setSentMessage(
          data.message ?? "If this email is valid, a sign-in link has been sent."
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="split">
      <section className="hero">
        <div className="brand">
          <i />
          AIWork
        </div>
        <div>
          <h2>Everything your AI agents did, searchable.</h2>
          <p style={{ maxWidth: 440, marginBottom: 24 }}>
            One task history across Cursor and Claude Code, shared with your team.
          </p>
          <div className="glass">
            <span className="m" style={{ color: "#94a3b8" }}>
              TASK-042 · Fix Stripe retry
            </span>
            <div className="tl" style={{ marginTop: 10 }}>
              <div className="ev">
                <b>Prompt</b> <span className="m">09:31</span>
              </div>
              <div className="ev">
                <b>Edited payment.ts</b> <span className="m">09:41</span>
              </div>
              <div className="ev" style={{ paddingBottom: 0 }}>
                <b>Tests passed</b> <span className="m">09:52</span>
              </div>
            </div>
          </div>
        </div>
        <span className="m">Local-first · secrets redacted · no source code stored</span>
      </section>

      <section className="center">
        <div className="auth">
          <h1>Sign in</h1>
          <p className="sub" style={{ marginBottom: 22 }}>
            Welcome back. No passwords, ever.
          </p>

          <a
            href={`/api/auth/github?next=${encodeURIComponent(nextParam)}`}
            className="btn dark full"
          >
            Continue with GitHub
          </a>

          <div className="or">or</div>

          <form onSubmit={handleMagicLink}>
            <label className="m" htmlFor="login-email">
              Work email
            </label>
            <input
              id="login-email"
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@company.com"
              className="in"
              style={{ margin: "6px 0 12px" }}
            />
            <button type="submit" disabled={sending} className="btn pri full">
              {sending ? "Sending link…" : "Send me a sign-in link"}
            </button>
          </form>

          {sentMessage && (
            <div className="card" style={{ marginTop: 16, borderColor: "#bbf7d0", background: "#f0fdf4", color: "#166534" }}>
              {sentMessage}
            </div>
          )}

          {error && (
            <div className="card" style={{ marginTop: 16, borderColor: "#fecaca", background: "#fef2f2", color: "#991b1b" }}>
              {error}
            </div>
          )}

          <p className="m" style={{ marginTop: 18 }}>
            By continuing you agree to the{" "}
            <a href="/privacy" style={{ color: "var(--acc)" }}>
              privacy policy
            </a>
            .
          </p>
        </div>
      </section>
    </div>
  );
}

export default function LoginPage() {
  return (
    <Suspense fallback={<div className="center m">Loading…</div>}>
      <LoginForm />
    </Suspense>
  );
}
