import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { handleApiError } from "@/lib/http";
import { authErrorResponse, resolveTenantContext } from "@/lib/tenant";
import { pullSyncService } from "@/services/sync.service";

const pullQuerySchema = z.object({
  projectId: z.string().trim().min(1),
  since: z.coerce.number().int().min(0).default(0),
  cursor: z.string().max(64).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});

export async function GET(req: NextRequest) {
  const res = await resolveTenantContext(req);
  if (!res.ok) return authErrorResponse(res);

  try {
    const parsed = pullQuerySchema.parse({
      projectId: req.nextUrl.searchParams.get("projectId") ?? "",
      since: req.nextUrl.searchParams.get("since") ?? "0",
      cursor: req.nextUrl.searchParams.get("cursor") || undefined,
      limit: req.nextUrl.searchParams.get("limit") || "200",
    });
    const data = await pullSyncService(
      res.ctx,
      parsed.projectId,
      parsed.since,
      parsed.cursor,
      parsed.limit
    );
    return NextResponse.json(data);
  } catch (err) {
    return handleApiError(err);
  }
}
