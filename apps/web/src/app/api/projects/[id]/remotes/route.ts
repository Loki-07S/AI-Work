import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { handleApiError } from "@/lib/http";
import { authErrorResponse, resolveTenantContext } from "@/lib/tenant";
import { addProjectRemoteService } from "@/services/project.service";

const schema = z.object({
  remoteNormalized: z.string().trim().min(3).max(512),
});

export async function POST(
  req: NextRequest,
  context: { params: { id: string } }
) {
  const res = await resolveTenantContext(req);
  if (!res.ok) return authErrorResponse(res);
  try {
    const body = schema.parse(await req.json().catch(() => ({})));
    const remote = await addProjectRemoteService(
      res.ctx,
      context.params.id,
      body.remoteNormalized
    );
    return NextResponse.json({ remote }, { status: 201 });
  } catch (err) {
    return handleApiError(err);
  }
}
