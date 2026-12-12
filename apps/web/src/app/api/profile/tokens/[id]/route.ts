import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/http";
import { resolveAuthenticatedUser } from "@/lib/tenant";
import { revokeMyTokenService } from "@/services/profile.service";

export async function DELETE(
  req: NextRequest,
  context: { params: { id: string } }
) {
  const authUser = await resolveAuthenticatedUser(req);
  if (!authUser) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    const res = await revokeMyTokenService(
      authUser.userId,
      context.params.id,
      authUser.ip
    );
    return NextResponse.json(res);
  } catch (err) {
    return handleApiError(err);
  }
}
