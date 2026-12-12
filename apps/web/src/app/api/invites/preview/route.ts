import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/http";
import { previewInviteService } from "@/services/invite.service";

export async function GET(req: NextRequest) {
  try {
    const token = req.nextUrl.searchParams.get("token")?.trim();
    if (!token) {
      return NextResponse.json({ error: "token required" }, { status: 400 });
    }
    const invite = await previewInviteService(token);
    if (!invite) {
      return NextResponse.json({ error: "Invite not found or expired" }, { status: 404 });
    }
    return NextResponse.json({
      invite: {
        id: invite.id,
        orgName: invite.org_name,
        role: invite.role,
      },
    });
  } catch (err) {
    return handleApiError(err);
  }
}
