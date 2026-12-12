import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { handleApiError } from "@/lib/http";
import { authErrorResponse, resolveTenantContext } from "@/lib/tenant";
import { getProjectDetailService, updateProjectService } from "@/services/project.service";
import { deleteProjectService } from "@/services/workspace.service";

const patchSchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  syncLevel: z.enum(["local_only", "metadata_only", "full"]).optional(),
  defaultBranch: z.string().trim().max(128).nullable().optional(),
  archived: z.boolean().optional(),
  purgeExcluded: z.boolean().optional(),
});

export async function GET(
  req: NextRequest,
  context: { params: { id: string } }
) {
  const res = await resolveTenantContext(req);
  if (!res.ok) return authErrorResponse(res);
  try {
    const data = await getProjectDetailService(res.ctx, context.params.id);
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
    const data = await updateProjectService(res.ctx, context.params.id, body);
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
    const data = await deleteProjectService(res.ctx, context.params.id);
    return NextResponse.json(data);
  } catch (err) {
    return handleApiError(err);
  }
}
