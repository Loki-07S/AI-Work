import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { authErrorResponse, resolveTenantContext } from "@/lib/tenant";
import { handleApiError } from "@/lib/http";
import { deleteOrgService, renameOrgService } from "@/services/org.service";

const RenameSchema = z.object({ name: z.string().min(2).max(80) });
const DeleteSchema = z.object({ confirmName: z.string().min(1) });

export async function PATCH(req: NextRequest) {
  const resolved = await resolveTenantContext(req);
  if (!resolved.ok) return authErrorResponse(resolved);
  try {
    const body = RenameSchema.parse(await req.json());
    await renameOrgService(resolved.ctx, body.name);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function DELETE(req: NextRequest) {
  const resolved = await resolveTenantContext(req);
  if (!resolved.ok) return authErrorResponse(resolved);
  try {
    const body = DeleteSchema.parse(await req.json());
    await deleteOrgService(resolved.ctx, body.confirmName);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return handleApiError(err);
  }
}
