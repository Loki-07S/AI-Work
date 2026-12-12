import { NextRequest, NextResponse } from "next/server";
import {
  authErrorResponse,
  resolveAuthenticatedUser,
  resolveTenantContext,
} from "@/lib/tenant";
import { listMyOrgsService } from "@/services/org.service";

export async function GET(req: NextRequest) {
  // Support Bearer token (for `aiwork whoami`) or session cookie
  const authHeader = req.headers.get("authorization");
  if (authHeader?.startsWith("Bearer ")) {
    const resolved = await resolveTenantContext(req, { allowCookie: false, allowBearer: true });
    if (!resolved.ok) return authErrorResponse(resolved);
    return NextResponse.json({
      user: {
        id: resolved.ctx.userId,
        email: resolved.ctx.email,
        name: resolved.ctx.name,
      },
      activeOrg: {
        id: resolved.ctx.orgId,
        name: resolved.ctx.orgName,
        role: resolved.ctx.role,
      },
      orgs: [
        {
          id: resolved.ctx.orgId,
          name: resolved.ctx.orgName,
          role: resolved.ctx.role,
        },
      ],
    });
  }

  const authUser = await resolveAuthenticatedUser(req);
  if (!authUser) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const orgs = (await listMyOrgsService(authUser.userId)) as unknown as Array<{
    id: string;
    name: string;
    slug: string;
    plan: string;
    role: "owner" | "admin" | "member";
  }>;
  const activeOrg =
    orgs.find((o) => o.id === authUser.activeOrgId) ?? orgs[0] ?? null;

  return NextResponse.json({
    user: {
      id: authUser.userId,
      email: authUser.email,
      name: authUser.name,
    },
    activeOrg: activeOrg
      ? { id: activeOrg.id, name: activeOrg.name, role: activeOrg.role }
      : null,
    orgs,
  });
}
