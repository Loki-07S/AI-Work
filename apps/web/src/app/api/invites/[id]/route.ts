import { NextRequest, NextResponse } from "next/server";
import { authErrorResponse, resolveTenantContext } from "@/lib/tenant";
import { handleApiError } from "@/lib/http";
import { revokeInviteService } from "@/services/invite.service";

export async function DELETE(
  req: NextRequest,
  context: { params: { id: string } }
) {
  const resolved = await resolveTenantContext(req);
  if (!resolved.ok) return authErrorResponse(resolved);
  try {
    const res = await revokeInviteService(resolved.ctx, context.params.id);
    return NextResponse.json(res);
  } catch (err) {
    return handleApiError(err);
  }
}
