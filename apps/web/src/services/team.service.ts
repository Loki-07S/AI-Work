import { can } from "@aiwork/authz";
import type { SqlClient } from "@/lib/db";
import type { TenantContext } from "@/lib/tenant";
import {
  getMemberTasksRepo,
  getTeamOverviewRepo,
  searchOrgRepo,
  type SearchOrgFilters,
} from "@/repos/team.repo";
import { ServiceError } from "./org.service";

export async function getTeamOverviewService(ctx: TenantContext, sqlOverride?: SqlClient) {
  if (!can(ctx.role, "org:view")) {
    throw new ServiceError(403, "Forbidden");
  }
  return getTeamOverviewRepo(ctx.orgId, sqlOverride);
}

export async function searchOrgService(
  ctx: TenantContext,
  filters: SearchOrgFilters,
  sqlOverride?: SqlClient
) {
  if (!can(ctx.role, "org:view")) {
    throw new ServiceError(403, "Forbidden");
  }
  return searchOrgRepo(ctx.orgId, filters, sqlOverride);
}

export async function getMemberTasksService(
  ctx: TenantContext,
  targetUserId: string,
  sqlOverride?: SqlClient
) {
  if (!can(ctx.role, "org:view")) {
    throw new ServiceError(403, "Forbidden");
  }
  const data = await getMemberTasksRepo(ctx.orgId, targetUserId, sqlOverride);
  if (!data.member) throw new ServiceError(404, "Member not found");
  return data;
}
