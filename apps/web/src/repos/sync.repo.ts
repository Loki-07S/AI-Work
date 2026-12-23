import { can, type Role } from "@aiwork/authz";
import { sanitizeEventForSyncLevel, type SyncLevel } from "@aiwork/sync/sync-levels";
import { newId, nowMs, withTenantTx, type SqlClient } from "@/lib/db";
import { ServiceError } from "@/services/org.service";

type Row = Record<string, unknown>;

export type SyncPushInput = {
  project: { id: string; name: string; rootPath: string; gitRemote?: string | null };
  tasks: Row[];
  agentRuns: Row[];
  events: Row[];
  checkpoints: Row[];
  decisions?: Row[];
  taskSummaries?: Row[];
  intelligenceStatus?: Row[];
};

export async function pushSyncRepo(
  orgId: string,
  userId: string,
  deviceId: string | null,
  role: Role,
  body: SyncPushInput,
  sqlOverride?: SqlClient
): Promise<{
  accepted: number;
  rejected: number;
  ignoredTaskUpdates: Array<{ taskId: string; reason: string }>;
  projectId: string;
  sync_level: SyncLevel;
}> {
  return withTenantTx(
    orgId,
    async (tx) => {
      const ts = nowMs();
      let accepted = 0;
      let rejected = 0;
      const ignoredTaskUpdates: Array<{ taskId: string; reason: string }> = [];

      // 1. Resolve project in this org (project_remotes -> projects.git_remote -> projects.id)
      const remote = body.project.gitRemote?.trim().toLowerCase() || null;
      let targetProjectId = body.project.id;
      let syncLevel: SyncLevel = "metadata_only";
      let foundExisting = false;

      if (remote) {
        const byRemote = await tx`
          SELECT p.id, p.sync_level
          FROM project_remotes pr
          JOIN projects p ON p.id = pr.project_id
          WHERE pr.org_id = ${orgId} AND pr.remote_normalized = ${remote}
          LIMIT 1
        `;
        if (byRemote[0]?.id) {
          targetProjectId = String(byRemote[0].id);
          syncLevel = (byRemote[0].sync_level as SyncLevel) ?? "metadata_only";
          foundExisting = true;
        }
      }

      if (!foundExisting && remote) {
        const byProjRemote = await tx`
          SELECT id, sync_level FROM projects
          WHERE org_id = ${orgId} AND git_remote = ${remote}
          ORDER BY created_at ASC LIMIT 1
        `;
        if (byProjRemote[0]?.id) {
          targetProjectId = String(byProjRemote[0].id);
          syncLevel = (byProjRemote[0].sync_level as SyncLevel) ?? "metadata_only";
          foundExisting = true;
        }
      }

      if (!foundExisting) {
        const existingProj = await tx`
          SELECT org_id, sync_level FROM projects WHERE id = ${body.project.id} LIMIT 1
        `;
        if (existingProj[0]) {
          if (existingProj[0].org_id !== orgId) {
            return {
              accepted: 0,
              rejected: 1,
              ignoredTaskUpdates,
              projectId: body.project.id,
              sync_level: "metadata_only",
            };
          }
          syncLevel = (existingProj[0].sync_level as SyncLevel) ?? "metadata_only";
          foundExisting = true;
        }
      }

      if (syncLevel === "local_only") {
        throw new ServiceError(403, "Project sync level is local_only");
      }

      if (!foundExisting) {
        await tx`
          INSERT INTO projects (
            id, org_id, owner_user_id, created_by, name, root_path,
            git_remote, sync_level, created_at, updated_at
          ) VALUES (
            ${targetProjectId}, ${orgId}, ${userId}, ${userId}, ${body.project.name},
            ${body.project.rootPath}, ${remote}, 'metadata_only', ${ts}, ${ts}
          )
          ON CONFLICT (id) DO NOTHING
        `;
        if (remote) {
          await tx`
            INSERT INTO project_remotes (id, org_id, project_id, remote_normalized, created_at)
            VALUES (${newId()}, ${orgId}, ${targetProjectId}, ${remote}, ${ts})
            ON CONFLICT (org_id, remote_normalized) DO NOTHING
          `;
        }
      } else {
        await tx`UPDATE projects SET updated_at = ${ts} WHERE id = ${targetProjectId} AND org_id = ${orgId}`;
      }

      const validProjects = new Set<string>([body.project.id, targetProjectId]);
      const validTasks = new Set<string>();
      const validRuns = new Set<string>();
      const canModifyAnyTask = can(role, "task:rename_any");

      // 2. Tasks (author or owner/admin can update title/status; others can contribute runs)
      for (const t of body.tasks ?? []) {
        const id = String(t.id);
        const origProjId = String(t.project_id);
        if (!validProjects.has(origProjId)) {
          rejected++;
          continue;
        }
        const ex = await tx`
          SELECT org_id, project_id, created_by_user_id, title, status, updated_at
          FROM tasks WHERE id = ${id} LIMIT 1
        `;
        if (ex[0]) {
          if (ex[0].org_id !== orgId || ex[0].project_id !== targetProjectId) {
            rejected++;
            continue;
          }
          const isAuthor = ex[0].created_by_user_id === userId;
          const incomingUpdatedAt = Number(t.updated_at);
          const serverUpdatedAt = Number(ex[0].updated_at ?? 0);
          // Never let a stale sync un-merge a merged task or overwrite a newer server update
          const isStale = incomingUpdatedAt < serverUpdatedAt;
          const wouldUnmerge = ex[0].status === "merged" && String(t.status ?? "open") !== "merged";
          const nextTitle = String(t.title);
          const nextStatus = wouldUnmerge ? "merged" : String(t.status ?? "open");
          const changed = !isStale && (nextTitle !== ex[0].title || nextStatus !== ex[0].status);
          if (changed && !isAuthor && !canModifyAnyTask) {
            ignoredTaskUpdates.push({ taskId: id, reason: "forbidden" });
          } else if (changed) {
            await tx`
              UPDATE tasks
              SET title = ${nextTitle},
                  title_source = ${String(t.title_source ?? "prompt")},
                  status = ${nextStatus},
                  updated_at = ${incomingUpdatedAt}
              WHERE id = ${id} AND org_id = ${orgId}
            `;
            accepted++;
          }
          validTasks.add(id);
          continue;
        }

        await tx`
          INSERT INTO tasks (
            id, org_id, project_id, created_by_user_id, title, title_source,
            status, source, created_at, updated_at
          ) VALUES (
            ${id}, ${orgId}, ${targetProjectId}, ${userId}, ${String(t.title)},
            ${String(t.title_source ?? "prompt")},
            ${String(t.status ?? "open")}, ${String(t.source ?? "auto")},
            ${Number(t.created_at)}, ${Number(t.updated_at)}
          )
        `;
        validTasks.add(id);
        accepted++;
      }

      // 3. Agent Runs (server overwrites user_id & device_id; rejects if task outside org+project)
      for (const r of body.agentRuns ?? []) {
        const id = String(r.id);
        const taskId = String(r.task_id);
        const origProjId = String(r.project_id);
        if (!validProjects.has(origProjId)) {
          rejected++;
          continue;
        }
        if (!validTasks.has(taskId)) {
          const tRow = await tx`
            SELECT id FROM tasks
            WHERE id = ${taskId} AND org_id = ${orgId} AND project_id = ${targetProjectId}
            LIMIT 1
          `;
          if (!tRow[0]) {
            rejected++;
            continue;
          }
          validTasks.add(taskId);
        }
        const ex = await tx`SELECT org_id, user_id, task_id, updated_at FROM agent_runs WHERE id = ${id} LIMIT 1`;
        if (ex[0] && (ex[0].org_id !== orgId || (ex[0].user_id && ex[0].user_id !== userId))) {
          rejected++;
          continue;
        }
        const incomingRunUpdatedAt = Number(r.updated_at);
        const serverRunUpdatedAt = Number(ex[0]?.updated_at ?? 0);
        const runIsStale = Boolean(ex[0]) && incomingRunUpdatedAt < serverRunUpdatedAt;
        await tx`
          INSERT INTO agent_runs (
            id, org_id, task_id, project_id, user_id, device_id,
            agent, external_session_id, model, agent_model, git_branch, start_head_sha,
            status, started_at, ended_at, updated_at
          ) VALUES (
            ${id}, ${orgId}, ${taskId}, ${targetProjectId}, ${userId}, ${deviceId},
            ${String(r.agent)}, ${String(r.external_session_id)},
            ${r.model ? String(r.model) : null},
            ${r.model ? String(r.model) : null},
            ${r.git_branch ? String(r.git_branch) : null},
            ${r.start_head_sha ? String(r.start_head_sha) : null},
            ${String(r.status ?? "running")}, ${Number(r.started_at)},
            ${r.ended_at != null ? Number(r.ended_at) : null}, ${incomingRunUpdatedAt}
          )
          ON CONFLICT (id) DO UPDATE SET
            task_id = CASE
              WHEN agent_runs.updated_at > EXCLUDED.updated_at THEN agent_runs.task_id
              ELSE EXCLUDED.task_id
            END,
            status = EXCLUDED.status,
            ended_at = EXCLUDED.ended_at,
            model = EXCLUDED.model,
            agent_model = EXCLUDED.agent_model,
            updated_at = GREATEST(agent_runs.updated_at, EXCLUDED.updated_at)
          WHERE agent_runs.org_id = ${orgId} AND agent_runs.user_id = ${userId}
        `;
        if (ex[0] && ex[0].task_id !== taskId && !runIsStale) {
          await tx`
            UPDATE events
            SET task_id = ${taskId}, updated_at = ${ts}
            WHERE agent_run_id = ${id} AND org_id = ${orgId}
          `;
          await tx`
            UPDATE checkpoints
            SET task_id = ${taskId}, updated_at = ${ts}
            WHERE agent_run_id = ${id} AND org_id = ${orgId}
          `;
        }
        validRuns.add(id);
        accepted++;
      }

      // 4. Events (immutable: ON CONFLICT DO NOTHING; reject if id belongs to different run/user/org)
      for (const rawEv of body.events ?? []) {
        const id = String(rawEv.id);
        const origProjId = String(rawEv.project_id);
        const taskId = String(rawEv.task_id);
        const runId = String(rawEv.agent_run_id);
        if (!validProjects.has(origProjId)) {
          rejected++;
          continue;
        }
        if (!validTasks.has(taskId)) {
          const tRow = await tx`
            SELECT id FROM tasks
            WHERE id = ${taskId} AND org_id = ${orgId} AND project_id = ${targetProjectId}
            LIMIT 1
          `;
          if (!tRow[0]) {
            rejected++;
            continue;
          }
          validTasks.add(taskId);
        }
        if (!validRuns.has(runId) && runId !== "system") {
          const rRow = await tx`
            SELECT id FROM agent_runs
            WHERE id = ${runId} AND org_id = ${orgId} AND project_id = ${targetProjectId}
            LIMIT 1
          `;
          if (!rRow[0]) {
            rejected++;
            continue;
          }
          validRuns.add(runId);
        }

        const existingEv = await tx`
          SELECT org_id, agent_run_id, user_id FROM events WHERE id = ${id} LIMIT 1
        `;
        if (existingEv[0]) {
          if (
            existingEv[0].org_id !== orgId ||
            existingEv[0].agent_run_id !== runId ||
            (existingEv[0].user_id && existingEv[0].user_id !== userId)
          ) {
            rejected++;
          }
          // Immutable: never update an existing event
          continue;
        }

        // Enforce sync_level stripping on server regardless of what client sent
        const cleanEv = sanitizeEventForSyncLevel(rawEv, syncLevel);
        const summary = cleanEv.summary != null ? String(cleanEv.summary) : null;
        const payloadJson = String(cleanEv.payload_json ?? "{}");
        const tsvSource =
          syncLevel === "metadata_only"
            ? summary ?? ""
            : `${summary ?? ""} ${payloadJson}`;

        await tx`
          INSERT INTO events (
            id, org_id, project_id, task_id, agent_run_id, user_id, type, ts, agent,
            generation_id, parent_event_id, dedupe_key, summary,
            payload_json, raw_payload, is_derived, redactions, redaction_version,
            search_tsv, updated_at
          ) VALUES (
            ${id}, ${orgId}, ${targetProjectId}, ${taskId}, ${runId}, ${userId},
            ${String(cleanEv.type)}, ${Number(cleanEv.ts)}, ${String(cleanEv.agent)},
            ${cleanEv.generation_id ? String(cleanEv.generation_id) : null},
            ${cleanEv.parent_event_id ? String(cleanEv.parent_event_id) : null},
            ${cleanEv.dedupe_key ? String(cleanEv.dedupe_key) : null},
            ${summary},
            ${payloadJson},
            ${null},
            ${Number(cleanEv.is_derived ?? 0)},
            ${Number(cleanEv.redactions ?? 0)},
            ${Number(cleanEv.redaction_version ?? 1)},
            to_tsvector('english', ${tsvSource}),
            ${Number(cleanEv.updated_at)}
          )
          ON CONFLICT (id) DO NOTHING
        `;
        accepted++;
      }

      // 5. Checkpoints (attributed to ctx.userId)
      for (const c of body.checkpoints ?? []) {
        const id = String(c.id);
        const origProjId = String(c.project_id);
        const taskId = String(c.task_id);
        if (!validProjects.has(origProjId)) {
          rejected++;
          continue;
        }
        if (!validTasks.has(taskId)) {
          const tRow = await tx`
            SELECT id FROM tasks
            WHERE id = ${taskId} AND org_id = ${orgId} AND project_id = ${targetProjectId}
            LIMIT 1
          `;
          if (!tRow[0]) {
            rejected++;
            continue;
          }
          validTasks.add(taskId);
        }
        const ex = await tx`SELECT org_id FROM checkpoints WHERE id = ${id} LIMIT 1`;
        if (ex[0] && ex[0].org_id !== orgId) {
          rejected++;
          continue;
        }
        await tx`
          INSERT INTO checkpoints (
            id, org_id, project_id, task_id, agent_run_id, user_id, git_commit, git_branch,
            dirty, label, kind, trigger, event_seq, tree_hash, stats_json, skipped_json,
            created_at, updated_at
          ) VALUES (
            ${id}, ${orgId}, ${targetProjectId}, ${taskId},
            ${c.agent_run_id ? String(c.agent_run_id) : null},
            ${userId},
            ${String(c.git_commit)}, ${c.git_branch ? String(c.git_branch) : null},
            ${Number(c.dirty ?? 0)}, ${c.label ? String(c.label) : null},
            ${String(c.kind ?? "commit")},
            ${c.trigger ? String(c.trigger) : String(c.kind ?? "commit")},
            ${c.event_seq != null ? Number(c.event_seq) : null},
            ${c.tree_hash ? String(c.tree_hash) : null},
            ${c.stats_json ? String(c.stats_json) : null},
            ${c.skipped_json ? String(c.skipped_json) : null},
            ${Number(c.created_at)}, ${Number(c.updated_at)}
          )
          ON CONFLICT (id) DO NOTHING
        `;
        accepted++;
      }

      // 6. Decisions (author-attributed, gated by DECISIONS_VISIBLE_TO_TEAM on read/pull)
      for (const d of body.decisions ?? []) {
        const id = String(d.id ?? "");
        const taskId = String(d.task_id ?? "");
        if (!id || !taskId) continue;
        const ex = await tx`SELECT org_id, author_user_id FROM decisions WHERE id = ${id} LIMIT 1`.catch(() => []);
        if (ex[0] && (ex[0] as { org_id: string }).org_id !== orgId) {
          rejected++;
          continue;
        }
        await tx`
          INSERT INTO decisions (
            id, org_id, project_id, task_id, kind, text, status, confidence,
            verified, verdict, source_event_ids_json, evidence_json,
            author_user_id, task_events_hash, category, rationale, rationale_type,
            review_status, prompt_version, superseded_by, superseded_at,
            created_at, updated_at
          ) VALUES (
            ${id}, ${orgId}, ${targetProjectId}, ${taskId},
            ${String(d.kind ?? "decision")},
            ${String(d.text ?? "")},
            ${String(d.status ?? "proposed")},
            ${Number(d.confidence ?? 0.5)},
            ${Boolean(Number(d.verified ?? 0))},
            ${String(d.verdict ?? "pending")},
            ${String(d.source_event_ids_json ?? "[]")},
            ${d.evidence_json ? String(d.evidence_json) : null},
            ${userId},
            ${d.task_events_hash ? String(d.task_events_hash) : null},
            ${d.category ? String(d.category) : null},
            ${d.rationale ? String(d.rationale) : null},
            ${d.rationale_type ? String(d.rationale_type) : null},
            ${String(d.review_status ?? "unreviewed")},
            ${d.prompt_version ? String(d.prompt_version) : null},
            ${d.superseded_by ? String(d.superseded_by) : null},
            ${d.superseded_at != null ? Number(d.superseded_at) : null},
            ${Number(d.created_at ?? nowMs())},
            ${Number(d.updated_at ?? nowMs())}
          )
          ON CONFLICT (id) DO UPDATE SET
            status = CASE
              WHEN decisions.review_status IN ('accepted', 'rejected') AND EXCLUDED.review_status = 'unreviewed' THEN decisions.status
              ELSE EXCLUDED.status
            END,
            review_status = CASE
              WHEN decisions.review_status IN ('accepted', 'rejected') AND EXCLUDED.review_status = 'unreviewed' THEN decisions.review_status
              ELSE EXCLUDED.review_status
            END,
            text = EXCLUDED.text,
            confidence = EXCLUDED.confidence,
            verified = CASE
              WHEN decisions.verdict = 'supported' AND EXCLUDED.verdict = 'pending' THEN decisions.verified
              ELSE EXCLUDED.verified
            END,
            verdict = CASE
              WHEN decisions.verdict = 'supported' AND EXCLUDED.verdict = 'pending' THEN decisions.verdict
              ELSE EXCLUDED.verdict
            END,
            category = COALESCE(EXCLUDED.category, decisions.category),
            rationale = COALESCE(EXCLUDED.rationale, decisions.rationale),
            rationale_type = COALESCE(EXCLUDED.rationale_type, decisions.rationale_type),
            prompt_version = COALESCE(EXCLUDED.prompt_version, decisions.prompt_version),
            superseded_by = COALESCE(EXCLUDED.superseded_by, decisions.superseded_by),
            superseded_at = COALESCE(EXCLUDED.superseded_at, decisions.superseded_at),
            updated_at = GREATEST(decisions.updated_at, EXCLUDED.updated_at)
          WHERE (decisions.author_user_id IS NULL OR decisions.author_user_id = ${userId})
            AND EXCLUDED.updated_at >= decisions.updated_at
        `;
        accepted++;
      }

      // 7. Task summaries & intelligence status (sync-level aware)
      for (const s of body.taskSummaries ?? []) {
        const taskId = String(s.task_id ?? "");
        if (!taskId) continue;
        const summaryText = syncLevel === "full" ? String(s.summary_text ?? "") : "";
        const citedJson = syncLevel === "full" ? String(s.cited_event_ids_json ?? "[]") : "[]";
        const nextStepsJson = syncLevel === "full" && s.next_steps_json ? String(s.next_steps_json) : null;
        await tx`
          INSERT INTO task_summaries (
            task_id, org_id, project_id, events_hash, summary_text, cited_event_ids_json,
            model, prompt_version, next_steps_json, outcome_status, created_at, updated_at
          ) VALUES (
            ${taskId}, ${orgId}, ${targetProjectId}, ${String(s.events_hash ?? "")},
            ${summaryText}, ${citedJson},
            ${s.model ? String(s.model) : null},
            ${s.prompt_version ? String(s.prompt_version) : null},
            ${nextStepsJson},
            ${s.outcome_status ? String(s.outcome_status) : null},
            ${Number(s.created_at ?? ts)},
            ${Number(s.updated_at ?? ts)}
          )
          ON CONFLICT (task_id) DO UPDATE SET
            events_hash = EXCLUDED.events_hash,
            summary_text = CASE WHEN EXCLUDED.summary_text != '' THEN EXCLUDED.summary_text ELSE task_summaries.summary_text END,
            cited_event_ids_json = CASE WHEN EXCLUDED.cited_event_ids_json != '[]' THEN EXCLUDED.cited_event_ids_json ELSE task_summaries.cited_event_ids_json END,
            model = COALESCE(EXCLUDED.model, task_summaries.model),
            prompt_version = COALESCE(EXCLUDED.prompt_version, task_summaries.prompt_version),
            next_steps_json = COALESCE(EXCLUDED.next_steps_json, task_summaries.next_steps_json),
            outcome_status = COALESCE(EXCLUDED.outcome_status, task_summaries.outcome_status),
            updated_at = GREATEST(COALESCE(task_summaries.updated_at, 0), EXCLUDED.updated_at)
          WHERE task_summaries.org_id = ${orgId}
        `.catch(() => undefined);
        accepted++;
      }

      for (const tis of body.intelligenceStatus ?? []) {
        const taskId = String(tis.task_id ?? "");
        if (!taskId) continue;
        await tx`
          INSERT INTO task_intelligence_status (
            task_id, org_id, project_id, status, last_events_hash,
            last_processed_event_ts, last_processed_event_id, last_model, last_prompt_version,
            last_updated_at, last_error, pending_jobs_count, updated_at
          ) VALUES (
            ${taskId}, ${orgId}, ${targetProjectId}, ${String(tis.status ?? "idle")},
            ${tis.last_events_hash ? String(tis.last_events_hash) : null},
            ${tis.last_processed_event_ts != null ? Number(tis.last_processed_event_ts) : null},
            ${tis.last_processed_event_id ? String(tis.last_processed_event_id) : null},
            ${tis.last_model ? String(tis.last_model) : null},
            ${tis.last_prompt_version ? String(tis.last_prompt_version) : null},
            ${tis.last_updated_at != null ? Number(tis.last_updated_at) : null},
            ${tis.last_error ? String(tis.last_error) : null},
            ${Number(tis.pending_jobs_count ?? 0)},
            ${Number(tis.updated_at ?? ts)}
          )
          ON CONFLICT (task_id) DO UPDATE SET
            status = EXCLUDED.status,
            last_events_hash = COALESCE(EXCLUDED.last_events_hash, task_intelligence_status.last_events_hash),
            last_model = COALESCE(EXCLUDED.last_model, task_intelligence_status.last_model),
            last_prompt_version = COALESCE(EXCLUDED.last_prompt_version, task_intelligence_status.last_prompt_version),
            last_updated_at = COALESCE(EXCLUDED.last_updated_at, task_intelligence_status.last_updated_at),
            last_error = EXCLUDED.last_error,
            pending_jobs_count = EXCLUDED.pending_jobs_count,
            updated_at = EXCLUDED.updated_at
          WHERE task_intelligence_status.org_id = ${orgId}
            AND EXCLUDED.updated_at >= task_intelligence_status.updated_at
        `.catch(() => undefined);
        accepted++;
      }

      return {
        accepted,
        rejected,
        ignoredTaskUpdates,
        projectId: targetProjectId,
        sync_level: syncLevel,
      };
    },
    sqlOverride
  );
}

export async function pullSyncRepo(
  orgId: string,
  projectId: string,
  sinceNum: number,
  cursor?: string | null,
  limit = 200,
  sqlOverride?: SqlClient
) {
  return withTenantTx(
    orgId,
    async (tx) => {
      const owned = await tx`
        SELECT id, sync_level FROM projects WHERE id = ${projectId} AND org_id = ${orgId} LIMIT 1
      `;
      if (!owned[0]) return null;

      const syncLevel = (owned[0].sync_level as SyncLevel) ?? "metadata_only";
      if (syncLevel === "local_only") {
        return {
          project: { id: projectId, sync_level: syncLevel },
          tasks: [],
          agentRuns: [],
          events: [],
          checkpoints: [],
          nextCursor: null,
          hasMore: false,
        };
      }

      const safeLimit = Math.min(Math.max(1, limit), 500);
      const cursorTs = cursor ? Number(cursor) : sinceNum;
      const effectiveSince = Number.isFinite(cursorTs) ? cursorTs : sinceNum;

      const decisionsVisible = ["1", "true", "yes"].includes(
        String(process.env.DECISIONS_VISIBLE_TO_TEAM ?? "").trim().toLowerCase()
      );
      const [tasks, agentRuns, rawEvents, checkpoints, decisions, taskSummaries, intelligenceStatus] = await Promise.all([
        tx`
          SELECT id, project_id, created_by_user_id, title, title_source, status, source, created_at, updated_at
          FROM tasks
          WHERE project_id = ${projectId} AND org_id = ${orgId}
            AND deleted_at IS NULL AND updated_at > ${sinceNum}
          ORDER BY updated_at ASC
          LIMIT ${safeLimit}
        `,
        tx`
          SELECT id, task_id, project_id, user_id, device_id, agent, external_session_id,
                 model, agent_model, git_branch, start_head_sha, status, started_at, ended_at, updated_at
          FROM agent_runs
          WHERE project_id = ${projectId} AND org_id = ${orgId} AND updated_at > ${sinceNum}
          ORDER BY updated_at ASC
          LIMIT ${safeLimit}
        `,
        tx`
          SELECT id, project_id, task_id, agent_run_id, user_id, type, ts, agent,
                 generation_id, parent_event_id, dedupe_key, summary,
                 payload_json, is_derived, redactions, redaction_version, updated_at
          FROM events
          WHERE project_id = ${projectId} AND org_id = ${orgId} AND updated_at > ${effectiveSince}
          ORDER BY updated_at ASC
          LIMIT ${safeLimit + 1}
        `,
        tx`
          SELECT id, project_id, task_id, agent_run_id, user_id, git_commit, git_branch,
                 dirty, label, kind, trigger, event_seq, tree_hash, stats_json, skipped_json,
                 created_at, updated_at
          FROM checkpoints
          WHERE project_id = ${projectId} AND org_id = ${orgId} AND updated_at > ${sinceNum}
          ORDER BY updated_at ASC
          LIMIT ${safeLimit}
        `,
        decisionsVisible
          ? tx`
              SELECT id, project_id, task_id, kind, text, status, confidence, verified, verdict,
                     source_event_ids_json, evidence_json, author_user_id, task_events_hash,
                     category, rationale, rationale_type, review_status, prompt_version,
                     superseded_by, superseded_at, created_at, updated_at
              FROM decisions
              WHERE project_id = ${projectId} AND org_id = ${orgId} AND updated_at > ${sinceNum}
              ORDER BY updated_at ASC
              LIMIT ${safeLimit}
            `.catch(() => [])
          : Promise.resolve([]),
        tx`
          SELECT task_id, project_id, events_hash,
                 CASE WHEN ${syncLevel} = 'full' THEN summary_text ELSE '' END AS summary_text,
                 CASE WHEN ${syncLevel} = 'full' THEN cited_event_ids_json ELSE '[]' END AS cited_event_ids_json,
                 model, prompt_version,
                 CASE WHEN ${syncLevel} = 'full' THEN next_steps_json ELSE NULL END AS next_steps_json,
                 outcome_status, created_at, updated_at
          FROM task_summaries
          WHERE project_id = ${projectId} AND org_id = ${orgId} AND COALESCE(updated_at, created_at) > ${sinceNum}
          LIMIT ${safeLimit}
        `.catch(() => []),
        tx`
          SELECT task_id, project_id, status, last_events_hash, last_processed_event_ts,
                 last_processed_event_id, last_model, last_prompt_version, last_updated_at,
                 last_error, pending_jobs_count, updated_at
          FROM task_intelligence_status
          WHERE project_id = ${projectId} AND org_id = ${orgId} AND updated_at > ${sinceNum}
          LIMIT ${safeLimit}
        `.catch(() => []),
      ]);

      const hasMore = rawEvents.length > safeLimit;
      const pageEvents = hasMore ? rawEvents.slice(0, safeLimit) : rawEvents;
      const events = pageEvents.map((ev) =>
        sanitizeEventForSyncLevel(ev as Record<string, unknown>, syncLevel)
      );
      const nextCursor = hasMore
        ? String((pageEvents[pageEvents.length - 1] as { updated_at: number }).updated_at)
        : null;

      return {
        project: { id: projectId, sync_level: syncLevel },
        tasks,
        agentRuns,
        events,
        checkpoints,
        decisions,
        taskSummaries,
        intelligenceStatus,
        nextCursor,
        hasMore,
      };
    },
    sqlOverride
  );
}
