import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { handleApiError } from "@/lib/http";
import { authErrorResponse, resolveTenantContext } from "@/lib/tenant";
import { detachRunService } from "@/services/workspace.service";

const schema = z.object({
  runId: z.string().min(1),
});

export async function POST(
  req: NextRequest,
  context: { params: { id: string } }
) {
  const res = await resolveTenantContext(req);
  if (!res.ok) return authErrorResponse(res);

  try {
    const body = schema.parse(await req.json().catch(() => ({})));
    const out = await detachRunService(res.ctx, context.params.id, body.runId);
    return NextResponse.json(out);
  } catch (err) {
    return handleApiError(err);
  }
}
