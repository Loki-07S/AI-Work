import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { resolveAuthenticatedUser, verifyOrigin } from "@/lib/tenant";
import { handleApiError } from "@/lib/http";
import { createOrganizationService } from "@/services/org.service";

const Schema = z.object({
  name: z.string().min(2).max(80),
  slug: z
    .string()
    .min(2)
    .max(50)
    .regex(/^[a-z0-9-]+$/, "Slug must contain only lowercase letters, numbers, and hyphens"),
});

export async function POST(req: NextRequest) {
  try {
    if (!verifyOrigin(req)) {
      return NextResponse.json({ error: "invalid_origin" }, { status: 403 });
    }
    const authUser = await resolveAuthenticatedUser(req);
    if (!authUser) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

    const body = Schema.parse(await req.json());
    const org = await createOrganizationService({
      userId: authUser.userId,
      sessionHash: authUser.sessionHash,
      name: body.name,
      slug: body.slug,
      ip: authUser.ip,
    });
    return NextResponse.json({ ok: true, org });
  } catch (err) {
    return handleApiError(err);
  }
}
