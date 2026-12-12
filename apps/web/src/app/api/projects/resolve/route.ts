import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { handleApiError } from "@/lib/http";
import { authErrorResponse, resolveTenantContext } from "@/lib/tenant";
import { resolveProjectService } from "@/services/project.service";

const resolveSchema = z.object({
  remoteNormalized: z.string().trim().max(512).nullable().optional(),
  name: z.string().trim().min(1).max(200),
  rootPath: z.string().max(1024).optional(),
  defaultBranch: z.string().trim().max(128).nullable().optional(),
  createIfMissing: z.boolean().optional(),
});

export async function POST(req: NextRequest) {
  const res = await resolveTenantContext(req);
  if (!res.ok) return authErrorResponse(res);
  try {
    const body = resolveSchema.parse(await req.json().catch(() => ({})));
    const result = await resolveProjectService(res.ctx, body);
    return NextResponse.json(result);
  } catch (err) {
    return handleApiError(err);
  }
}
