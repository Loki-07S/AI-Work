import { NextRequest, NextResponse } from "next/server";
import {
  resolveAuthenticatedUser,
  resolveTenantContext,
  SESSION_COOKIE_NAME,
  verifyOrigin,
} from "@/lib/tenant";
import { logoutService } from "@/services/auth.service";

export async function POST(req: NextRequest) {
  if (!verifyOrigin(req)) {
    return NextResponse.json({ error: "invalid_origin" }, { status: 403 });
  }
  const user = await resolveAuthenticatedUser(req);
  if (user) {
    const tenant = await resolveTenantContext(req, { allowBearer: false });
    await logoutService(user.sessionHash, {
      orgId: tenant.ok ? tenant.ctx.orgId : null,
      userId: user.userId,
      ip: user.ip,
    });
  }
  const res = NextResponse.json({ ok: true });
  res.cookies.delete(SESSION_COOKIE_NAME);
  return res;
}
