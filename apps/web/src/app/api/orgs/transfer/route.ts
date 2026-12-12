import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { authErrorResponse, resolveTenantContext } from "@/lib/tenant";
import { handleApiError } from "@/lib/http";
import { transferOwnershipService } from "@/services/org.service";

const Schema = z.object({ targetUserId: z.string().min(1) });

export async function POST(req: NextRequest) {
  const resolved = await resolveTenantContext(req);
  if (!resolved.ok) return authErrorResponse(resolved);
  try {
    const body = Schema.parse(await req.json());
    await transferOwnershipService(resolved.ctx, body.targetUserId);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return handleApiError(err);
  }
}
