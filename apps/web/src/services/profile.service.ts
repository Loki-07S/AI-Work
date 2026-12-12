import { can, type Role } from "@aiwork/authz";
import { recordAudit } from "@/lib/audit";
import { getSql, type SqlClient } from "@/lib/db";
import {
  deleteAccountRepo,
  exportUserDataRepo,
  getProfileRepo,
  listUserOrgsWithOwnerCheckRepo,
  revokeOtherSessionsRepo,
  revokeSessionRepo,
  revokeUserTokenRepo,
  updateProfileRepo,
} from "@/repos/profile.repo";
import { countOwnersRepo, getMembershipRepo, removeMemberRepo } from "@/repos/org.repo";
import { ServiceError } from "./org.service";

export async function getProfileService(
  userId: string,
  currentSessionHash: string,
  sqlOverride?: SqlClient
) {
  const profile = await getProfileRepo(userId, currentSessionHash, sqlOverride);
  if (!profile) throw new ServiceError(404, "User not found");
  return profile;
}

export async function updateProfileService(
  actorUserId: string,
  targetUserId: string | undefined,
  input: {
    displayName?: string;
    email?: string;
    timezone?: string;
    theme?: "system" | "light" | "dark";
    showAllEvents?: boolean;
    privateByDefault?: boolean;
  },
  sqlOverride?: SqlClient
) {
  if (targetUserId && targetUserId !== actorUserId) {
    throw new ServiceError(403, "Forbidden: you can only edit your own profile");
  }
  if (input.email !== undefined) {
    throw new ServiceError(400, "Email cannot be changed");
  }

  let cleanDisplayName: string | undefined;
  if (input.displayName !== undefined) {
    const trimmed = input.displayName.trim();
    if (trimmed.length < 1 || trimmed.length > 60) {
      throw new ServiceError(400, "Display name must be between 1 and 60 characters");
    }
    cleanDisplayName = trimmed;
  }

  if (input.theme !== undefined && !["system", "light", "dark"].includes(input.theme)) {
    throw new ServiceError(400, "Invalid theme");
  }

  const updated = await updateProfileRepo(
    actorUserId,
    {
      displayName: cleanDisplayName,
      timezone: input.timezone?.trim() || undefined,
      theme: input.theme,
      showAllEvents: input.showAllEvents,
      privateByDefault: input.privateByDefault,
    },
    sqlOverride
  );
  if (!updated) throw new ServiceError(404, "User not found");
  return updated;
}

export async function revokeSessionService(
  actorUserId: string,
  sessionId: string,
  ip: string | null,
  sqlOverride?: SqlClient
) {
  const db = sqlOverride ?? getSql();
  const ok = await revokeSessionRepo(actorUserId, sessionId, db);
  if (!ok) throw new ServiceError(404, "Session not found");
  const orgs = await listUserOrgsWithOwnerCheckRepo(actorUserId, db);
  for (const o of orgs) {
    await recordAudit(db, {
      orgId: o.org_id,
      actorUserId,
      action: "session.revoked",
      targetType: "session",
      targetId: sessionId.slice(0, 12),
      ip,
    });
  }
  return { ok: true };
}

export async function revokeOtherSessionsService(
  actorUserId: string,
  currentSessionHash: string,
  ip: string | null,
  sqlOverride?: SqlClient
) {
  const db = sqlOverride ?? getSql();
  const count = await revokeOtherSessionsRepo(actorUserId, currentSessionHash, db);
  const orgs = await listUserOrgsWithOwnerCheckRepo(actorUserId, db);
  for (const o of orgs) {
    await recordAudit(db, {
      orgId: o.org_id,
      actorUserId,
      action: "session.revoked_others",
      targetType: "user",
      targetId: actorUserId,
      metadata: { count },
      ip,
    });
  }
  return { ok: true, count };
}

export async function revokeMyTokenService(
  actorUserId: string,
  tokenId: string,
  ip: string | null,
  sqlOverride?: SqlClient
) {
  const db = sqlOverride ?? getSql();
  const revoked = await revokeUserTokenRepo(actorUserId, tokenId, db);
  if (!revoked) throw new ServiceError(404, "Token not found");
  await recordAudit(db, {
    orgId: revoked.org_id,
    actorUserId,
    action: "token.revoked",
    targetType: "api_token",
    targetId: tokenId,
    ip,
  });
  return { ok: true };
}

export async function leaveCompanyFromProfileService(
  actorUserId: string,
  orgId: string,
  ip: string | null,
  sqlOverride?: SqlClient
) {
  const db = sqlOverride ?? getSql();
  const mem = (await getMembershipRepo(orgId, actorUserId, db)) as { role: Role } | null;
  if (!mem) throw new ServiceError(404, "Membership not found");
  const ownerCount = await countOwnersRepo(orgId, db);
  if (!can(mem.role, "org:leave", { ownerCount })) {
    throw new ServiceError(403, "Transfer ownership before leaving");
  }
  await removeMemberRepo(orgId, actorUserId, db);
  await recordAudit(db, {
    orgId,
    actorUserId,
    action: "member.left",
    targetType: "user",
    targetId: actorUserId,
    ip,
  });
  return { ok: true };
}

export async function exportUserDataService(actorUserId: string, sqlOverride?: SqlClient) {
  return exportUserDataRepo(actorUserId, sqlOverride);
}

export async function deleteAccountService(
  actorUserId: string,
  ip: string | null,
  sqlOverride?: SqlClient
) {
  const db = sqlOverride ?? getSql();
  const orgs = await listUserOrgsWithOwnerCheckRepo(actorUserId, db);
  const soleOwner = orgs.find((o) => o.role === "owner" && o.owner_count <= 1);
  if (soleOwner) {
    throw new ServiceError(403, "Transfer ownership before deleting your account");
  }
  await deleteAccountRepo(
    actorUserId,
    orgs.map((o) => o.org_id),
    ip,
    db
  );
  return { ok: true };
}
