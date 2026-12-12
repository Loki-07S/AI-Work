import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { clientIp } from "@/lib/tenant";
import { handleApiError } from "@/lib/http";
import { pollDeviceTokenService } from "@/services/device.service";

const Schema = z.object({
  device_code: z.string().min(10).max(512),
});

export async function POST(req: NextRequest) {
  try {
    const body = Schema.parse(await req.json());
    const result = await pollDeviceTokenService(body.device_code, clientIp(req));
    if (result.status !== 200) {
      return NextResponse.json({ error: result.error }, { status: result.status });
    }
    return NextResponse.json({
      access_token: result.access_token,
      token_type: result.token_type,
      org_id: result.org_id,
    });
  } catch (err) {
    return handleApiError(err);
  }
}
