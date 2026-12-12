import { timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { getAppUrl } from "@/lib/env";
import { clientIp, GH_OAUTH_COOKIE, sessionCookieOptions } from "@/lib/tenant";
import { completeGithubLoginService } from "@/services/auth.service";

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

export async function GET(req: NextRequest) {
  const appUrl = getAppUrl();
  const code = req.nextUrl.searchParams.get("code");
  const state = req.nextUrl.searchParams.get("state");
  const cookieRaw = req.cookies.get(GH_OAUTH_COOKIE)?.value;

  if (!code || !state || !cookieRaw) {
    return NextResponse.redirect(`${appUrl}/login?error=invalid_state`);
  }

  let parsedCookie: { state?: string; verifier?: string } = {};
  try {
    parsedCookie = JSON.parse(cookieRaw) as { state?: string; verifier?: string };
  } catch {
    return NextResponse.redirect(`${appUrl}/login?error=invalid_state`);
  }

  if (!parsedCookie.state || !parsedCookie.verifier || !safeEqual(state, parsedCookie.state)) {
    return NextResponse.redirect(`${appUrl}/login?error=invalid_state`);
  }

  try {
    const result = await completeGithubLoginService({
      code,
      codeVerifier: parsedCookie.verifier,
      userAgent: req.headers.get("user-agent"),
      ip: clientIp(req),
    });

    if (!result.ok) {
      return NextResponse.redirect(`${appUrl}/login?error=${encodeURIComponent(result.error)}`);
    }

    const dest = result.needsOnboarding ? `${appUrl}/onboarding` : `${appUrl}/dashboard`;
    const res = NextResponse.redirect(dest);
    res.cookies.delete(GH_OAUTH_COOKIE);
    res.cookies.set(
      sessionCookieOptions(result.expiresAt).name,
      result.rawSessionToken,
      sessionCookieOptions(result.expiresAt)
    );
    return res;
  } catch {
    return NextResponse.redirect(`${appUrl}/login?error=callback_failed`);
  }
}
