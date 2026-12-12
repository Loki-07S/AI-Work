import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { handleApiError } from "@/lib/http";
import { resolveAuthenticatedUser } from "@/lib/tenant";
import {
  revokeOtherSessionsService,
  revokeSessionService,
} from "@/services/profile.service";

const deleteSchema = z.object({
  sessionId: z.string().optional(),
  others: z.boolean().optional(),
});

export async function DELETE(req: NextRequest) {
  const authUser = await resolveAuthenticatedUser(req);
  if (!authUser) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    const body = deleteSchema.parse(await req.json().catch(() => ({})));
    if (body.others) {
      const res = await revokeOtherSessionsService(
        authUser.userId,
        authUser.sessionHash,
        authUser.ip
      );
      return NextResponse.json(res);
    }
    if (!body.sessionId) {
      return NextResponse.json({ error: "sessionId or others=true required" }, { status: 400 });
    }
    const res = await revokeSessionService(
      authUser.userId,
      body.sessionId,
      authUser.ip
    );
    return NextResponse.json(res);
  } catch (err) {
    return handleApiError(err);
  }
}
