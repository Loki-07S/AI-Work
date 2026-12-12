import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { clientIp, sessionCookieOptions } from "@/lib/tenant";
import { handleApiError } from "@/lib/http";
import { verifyMagicLinkService } from "@/services/auth.service";

const Schema = z.object({
  token: z.string().min(10).max(512),
});

export async function POST(req: NextRequest) {
  try {
    const body = Schema.parse(await req.json());
    const result = await verifyMagicLinkService(body.token, {
      userAgent: req.headers.get("user-agent"),
      ip: clientIp(req),
    });
    if (!result.ok) {
      return NextResponse.json({ error: result.error }, { status: 400 });
    }

    const res = NextResponse.json({
      ok: true,
      needsOnboarding: result.needsOnboarding,
    });
    res.cookies.set(
      sessionCookieOptions(result.expiresAt).name,
      result.rawSessionToken,
      sessionCookieOptions(result.expiresAt)
    );
    return res;
  } catch (err) {
    return handleApiError(err);
  }
}
