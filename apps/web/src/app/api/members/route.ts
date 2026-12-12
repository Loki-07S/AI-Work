import { NextRequest, NextResponse } from "next/server";
import { authErrorResponse, resolveTenantContext } from "@/lib/tenant";
import { handleApiError } from "@/lib/http";
import { listMembersService } from "@/services/org.service";

export async function GET(req: NextRequest) {
  const resolved = await resolveTenantContext(req);
  if (!resolved.ok) return authErrorResponse(resolved);
  try {
    const members = await listMembersService(resolved.ctx);
    return NextResponse.json({ members });
  } catch (err) {
    return handleApiError(err);
  }
}
