import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createTask,
  ensureProject,
  findRelatedTasks,
  getActiveTaskId,
  getOrCreateRunForSession,
  insertNormalizedEvents,
  listEventsForTask,
  listTasks,
  listTasksWithMeta,
  mergeTasks,
  openSqlite,
  searchLocal,
  setActiveTaskId,
} from "../dist/index.js";

function withTempDb(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiwork-db-test-"));
  const client = openSqlite(dir);
  try {
    const project = ensureProject(client, dir);
    return fn(client, project.id);
  } finally {
    client.sqlite.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("first chat, follow-up, second chat, and manual pin across chats", () => {
  withTempDb((client, projectId) => {
    // 1. First chat creates auto task #1 and does NOT set active_task_id
    const res1 = insertNormalizedEvents(client, projectId, [
      {
        type: "USER_PROMPT",
        ts: 1000,
        agent: "cursor",
        externalSessionId: "conv-1",
        summary: "what files are in the src folder",
        payload: { text: "what files are in the src folder", attachmentPaths: [] },
        dedupeKey: "up-1",
      },
    ]);
    assert.equal(res1.inserted, 1);
    assert.equal(getActiveTaskId(client), null, "auto task must never set active_task_id");

    const tasksAfterChat1 = listTasks(client, projectId);
    assert.equal(tasksAfterChat1.length, 1);
    const task1 = tasksAfterChat1[0];
    assert.equal(task1.source, "auto");
    assert.equal(task1.title, "what files are in the src folder");

    // 2. Follow-up in the same chat (conv-1) stays in task1 and reuses run
    const followUpRun = getOrCreateRunForSession(client, {
      projectId,
      agent: "cursor",
      externalSessionId: "conv-1",
    });
    assert.equal(followUpRun.created, false);
    assert.equal(followUpRun.taskId, task1.id);

    insertNormalizedEvents(client, projectId, [
      {
        type: "AGENT_RESPONSE",
        ts: 2000,
        agent: "cursor",
        externalSessionId: "conv-1",
        summary: "Found 8 packages",
        payload: { text: "Found 8 packages" },
        dedupeKey: "ar-1",
      },
    ]);
    assert.equal(listTasks(client, projectId).length, 1);
    assert.equal(listEventsForTask(client, task1.id).length, 2);

    // 3. Second chat (conv-2) creates a separate auto task #2
    insertNormalizedEvents(client, projectId, [
      {
        type: "USER_PROMPT",
        ts: 3000,
        agent: "cursor",
        externalSessionId: "conv-2",
        summary: "Summarize dashboard route",
        payload: { text: "Summarize dashboard route", attachmentPaths: [] },
        dedupeKey: "up-2",
      },
    ]);
    assert.equal(getActiveTaskId(client), null, "second auto task must not set active_task_id");

    const tasksAfterChat2 = listTasks(client, projectId);
    assert.equal(tasksAfterChat2.length, 2);
    const task2 = tasksAfterChat2.find((t) => t.id !== task1.id);
    assert.ok(task2);
    assert.equal(task2.source, "auto");
    assert.equal(task2.title, "Summarize dashboard route");
    assert.equal(listEventsForTask(client, task2.id).length, 1);

    // 4. Manual pin across chats: conv-3 and conv-4 both attach to pinnedTaskId
    const pinnedTaskId = createTask(client, projectId, "Auth refactor", "manual");
    setActiveTaskId(client, pinnedTaskId);

    insertNormalizedEvents(client, projectId, [
      {
        type: "USER_PROMPT",
        ts: 4000,
        agent: "cursor",
        externalSessionId: "conv-3",
        summary: "Update login handler",
        payload: { text: "Update login handler", attachmentPaths: [] },
        dedupeKey: "up-3",
      },
      {
        type: "USER_PROMPT",
        ts: 5000,
        agent: "claude_code",
        externalSessionId: "conv-4",
        summary: "Add OAuth tests",
        payload: { text: "Add OAuth tests", attachmentPaths: [] },
        dedupeKey: "up-4",
      },
    ]);

    assert.equal(listTasks(client, projectId).length, 3);
    assert.equal(listEventsForTask(client, pinnedTaskId).length, 2);

    // Existing conv-1 still resolves to task1 even while pinnedTaskId is active
    const conv1Again = getOrCreateRunForSession(client, {
      projectId,
      agent: "cursor",
      externalSessionId: "conv-1",
    });
    assert.equal(conv1Again.created, false);
    assert.equal(conv1Again.taskId, task1.id);
  });
});

test("mergeTasks moves runs, events, FTS rows, and records a merge event", () => {
  withTempDb((client, projectId) => {
    insertNormalizedEvents(client, projectId, [
      {
        type: "USER_PROMPT",
        ts: 1000,
        agent: "cursor",
        externalSessionId: "conv-a",
        summary: "Initial feature prompt",
        payload: { text: "Initial feature prompt", attachmentPaths: [] },
        dedupeKey: "up-a",
      },
      {
        type: "USER_PROMPT",
        ts: 2000,
        agent: "cursor",
        externalSessionId: "conv-b",
        summary: "Follow-up edge case prompt",
        payload: { text: "Follow-up edge case prompt", attachmentPaths: [] },
        dedupeKey: "up-b",
      },
    ]);

    const allTasks = listTasks(client, projectId);
    assert.equal(allTasks.length, 2);
    const target = allTasks.find((t) => t.title === "Initial feature prompt");
    const source = allTasks.find((t) => t.title === "Follow-up edge case prompt");
    assert.ok(target && source);

    const merged = mergeTasks(client, source.id, target.id);
    assert.equal(merged.movedRuns, 1);
    assert.equal(merged.movedEvents, 1);

    // Source task has no remaining events and is marked merged
    assert.equal(listEventsForTask(client, source.id).length, 0);
    const updatedSource = listTasks(client, projectId).find((t) => t.id === source.id);
    assert.equal(updatedSource?.status, "merged");

    // Target task has original event + moved event + TASK_MERGED event
    const targetEvents = listEventsForTask(client, target.id);
    assert.equal(targetEvents.length, 3);
    const mergeEv = targetEvents.find((e) => e.type === "TASK_MERGED");
    assert.ok(mergeEv, "expected TASK_MERGED event on target task");
    const mergePayload = JSON.parse(mergeEv.payloadJson);
    assert.equal(mergePayload.sourceTaskId, source.id);
    assert.equal(mergePayload.targetTaskId, target.id);

    // FTS search finds the moved event under target.id
    const hits = searchLocal(client, "edge case", 10);
    assert.ok(hits.some((h) => h.taskId === target.id));
    assert.ok(!hits.some((h) => h.taskId === source.id));
  });
});

test("listTasksWithMeta classifies explorations vs tasks and findRelatedTasks scores overlap", () => {
  withTempDb((client, projectId) => {
    // Exploration: auto, open, read-only (no FILE_EDIT)
    insertNormalizedEvents(client, projectId, [
      {
        type: "USER_PROMPT",
        ts: 1000,
        agent: "cursor",
        externalSessionId: "exp-1",
        summary: "Inspect auth callback redirect",
        payload: { text: "Inspect auth callback redirect", attachmentPaths: [] },
        dedupeKey: "up-exp-1",
      },
      {
        type: "FILE_READ",
        ts: 1100,
        agent: "cursor",
        externalSessionId: "exp-1",
        summary: "read src/auth/callback.ts",
        payload: { path: "src/auth/callback.ts" },
        dedupeKey: "fr-exp-1",
      },
    ]);

    // Work task: has FILE_EDIT touching the same file + shared keyword "auth"
    insertNormalizedEvents(client, projectId, [
      {
        type: "USER_PROMPT",
        ts: 2000,
        agent: "cursor",
        externalSessionId: "work-1",
        summary: "Fix auth redirect bug",
        payload: { text: "Fix auth redirect bug", attachmentPaths: [] },
        dedupeKey: "up-work-1",
      },
      {
        type: "FILE_EDIT",
        ts: 2100,
        agent: "cursor",
        externalSessionId: "work-1",
        summary: "edit src/auth/callback.ts",
        payload: { path: "src/auth/callback.ts", edits: [{ old: "a", new: "b" }] },
        dedupeKey: "fe-work-1",
      },
    ]);

    const meta = listTasksWithMeta(client, projectId);
    assert.equal(meta.length, 2);
    const exp = meta.find((t) => t.title === "Inspect auth callback redirect");
    const work = meta.find((t) => t.title === "Fix auth redirect bug");
    assert.equal(exp?.kind, "exploration");
    assert.equal(work?.kind, "task");

    const related = findRelatedTasks(client, projectId, work.id);
    assert.equal(related.length, 1);
    assert.equal(related[0].taskId, exp.id);
    assert.deepEqual(related[0].sharedFiles, ["src/auth/callback.ts"]);
    assert.ok(related[0].sharedKeywords.includes("auth"));
    assert.ok(related[0].sharedKeywords.includes("redirect"));
    assert.ok(related[0].score >= 5);
  });
});

test("cross-agent unified timeline: Cursor and Claude Code under one pinned task", async () => {
  const { normalizeCursorHook, normalizeClaudeCodeHook } = await import("../../core/dist/index.js");

  withTempDb((client, projectId) => {
    const taskId = createTask(client, projectId, "Cross-agent auth work", "manual");
    setActiveTaskId(client, taskId);

    const cursorEvents = [
      ...normalizeCursorHook({
        hook_event_name: "beforeSubmitPrompt",
        conversation_id: "cursor-conv-1",
        generation_id: "gen-1",
        model_id: "cursor-grok-4.6",
        prompt: "Add JWT helper",
      }),
      ...normalizeCursorHook({
        hook_event_name: "afterFileEdit",
        conversation_id: "cursor-conv-1",
        generation_id: "gen-1",
        file_path: "/c:/repo/src/jwt.ts",
        edits: [{ old_string: "", new_string: "export function signJwt() {}" }],
      }),
    ];

    const claudeEvents = [
      ...normalizeClaudeCodeHook({
        hook_event_name: "UserPromptSubmit",
        session_id: "claude-sess-1",
        model: "claude-sonnet-4",
        prompt: "Write tests for signJwt",
      }),
      ...normalizeClaudeCodeHook({
        hook_event_name: "PostToolUse",
        session_id: "claude-sess-1",
        tool_name: "Bash",
        tool_input: { command: "npm test -- jwt" },
        tool_response: "2 passing",
      }),
      ...normalizeClaudeCodeHook({
        hook_event_name: "Stop",
        session_id: "claude-sess-1",
        last_assistant_message: "Added and verified JWT tests.",
      }),
    ];

    insertNormalizedEvents(client, projectId, [...cursorEvents, ...claudeEvents]);

    const events = listEventsForTask(client, taskId);
    const agents = new Set(events.map((e) => e.agent));
    assert.deepEqual([...agents].sort(), ["claude_code", "cursor"]);
    assert.ok(events.some((e) => e.type === "FILE_EDIT" && JSON.parse(e.payloadJson).path === "c:/repo/src/jwt.ts"));
    assert.ok(events.some((e) => e.type === "TEST" && e.agent === "claude_code"));
    assert.ok(events.some((e) => e.type === "AGENT_RESPONSE" && e.agent === "claude_code"));

    const searchHits = searchLocal(client, "signJwt", 10);
    assert.ok(searchHits.length >= 1);
    assert.ok(searchHits.every((h) => h.taskId === taskId));
  });
});
