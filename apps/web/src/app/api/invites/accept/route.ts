import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { resolveAuthenticatedUser, verifyOrigin } from "@/lib/tenant";
import { handleApiError } from "@/lib/http";
import { acceptInviteService } from "@/services/invite.service";

const Schema = z.object({
  token: z.string().min(10).max(512),
});

export async function POST(req: NextRequest) {
  try {
    if (!verifyOrigin(req)) {
      return NextResponse.json({ error: "invalid_origin" }, { status: 403 });
    }
    const authUser = await resolveAuthenticatedUser(req);
    if (!authUser) {
      return NextResponse.json({ error: "unauthorized" }, { status: 401 });
    }
    const body = Schema.parse(await req.json());
    const res = await acceptInviteService({
      rawToken: body.token,
      userId: authUser.userId,
      verifiedEmail: authUser.email,
      sessionHash: authUser.sessionHash,
      ip: authUser.ip,
    });
    return NextResponse.json({ ok: true, ...res });
  } catch (err) {
    return handleApiError(err);
  }
}
