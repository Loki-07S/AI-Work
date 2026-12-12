import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { resolveAuthenticatedUser, verifyOrigin } from "@/lib/tenant";
import { handleApiError } from "@/lib/http";
import { switchOrgService } from "@/services/org.service";

const Schema = z.object({ orgId: z.string().min(1) });

export async function POST(req: NextRequest) {
  try {
    if (!verifyOrigin(req)) {
      return NextResponse.json({ error: "invalid_origin" }, { status: 403 });
    }
    const authUser = await resolveAuthenticatedUser(req);
    if (!authUser) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

    const body = Schema.parse(await req.json());
    const ok = await switchOrgService({
      userId: authUser.userId,
      sessionHash: authUser.sessionHash,
      orgId: body.orgId,
    });
    if (!ok) return NextResponse.json({ error: "Organization not found" }, { status: 404 });
    return NextResponse.json({ ok: true });
  } catch (err) {
    return handleApiError(err);
  }
}
