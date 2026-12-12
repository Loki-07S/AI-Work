import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { handleApiError } from "@/lib/http";
import { authErrorResponse, resolveTenantContext } from "@/lib/tenant";
import { mergeTasksService } from "@/services/workspace.service";

const mergeSchema = z.object({
  sourceTaskId: z.string().trim().min(1),
  targetTaskId: z.string().trim().min(1),
});

export async function POST(req: NextRequest) {
  const res = await resolveTenantContext(req);
  if (!res.ok) return authErrorResponse(res);

  try {
    const body = mergeSchema.parse(await req.json().catch(() => ({})));
    const data = await mergeTasksService(res.ctx, body.sourceTaskId, body.targetTaskId);
    return NextResponse.json(data);
  } catch (err) {
    return handleApiError(err);
  }
}
