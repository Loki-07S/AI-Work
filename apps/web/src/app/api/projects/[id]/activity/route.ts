import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { handleApiError } from "@/lib/http";
import { authErrorResponse, resolveTenantContext } from "@/lib/tenant";
import { getProjectActivityService } from "@/services/project.service";

const querySchema = z.object({
  cursor: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});

export async function GET(
  req: NextRequest,
  context: { params: { id: string } }
) {
  const res = await resolveTenantContext(req);
  if (!res.ok) return authErrorResponse(res);
  try {
    const parsed = querySchema.parse({
      cursor: req.nextUrl.searchParams.get("cursor") || undefined,
      limit: req.nextUrl.searchParams.get("limit") || "30",
    });
    const data = await getProjectActivityService(res.ctx, context.params.id, parsed);
    return NextResponse.json(data);
  } catch (err) {
    return handleApiError(err);
  }
}
