import { can } from "@aiwork/authz";
import type { SyncLevel } from "@aiwork/sync/sync-levels";
import { recordAudit } from "@/lib/audit";
import { getSql, type SqlClient } from "@/lib/db";
import type { TenantContext } from "@/lib/tenant";
import {
  addProjectRemoteRepo,
  getProjectActivityRepo,
  getProjectDetailRepo,
  getProjectFilesRepo,
  listProjectsRepo,
  listProjectTasksRepo,
  purgeProjectExcludedFieldsRepo,
  removeProjectRemoteRepo,
  resolveProjectRepo,
  updateProjectRepo,
  type ProjectTasksFilter,
} from "@/repos/project.repo";
import { ServiceError } from "./org.service";

export async function resolveProjectService(
  ctx: TenantContext,
  args: {
    remoteNormalized?: string | null;
    name: string;
    rootPath?: string;
    defaultBranch?: string | null;
    createIfMissing?: boolean;
  },
  sqlOverride?: SqlClient
) {
  if (!can(ctx.role, "project:create")) {
    throw new ServiceError(403, "Forbidden");
  }
  const res = await resolveProjectRepo(ctx.orgId, ctx.userId, args, sqlOverride);
  if (res.created && res.project) {
    await recordAudit(sqlOverride ?? getSql(), {
      orgId: ctx.orgId,
      actorUserId: ctx.userId,
      action: "project.created",
      targetType: "project",
      targetId: String((res.project as { id: string }).id),
      metadata: { name: args.name, remoteNormalized: args.remoteNormalized ?? null },
      ip: ctx.ip,
    });
  }
  return res;
}

export async function listProjectsService(ctx: TenantContext, sqlOverride?: SqlClient) {
  if (!can(ctx.role, "org:view")) {
    throw new ServiceError(403, "Forbidden");
  }
  return listProjectsRepo(ctx.orgId, sqlOverride);
}

export async function getProjectDetailService(
  ctx: TenantContext,
  projectId: string,
  sqlOverride?: SqlClient
) {
  if (!can(ctx.role, "org:view")) {
    throw new ServiceError(403, "Forbidden");
  }
  const res = await getProjectDetailRepo(ctx.orgId, projectId, sqlOverride);
  if (!res) throw new ServiceError(404, "Project not found");
  return res;
}

export async function updateProjectService(
  ctx: TenantContext,
  projectId: string,
  patch: {
    name?: string;
    syncLevel?: SyncLevel;
    defaultBranch?: string | null;
    archived?: boolean;
    purgeExcluded?: boolean;
  },
  sqlOverride?: SqlClient
) {
  if (patch.syncLevel !== undefined && !can(ctx.role, "project:set_sync_level")) {
    throw new ServiceError(403, "Forbidden");
  }
  if (patch.archived !== undefined && !can(ctx.role, "project:archive")) {
    throw new ServiceError(403, "Forbidden");
  }
  if ((patch.name !== undefined || patch.defaultBranch !== undefined) && !can(ctx.role, "project:update")) {
    throw new ServiceError(403, "Forbidden");
  }

  const updated = await updateProjectRepo(
    ctx.orgId,
    projectId,
    {
      name: patch.name,
      syncLevel: patch.syncLevel,
      defaultBranch: patch.defaultBranch,
      archivedAt: patch.archived === undefined ? undefined : patch.archived ? Date.now() : null,
    },
    sqlOverride
  );
  if (!updated) throw new ServiceError(404, "Project not found");

  let purgedCount = 0;
  if (patch.purgeExcluded && patch.syncLevel && patch.syncLevel !== "full") {
    purgedCount = await purgeProjectExcludedFieldsRepo(
      ctx.orgId,
      projectId,
      patch.syncLevel,
      sqlOverride
    );
  }

  await recordAudit(sqlOverride ?? getSql(), {
    orgId: ctx.orgId,
    actorUserId: ctx.userId,
    action: "project.updated",
    targetType: "project",
    targetId: projectId,
    metadata: { ...patch, purgedCount },
    ip: ctx.ip,
  });

  return { project: updated, purgedCount };
}

export async function addProjectRemoteService(
  ctx: TenantContext,
  projectId: string,
  remoteNormalized: string,
  sqlOverride?: SqlClient
) {
  if (!can(ctx.role, "project:manage_remotes")) {
    throw new ServiceError(403, "Forbidden");
  }
  const row = await addProjectRemoteRepo(ctx.orgId, projectId, remoteNormalized.trim().toLowerCase(), sqlOverride);
  if (!row) throw new ServiceError(404, "Project not found");
  return row;
}

export async function removeProjectRemoteService(
  ctx: TenantContext,
  projectId: string,
  remoteId: string,
  sqlOverride?: SqlClient
) {
  if (!can(ctx.role, "project:manage_remotes")) {
    throw new ServiceError(403, "Forbidden");
  }
  const ok = await removeProjectRemoteRepo(ctx.orgId, projectId, remoteId, sqlOverride);
  if (!ok) throw new ServiceError(404, "Remote not found");
  return { ok: true };
}

export async function getProjectActivityService(
  ctx: TenantContext,
  projectId: string,
  opts: { cursor?: number; limit?: number } = {},
  sqlOverride?: SqlClient
) {
  if (!can(ctx.role, "org:view")) {
    throw new ServiceError(403, "Forbidden");
  }
  return getProjectActivityRepo(ctx.orgId, projectId, opts, sqlOverride);
}

export async function getProjectFilesService(
  ctx: TenantContext,
  projectId: string,
  limit = 100,
  sqlOverride?: SqlClient
) {
  if (!can(ctx.role, "org:view")) {
    throw new ServiceError(403, "Forbidden");
  }
  return getProjectFilesRepo(ctx.orgId, projectId, limit, sqlOverride);
}

export async function listProjectTasksService(
  ctx: TenantContext,
  projectId: string,
  filters: ProjectTasksFilter = {},
  sqlOverride?: SqlClient
) {
  if (!can(ctx.role, "task:view")) {
    throw new ServiceError(403, "Forbidden");
  }
  return listProjectTasksRepo(ctx.orgId, projectId, filters, sqlOverride);
}
