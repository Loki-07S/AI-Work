import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/http";
import { authErrorResponse, resolveTenantContext } from "@/lib/tenant";
import { getTeamOverviewService } from "@/services/team.service";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const res = await resolveTenantContext(req);
  if (!res.ok) return authErrorResponse(res);
  try {
    const data = await getTeamOverviewService(res.ctx);
    return NextResponse.json(data, {
      headers: { "cache-control": "no-store" },
    });
  } catch (err) {
    return handleApiError(err);
  }
}
