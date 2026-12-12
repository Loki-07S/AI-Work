import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/http";
import { authErrorResponse, resolveTenantContext } from "@/lib/tenant";
import { removeProjectRemoteService } from "@/services/project.service";

export async function DELETE(
  req: NextRequest,
  context: { params: { id: string; remoteId: string } }
) {
  const res = await resolveTenantContext(req);
  if (!res.ok) return authErrorResponse(res);
  try {
    const data = await removeProjectRemoteService(
      res.ctx,
      context.params.id,
      context.params.remoteId
    );
    return NextResponse.json(data);
  } catch (err) {
    return handleApiError(err);
  }
}
