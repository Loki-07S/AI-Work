import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { ROLES } from "@aiwork/authz";
import { authErrorResponse, resolveTenantContext } from "@/lib/tenant";
import { handleApiError } from "@/lib/http";
import { changeMemberRoleService, removeMemberService } from "@/services/org.service";

const RoleSchema = z.object({
  role: z.enum(ROLES),
});

export async function PATCH(
  req: NextRequest,
  context: { params: { userId: string } }
) {
  const resolved = await resolveTenantContext(req);
  if (!resolved.ok) return authErrorResponse(resolved);
  try {
    const body = RoleSchema.parse(await req.json());
    await changeMemberRoleService(resolved.ctx, context.params.userId, body.role);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function DELETE(
  req: NextRequest,
  context: { params: { userId: string } }
) {
  const resolved = await resolveTenantContext(req);
  if (!resolved.ok) return authErrorResponse(resolved);
  try {
    await removeMemberService(resolved.ctx, context.params.userId);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return handleApiError(err);
  }
}
