import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { handleApiError } from "@/lib/http";
import { authErrorResponse, resolveTenantContext } from "@/lib/tenant";
import { getDashboardService } from "@/services/workspace.service";

const querySchema = z.object({
  q: z.string().max(200).optional(),
  projectId: z.string().max(128).optional(),
});

export async function GET(req: NextRequest) {
  const res = await resolveTenantContext(req);
  if (!res.ok) return authErrorResponse(res);

  try {
    const parsed = querySchema.parse({
      q: req.nextUrl.searchParams.get("q")?.trim() || undefined,
      projectId: req.nextUrl.searchParams.get("projectId")?.trim() || undefined,
    });
    const data = await getDashboardService(res.ctx, parsed);
    return NextResponse.json({
      user: {
        id: res.ctx.userId,
        email: res.ctx.email,
        orgId: res.ctx.orgId,
        orgName: res.ctx.orgName,
        role: res.ctx.role,
      },
      ...data,
    });
  } catch (err) {
    return handleApiError(err);
  }
}
