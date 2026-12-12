import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { handleApiError } from "@/lib/http";
import {
  resolveAuthenticatedUser,
  SESSION_COOKIE_NAME,
} from "@/lib/tenant";
import {
  deleteAccountService,
  getProfileService,
  updateProfileService,
} from "@/services/profile.service";

const patchSchema = z.object({
  userId: z.string().optional(),
  displayName: z.string().optional(),
  email: z.string().optional(),
  timezone: z.string().max(64).optional(),
  theme: z.enum(["system", "light", "dark"]).optional(),
  showAllEvents: z.boolean().optional(),
  privateByDefault: z.boolean().optional(),
});

export async function GET(req: NextRequest) {
  const authUser = await resolveAuthenticatedUser(req);
  if (!authUser) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    const data = await getProfileService(authUser.userId, authUser.sessionHash);
    return NextResponse.json(data);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PATCH(req: NextRequest) {
  const authUser = await resolveAuthenticatedUser(req);
  if (!authUser) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    const body = patchSchema.parse(await req.json().catch(() => ({})));
    const user = await updateProfileService(
      authUser.userId,
      body.userId,
      {
        displayName: body.displayName,
        email: body.email,
        timezone: body.timezone,
        theme: body.theme,
        showAllEvents: body.showAllEvents,
        privateByDefault: body.privateByDefault,
      }
    );
    return NextResponse.json({ user });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function DELETE(req: NextRequest) {
  const authUser = await resolveAuthenticatedUser(req);
  if (!authUser) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    await deleteAccountService(authUser.userId, authUser.ip);
    const res = NextResponse.json({ ok: true });
    res.cookies.delete(SESSION_COOKIE_NAME);
    return res;
  } catch (err) {
    return handleApiError(err);
  }
}
