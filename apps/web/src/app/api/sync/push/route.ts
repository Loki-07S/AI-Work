import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { handleApiError } from "@/lib/http";
import { authErrorResponse, resolveTenantContext } from "@/lib/tenant";
import { pushSyncService } from "@/services/sync.service";

const syncPushSchema = z.object({
  project: z.object({
    id: z.string().min(1).max(128),
    name: z.string().min(1).max(200),
    rootPath: z.string().min(1).max(1024),
    gitRemote: z.string().max(512).nullable().optional(),
  }),
  tasks: z.array(z.record(z.unknown())).default([]),
  agentRuns: z.array(z.record(z.unknown())).default([]),
  events: z.array(z.record(z.unknown())).default([]),
  checkpoints: z.array(z.record(z.unknown())).default([]),
  decisions: z.array(z.record(z.unknown())).default([]),
  taskSummaries: z.array(z.record(z.unknown())).default([]),
  intelligenceStatus: z.array(z.record(z.unknown())).default([]),
});

export async function POST(req: NextRequest) {
  const res = await resolveTenantContext(req);
  if (!res.ok) return authErrorResponse(res);

  try {
    const body = syncPushSchema.parse(await req.json().catch(() => ({})));
    const result = await pushSyncService(res.ctx, body);
    return NextResponse.json(result);
  } catch (err) {
    return handleApiError(err);
  }
}
