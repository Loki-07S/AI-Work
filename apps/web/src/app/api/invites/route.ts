import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { ROLES } from "@aiwork/authz";
import { authErrorResponse, resolveTenantContext } from "@/lib/tenant";
import { handleApiError } from "@/lib/http";
import { createInviteService, listInvitesService } from "@/services/invite.service";

const CreateSchema = z.object({
  email: z.string().email().max(320),
  role: z.enum(ROLES),
});

export async function GET(req: NextRequest) {
  const resolved = await resolveTenantContext(req);
  if (!resolved.ok) return authErrorResponse(resolved);
  try {
    const invites = await listInvitesService(resolved.ctx);
    return NextResponse.json({ invites });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  const resolved = await resolveTenantContext(req);
  if (!resolved.ok) return authErrorResponse(resolved);
  try {
    const body = CreateSchema.parse(await req.json());
    const invite = await createInviteService(resolved.ctx, body);
    return NextResponse.json({ ok: true, invite });
  } catch (err) {
    return handleApiError(err);
  }
}
