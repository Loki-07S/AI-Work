import { NextRequest, NextResponse } from "next/server";
import { authErrorResponse, resolveTenantContext } from "@/lib/tenant";
import { handleApiError } from "@/lib/http";
import { listMyTokensService } from "@/services/device.service";

export async function GET(req: NextRequest) {
  const resolved = await resolveTenantContext(req);
  if (!resolved.ok) return authErrorResponse(resolved);
  try {
    const tokens = await listMyTokensService(resolved.ctx);
    return NextResponse.json({ tokens });
  } catch (err) {
    return handleApiError(err);
  }
}
