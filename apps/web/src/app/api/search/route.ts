import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { handleApiError } from "@/lib/http";
import { authErrorResponse, resolveTenantContext } from "@/lib/tenant";
import { searchOrgService } from "@/services/team.service";

const querySchema = z.object({
  q: z.string().max(200).optional(),
  projectId: z.string().max(128).optional(),
  userId: z.string().max(128).optional(),
  agent: z.string().max(64).optional(),
  branch: z.string().max(200).optional(),
  file: z.string().max(512).optional(),
  type: z.string().max(64).optional(),
  from: z.coerce.number().int().optional(),
  to: z.coerce.number().int().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export async function GET(req: NextRequest) {
  const res = await resolveTenantContext(req);
  if (!res.ok) return authErrorResponse(res);
  try {
    const sp = req.nextUrl.searchParams;
    const filters = querySchema.parse({
      q: sp.get("q") || undefined,
      projectId: sp.get("projectId") || undefined,
      userId: sp.get("userId") || undefined,
      agent: sp.get("agent") || undefined,
      branch: sp.get("branch") || undefined,
      file: sp.get("file") || undefined,
      type: sp.get("type") || undefined,
      from: sp.get("from") || undefined,
      to: sp.get("to") || undefined,
      limit: sp.get("limit") || "50",
    });
    const results = await searchOrgService(res.ctx, filters);
    return NextResponse.json({ results });
  } catch (err) {
    return handleApiError(err);
  }
}
