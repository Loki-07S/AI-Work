import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/http";
import { authErrorResponse, resolveTenantContext } from "@/lib/tenant";
import { getProjectFilesService } from "@/services/project.service";

export async function GET(
  req: NextRequest,
  context: { params: { id: string } }
) {
  const res = await resolveTenantContext(req);
  if (!res.ok) return authErrorResponse(res);
  try {
    const files = await getProjectFilesService(res.ctx, context.params.id);
    return NextResponse.json({ files });
  } catch (err) {
    return handleApiError(err);
  }
}
