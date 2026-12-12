import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { clientIp } from "@/lib/tenant";
import { handleApiError } from "@/lib/http";
import { requestMagicLinkService } from "@/services/auth.service";

const Schema = z.object({
  email: z.string().email().max(320),
});

export async function POST(req: NextRequest) {
  try {
    const body = Schema.parse(await req.json());
    await requestMagicLinkService(body.email, clientIp(req));
    // Identical response whether or not the email exists
    return NextResponse.json({
      ok: true,
      message: "If that email is valid, a sign-in link has been sent.",
    });
  } catch (err) {
    return handleApiError(err);
  }
}
