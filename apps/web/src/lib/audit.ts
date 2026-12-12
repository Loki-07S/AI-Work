import { newId, nowMs, type SqlClient } from "./db";

export async function recordAudit(
  db: SqlClient,
  args: {
    orgId: string;
    actorUserId: string | null;
    action: string;
    targetType?: string | null;
    targetId?: string | null;
    metadata?: Record<string, unknown> | null;
    ip?: string | null;
  }
): Promise<void> {
  await db`
    INSERT INTO audit_log (
      id, org_id, actor_user_id, action, target_type, target_id, metadata_json, ip, created_at
    ) VALUES (
      ${newId()},
      ${args.orgId},
      ${args.actorUserId},
      ${args.action},
      ${args.targetType ?? null},
      ${args.targetId ?? null},
      ${args.metadata ? JSON.stringify(args.metadata) : null},
      ${args.ip ?? null},
      ${nowMs()}
    )
  `;
}
