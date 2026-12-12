import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { handleApiError } from "@/lib/http";
import { authErrorResponse, resolveTenantContext } from "@/lib/tenant";
import { listProjectsService, resolveProjectService } from "@/services/project.service";

const createSchema = z.object({
  name: z.string().trim().min(1).max(200),
  remoteNormalized: z.string().trim().max(512).nullable().optional(),
  rootPath: z.string().max(1024).optional(),
  defaultBranch: z.string().trim().max(128).nullable().optional(),
});

export async function GET(req: NextRequest) {
  const res = await resolveTenantContext(req);
  if (!res.ok) return authErrorResponse(res);
  try {
    const projects = await listProjectsService(res.ctx);
    return NextResponse.json({ projects });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  const res = await resolveTenantContext(req);
  if (!res.ok) return authErrorResponse(res);
  try {
    const body = createSchema.parse(await req.json().catch(() => ({})));
    const result = await resolveProjectService(res.ctx, { ...body, createIfMissing: true });
    return NextResponse.json(result, { status: result.created ? 201 : 200 });
  } catch (err) {
    return handleApiError(err);
  }
}
