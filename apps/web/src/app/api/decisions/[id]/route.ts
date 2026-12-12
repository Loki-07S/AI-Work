import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { can } from "@aiwork/authz";
import { handleApiError } from "@/lib/http";
import { nowMs, withTenantTx } from "@/lib/db";
import { authErrorResponse, resolveTenantContext } from "@/lib/tenant";

const patchSchema = z.object({
  action: z.enum(["confirm", "reject", "edit"]),
  text: z.string().trim().min(1).max(500).optional(),
});

export async function PATCH(
  req: NextRequest,
  context: { params: { id: string } }
) {
  const res = await resolveTenantContext(req);
  if (!res.ok) return authErrorResponse(res);

  try {
    const body = patchSchema.parse(await req.json().catch(() => ({})));
    if (body.action === "edit" && !body.text) {
      return NextResponse.json({ error: "text is required for edit" }, { status: 400 });
    }

    const updated = await withTenantTx(res.ctx.orgId, async (tx) => {
      const rows = await tx`
        SELECT d.id, d.text, d.author_user_id, t.created_by_user_id
        FROM decisions d
        JOIN tasks t ON t.id = d.task_id
        WHERE d.id = ${context.params.id} AND d.org_id = ${res.ctx.orgId}
        LIMIT 1
      `;
      const row = rows[0] as
        | { id: string; text: string; author_user_id: string | null; created_by_user_id: string | null }
        | undefined;
      if (!row) return { status: 404 as const };

      const ownerId = row.author_user_id ?? row.created_by_user_id;
      const allowed =
        can(res.ctx.role, "task:rename_any") ||
        can(res.ctx.role, "task:rename_own", {
          actorUserId: res.ctx.userId,
          resourceOwnerUserId: ownerId,
        });
      if (!allowed) return { status: 403 as const };

      const nextStatus =
        body.action === "confirm" ? "confirmed" : body.action === "reject" ? "rejected" : "edited";
      const nextText = body.action === "edit" && body.text ? body.text : row.text;
      const ts = nowMs();

      await tx`
        UPDATE decisions
        SET status = ${nextStatus}, text = ${nextText}, updated_at = ${ts}
        WHERE id = ${row.id} AND org_id = ${res.ctx.orgId}
      `;
      return {
        status: 200 as const,
        decision: { id: row.id, status: nextStatus, text: nextText, updated_at: ts },
      };
    });

    if (updated.status === 404) {
      return NextResponse.json({ error: "Decision not found" }, { status: 404 });
    }
    if (updated.status === 403) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }
    return NextResponse.json({ ok: true, decision: updated.decision });
  } catch (err) {
    return handleApiError(err);
  }
}
