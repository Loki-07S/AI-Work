import { NextRequest, NextResponse } from "next/server";
import { authErrorResponse, resolveAuthenticatedUser, resolveTenantContext } from "@/lib/tenant";
import { handleApiError } from "@/lib/http";
import { leaveOrgService } from "@/services/org.service";
import { leaveCompanyFromProfileService } from "@/services/profile.service";

export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => ({}))) as { orgId?: string };
  if (body.orgId) {
    const authUser = await resolveAuthenticatedUser(req);
    if (!authUser) {
      return NextResponse.json({ error: "unauthorized" }, { status: 401 });
    }
    try {
      await leaveCompanyFromProfileService(authUser.userId, body.orgId, authUser.ip);
      return NextResponse.json({ ok: true });
    } catch (err) {
      return handleApiError(err);
    }
  }

  const resolved = await resolveTenantContext(req);
  if (!resolved.ok) return authErrorResponse(resolved);
  try {
    await leaveOrgService(resolved.ctx);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return handleApiError(err);
  }
}
