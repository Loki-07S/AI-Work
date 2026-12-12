import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { resolveAuthenticatedUser, verifyOrigin } from "@/lib/tenant";
import { handleApiError } from "@/lib/http";
import { approveDeviceCodeService } from "@/services/device.service";

const Schema = z.object({
  user_code: z.string().min(4).max(20),
  org_id: z.string().min(1),
  decision: z.enum(["approve", "deny"]),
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
    const res = await approveDeviceCodeService({
      userId: authUser.userId,
      orgId: body.org_id,
      userCode: body.user_code,
      decision: body.decision,
      ip: authUser.ip,
    });
    return NextResponse.json(res);
  } catch (err) {
    return handleApiError(err);
  }
}
