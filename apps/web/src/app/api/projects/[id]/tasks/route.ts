import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { handleApiError } from "@/lib/http";
import { authErrorResponse, resolveTenantContext } from "@/lib/tenant";
import { listProjectTasksService } from "@/services/project.service";

const querySchema = z.object({
  userId: z.string().max(128).optional(),
  mine: z.enum(["1", "true"]).optional(),
  agent: z.string().max(64).optional(),
  status: z.string().max(32).optional(),
  branch: z.string().max(200).optional(),
  from: z.coerce.number().int().optional(),
  to: z.coerce.number().int().optional(),
  cursor: z.string().max(128).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

export async function GET(
  req: NextRequest,
  context: { params: { id: string } }
) {
  const res = await resolveTenantContext(req);
  if (!res.ok) return authErrorResponse(res);
  try {
    const sp = req.nextUrl.searchParams;
    const parsed = querySchema.parse({
      userId: sp.get("userId") || undefined,
      mine: sp.get("mine") || undefined,
      agent: sp.get("agent") || undefined,
      status: sp.get("status") || undefined,
      branch: sp.get("branch") || undefined,
      from: sp.get("from") || undefined,
      to: sp.get("to") || undefined,
      cursor: sp.get("cursor") || undefined,
      limit: sp.get("limit") || "25",
    });

    let cursorUpdatedAt: number | undefined;
    let cursorId: string | undefined;
    if (parsed.cursor && parsed.cursor.includes(":")) {
      const [tsStr, idStr] = parsed.cursor.split(":", 2);
      const n = Number(tsStr);
      if (Number.isFinite(n) && idStr) {
        cursorUpdatedAt = n;
        cursorId = idStr;
      }
    }

    const data = await listProjectTasksService(res.ctx, context.params.id, {
      userId: parsed.mine ? res.ctx.userId : parsed.userId,
      agent: parsed.agent,
      status: parsed.status,
      branch: parsed.branch,
      from: parsed.from,
      to: parsed.to,
      cursorUpdatedAt,
      cursorId,
      limit: parsed.limit,
    });
    return NextResponse.json(data);
  } catch (err) {
    return handleApiError(err);
  }
}
