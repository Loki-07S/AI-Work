import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/http";
import { authErrorResponse, resolveTenantContext } from "@/lib/tenant";
import { purgeTaskCloudService } from "@/services/workspace.service";

export async function POST(
  req: NextRequest,
  context: { params: { id: string } }
) {
  const res = await resolveTenantContext(req);
  if (!res.ok) return authErrorResponse(res);
  try {
    const data = await purgeTaskCloudService(res.ctx, context.params.id);
    return NextResponse.json(data);
  } catch (err) {
    return handleApiError(err);
  }
}
