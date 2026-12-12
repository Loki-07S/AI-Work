import { NextResponse } from "next/server";
import { generatePkcePair, generateSecretToken } from "@/lib/crypto";
import { getAppUrl } from "@/lib/env";
import { GH_OAUTH_COOKIE } from "@/lib/tenant";

export async function GET() {
  const clientId = process.env.GITHUB_CLIENT_ID;
  const appUrl = getAppUrl();
  if (!clientId) {
    return NextResponse.json({ error: "GITHUB_CLIENT_ID not configured" }, { status: 501 });
  }

  const state = generateSecretToken();
  const pkce = generatePkcePair();

  const url = new URL("https://github.com/login/oauth/authorize");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", `${appUrl}/api/auth/github/callback`);
  url.searchParams.set("scope", "read:user user:email");
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", pkce.challenge);
  url.searchParams.set("code_challenge_method", "S256");

  const res = NextResponse.redirect(url.toString());
  res.cookies.set(
    GH_OAUTH_COOKIE,
    JSON.stringify({ state, verifier: pkce.verifier }),
    {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      path: "/",
      maxAge: 600,
    }
  );
  return res;
}
