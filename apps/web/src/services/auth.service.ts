import { generateSecretToken, hashToken } from "@/lib/crypto";
import { getSql, nowMs, type SqlClient } from "@/lib/db";
import { getAppUrl } from "@/lib/env";
import { sendEmail } from "@/lib/email";
import { checkRateLimit } from "@/lib/rate-limit";
import { recordAudit } from "@/lib/audit";
import {
  consumeMagicLinkRecord,
  createMagicLinkRecord,
  createSessionRecord,
  findOrCreateVerifiedEmailUser,
  revokeSessionByHash,
  upsertGithubVerifiedUser,
} from "@/repos/auth.repo";
import { listUserOrgs } from "@/repos/org.repo";

const MAGIC_LINK_TTL_MS = 15 * 60 * 1000;

export async function requestMagicLinkService(
  email: string,
  ip: string | null,
  sqlOverride?: SqlClient
): Promise<{ ok: true; rateLimited?: boolean }> {
  const norm = email.trim().toLowerCase();
  const ipLimit = checkRateLimit(`ml:ip:${ip ?? "unknown"}`, 10, 15 * 60 * 1000);
  const emailLimit = checkRateLimit(`ml:email:${norm}`, 5, 15 * 60 * 1000);
  if (!ipLimit.allowed || !emailLimit.allowed) {
    return { ok: true, rateLimited: true };
  }

  const rawToken = generateSecretToken();
  const tokenHash = hashToken(rawToken);
  const expiresAt = nowMs() + MAGIC_LINK_TTL_MS;

  await createMagicLinkRecord(norm, tokenHash, expiresAt, sqlOverride);

  const link = `${getAppUrl()}/magic-link?token=${encodeURIComponent(rawToken)}`;
  await sendEmail({
    to: norm,
    subject: "Sign in to AIWork",
    text: `Click to sign in to AIWork (expires in 15 minutes): ${link}`,
    html: `<p>Click to sign in to AIWork (expires in 15 minutes):</p><p><a href="${link}">Sign in to AIWork</a></p>`,
    devLinkForConsole: link,
  });

  return { ok: true };
}

export async function verifyMagicLinkService(
  rawToken: string,
  meta: { userAgent?: string | null; ip?: string | null },
  sqlOverride?: SqlClient
): Promise<
  | { ok: true; rawSessionToken: string; expiresAt: number; needsOnboarding: boolean }
  | { ok: false; error: string }
> {
  const tokenHash = hashToken(rawToken);
  const consumed = await consumeMagicLinkRecord(tokenHash, sqlOverride);
  if (!consumed) {
    return { ok: false, error: "Invalid or expired sign-in link" };
  }

  const user = await findOrCreateVerifiedEmailUser(consumed.email, null, sqlOverride);
  const orgs = await listUserOrgs(user.id, sqlOverride);
  const session = await createSessionRecord(
    user.id,
    { activeOrgId: (orgs[0]?.id as string | undefined) ?? null, ...meta },
    sqlOverride
  );

  const db = sqlOverride ?? getSql();
  if (orgs[0]?.id) {
    await recordAudit(db, {
      orgId: String(orgs[0].id),
      actorUserId: user.id,
      action: "auth.magic_link_sign_in",
      targetType: "user",
      targetId: user.id,
      ip: meta.ip,
    });
  }

  return {
    ok: true,
    rawSessionToken: session.rawToken,
    expiresAt: session.expiresAt,
    needsOnboarding: orgs.length === 0,
  };
}

export async function completeGithubLoginService(
  args: {
    code: string;
    codeVerifier: string;
    userAgent?: string | null;
    ip?: string | null;
    fetchImpl?: typeof fetch;
  },
  sqlOverride?: SqlClient
): Promise<
  | { ok: true; rawSessionToken: string; expiresAt: number; needsOnboarding: boolean }
  | { ok: false; error: string }
> {
  const clientId = process.env.GITHUB_CLIENT_ID;
  const clientSecret = process.env.GITHUB_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    return { ok: false, error: "github_not_configured" };
  }

  const fetchFn = args.fetchImpl ?? fetch;
  const tokenRes = await fetchFn("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      client_id: clientId,
      client_secret: clientSecret,
      code: args.code,
      code_verifier: args.codeVerifier,
    }),
  });
  const tokenJson = (await tokenRes.json()) as { access_token?: string };
  if (!tokenJson.access_token) {
    return { ok: false, error: "token" };
  }

  const [userRes, emailsRes] = await Promise.all([
    fetchFn("https://api.github.com/user", {
      headers: { authorization: `Bearer ${tokenJson.access_token}`, accept: "application/json" },
    }),
    fetchFn("https://api.github.com/user/emails", {
      headers: { authorization: `Bearer ${tokenJson.access_token}`, accept: "application/json" },
    }),
  ]);

  const ghUser = (await userRes.json()) as {
    id?: number;
    login?: string;
    name?: string | null;
  };
  if (!ghUser.id || !ghUser.login) {
    return { ok: false, error: "user_fetch_failed" };
  }

  const emails = (await emailsRes.json()) as Array<{
    email: string;
    primary: boolean;
    verified: boolean;
  }>;
  if (!Array.isArray(emails)) {
    return { ok: false, error: "unverified_email" };
  }

  // Strictly require verified primary email; never link by unverified email
  const verifiedPrimary = emails.find((e) => e.primary && e.verified)?.email;
  if (!verifiedPrimary) {
    return { ok: false, error: "unverified_email" };
  }

  const user = await upsertGithubVerifiedUser(
    {
      githubId: String(ghUser.id),
      verifiedPrimaryEmail: verifiedPrimary,
      name: ghUser.name ?? ghUser.login,
    },
    sqlOverride
  );
  const orgs = await listUserOrgs(user.id, sqlOverride);
  const session = await createSessionRecord(
    user.id,
    {
      activeOrgId: (orgs[0]?.id as string | undefined) ?? null,
      userAgent: args.userAgent,
      ip: args.ip,
    },
    sqlOverride
  );

  const db = sqlOverride ?? getSql();
  if (orgs[0]?.id) {
    await recordAudit(db, {
      orgId: String(orgs[0].id),
      actorUserId: user.id,
      action: "auth.github_sign_in",
      targetType: "user",
      targetId: user.id,
      ip: args.ip,
    });
  }

  return {
    ok: true,
    rawSessionToken: session.rawToken,
    expiresAt: session.expiresAt,
    needsOnboarding: orgs.length === 0,
  };
}

export async function logoutService(
  sessionHash: string,
  ctx?: { orgId?: string | null; userId?: string; ip?: string | null },
  sqlOverride?: SqlClient
): Promise<void> {
  await revokeSessionByHash(sessionHash, sqlOverride);
  if (ctx?.orgId && ctx.userId) {
    const db = sqlOverride ?? getSql();
    await recordAudit(db, {
      orgId: ctx.orgId,
      actorUserId: ctx.userId,
      action: "auth.sign_out",
      targetType: "session",
      ip: ctx.ip,
    });
  }
}
