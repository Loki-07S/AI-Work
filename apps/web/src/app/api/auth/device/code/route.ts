import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { handleApiError } from "@/lib/http";
import { createDeviceCodeService } from "@/services/device.service";

const Schema = z
  .object({
    deviceName: z.string().trim().min(1).max(120).optional(),
    os: z.string().trim().min(1).max(64).optional(),
  })
  .optional();

export async function POST(req: NextRequest) {
  try {
    const body = Schema.parse(await req.json().catch(() => ({})));
    const data = await createDeviceCodeService({
      deviceName: body?.deviceName,
      os: body?.os,
    });
    return NextResponse.json(data);
  } catch (err) {
    return handleApiError(err);
  }
}
