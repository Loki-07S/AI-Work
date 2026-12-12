import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/http";
import { resolveAuthenticatedUser } from "@/lib/tenant";
import { exportUserDataService } from "@/services/profile.service";

export async function GET(req: NextRequest) {
  const authUser = await resolveAuthenticatedUser(req);
  if (!authUser) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    const data = await exportUserDataService(authUser.userId);
    return new NextResponse(JSON.stringify(data, null, 2), {
      status: 200,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "content-disposition": 'attachment; filename="aiwork-export.json"',
      },
    });
  } catch (err) {
    return handleApiError(err);
  }
}
