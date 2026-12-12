import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { handleApiError } from "@/lib/http";
import { authErrorResponse, resolveTenantContext } from "@/lib/tenant";
import {
  deleteTaskService,
  getTaskDetailService,
  updateTaskService,
} from "@/services/workspace.service";

const patchSchema = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    status: z.enum(["open", "done"]).optional(),
  })
  .refine((v) => v.title !== undefined || v.status !== undefined, {
    message: "title or status is required",
  });

export async function GET(
  req: NextRequest,
  context: { params: { id: string } }
) {
  const res = await resolveTenantContext(req);
  if (!res.ok) return authErrorResponse(res);

  try {
    const limitParam = Number(req.nextUrl.searchParams.get("limit") ?? 25);
    const limit = Number.isFinite(limitParam) ? Math.min(Math.max(1, limitParam), 100) : 25;
    const eventsOnly = req.nextUrl.searchParams.get("eventsOnly") === "1";
    const byTurn = req.nextUrl.searchParams.get("byTurn") === "1";
    const turnLimitParam = Number(req.nextUrl.searchParams.get("turnLimit") ?? 10);
    const turnLimit = Number.isFinite(turnLimitParam) ? Math.min(Math.max(1, turnLimitParam), 50) : 10;
    const cursor = req.nextUrl.searchParams.get("cursor");
    let cursorTs: number | undefined;
    let cursorId: string | undefined;
    if (cursor && cursor.includes(":")) {
      const [tsStr, idStr] = cursor.split(":", 2);
      const n = Number(tsStr);
      if (Number.isFinite(n) && idStr) {
        cursorTs = n;
        cursorId = idStr;
      }
    }

    const data = await getTaskDetailService(res.ctx, context.params.id, {
      limit,
      cursorTs,
      cursorId,
      eventsOnly,
      byTurn,
      turnLimit,
    });
    return NextResponse.json(data);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PATCH(
  req: NextRequest,
  context: { params: { id: string } }
) {
  const res = await resolveTenantContext(req);
  if (!res.ok) return authErrorResponse(res);

  try {
    const body = patchSchema.parse(await req.json().catch(() => ({})));
    const data = await updateTaskService(res.ctx, context.params.id, body);
    return NextResponse.json(data);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function DELETE(
  req: NextRequest,
  context: { params: { id: string } }
) {
  const res = await resolveTenantContext(req);
  if (!res.ok) return authErrorResponse(res);

  try {
    const data = await deleteTaskService(res.ctx, context.params.id);
    return NextResponse.json(data);
  } catch (err) {
    return handleApiError(err);
  }
}
