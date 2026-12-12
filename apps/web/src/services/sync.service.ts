import { can } from "@aiwork/authz";
import type { SqlClient } from "@/lib/db";
import type { TenantContext } from "@/lib/tenant";
import { pullSyncRepo, pushSyncRepo, type SyncPushInput } from "@/repos/sync.repo";
import { ServiceError } from "./org.service";

export async function pushSyncService(
  ctx: TenantContext,
  body: SyncPushInput,
  sqlOverride?: SqlClient
) {
  if (!can(ctx.role, "project:create") || !can(ctx.role, "sync:own")) {
    throw new ServiceError(403, "Forbidden");
  }
  return pushSyncRepo(
    ctx.orgId,
    ctx.userId,
    ctx.deviceId,
    ctx.role,
    body,
    sqlOverride
  );
}

export async function pullSyncService(
  ctx: TenantContext,
  projectId: string,
  sinceNum: number,
  cursor?: string | null,
  limit = 200,
  sqlOverride?: SqlClient
) {
  if (!can(ctx.role, "task:view")) {
    throw new ServiceError(403, "Forbidden");
  }
  const data = await pullSyncRepo(ctx.orgId, projectId, sinceNum, cursor, limit, sqlOverride);
  if (!data) throw new ServiceError(404, "Project not found");
  return data;
}
