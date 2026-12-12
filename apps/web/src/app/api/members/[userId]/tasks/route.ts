import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/http";
import { authErrorResponse, resolveTenantContext } from "@/lib/tenant";
import { getMemberTasksService } from "@/services/team.service";

export async function GET(
  req: NextRequest,
  context: { params: { userId: string } }
) {
  const res = await resolveTenantContext(req);
  if (!res.ok) return authErrorResponse(res);
  try {
    const data = await getMemberTasksService(res.ctx, context.params.userId);
    return NextResponse.json(data);
  } catch (err) {
    return handleApiError(err);
  }
}
