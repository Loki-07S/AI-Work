import { newId, type NormalizedEvent } from "@aiwork/core";
import {
  createTask,
  ensureProject,
  createCheckpoint,
  insertDecisionEvent,
  insertNormalizedEvents,
  openSqlite,
  setActiveTaskId,
  type SqliteDb,
} from "@aiwork/db";
import path from "node:path";
import { pathToFileURL } from "node:url";

/**
 * Create a deterministic synthetic task of ~200 events for Phase 2 UI & test verification.
 */
export function seedLongTask(
  client: SqliteDb,
  projectId: string,
  baseTs = 1_796_800_000_000
): { taskId: string; eventCount: number } {
  const taskId = createTask(
    client,
    projectId,
    "Fix OAuth callback redirect and add session tests",
    "manual",
    "manual"
  );
  setActiveTaskId(client, taskId);

  const sessionId = "seed-long-task-session-1";
  const events: NormalizedEvent[] = [];
  let t = baseTs;
  const step = (ms = 1500) => {
    t += ms;
    return t;
  };

  const push = (
    type: NormalizedEvent["type"],
    summary: string,
    payload: Record<string, unknown>,
    agent: "cursor" | "claude_code" = "cursor"
  ) => {
    events.push({
      ts: step(1200),
      agent,
      externalSessionId: sessionId,
      type,
      summary,
      payload,
      dedupeKey: `seed-${taskId}-${events.length}`,
    });
  };

  // Turn 1: Read-only exploration (1 prompt + 24 reads + 12 tool calls + 2 thoughts + response)
  push("USER_PROMPT", "Investigate why OAuth login redirects to /home instead of /dashboard", {
    text: "Investigate why OAuth login redirects to /home instead of /dashboard",
  });
  for (let i = 0; i < 24; i++) {
    push("FILE_READ", `read src/auth/file-${i % 8}.ts`, { path: `src/auth/file-${i % 8}.ts` });
  }
  for (let i = 0; i < 12; i++) {
    push("TOOL_CALL", "Grep", { tool: "Grep", input: { pattern: "redirect" }, phase: "end" });
  }
  push("AGENT_RESPONSE", "[thought] Checking callback route and session cookie", {
    text: "Checking callback route and session cookie",
    kind: "thought",
  });
  push("AGENT_RESPONSE", "Found the redirect logic in src/auth/callback.ts.", {
    text: "Found the redirect logic in src/auth/callback.ts.",
  });

  // Turn 2: First edit attempt + failing test (1 prompt + 10 reads + 6 edits + failing CMD + TEST)
  push("USER_PROMPT", "Update callback.ts to use the state parameter and run auth tests", {
    text: "Update callback.ts to use the state parameter and run auth tests",
  });
  for (let i = 0; i < 10; i++) {
    push("FILE_READ", "read src/auth/callback.ts", { path: "src/auth/callback.ts" });
  }
  for (let i = 0; i < 6; i++) {
    push("FILE_EDIT", "edit src/auth/callback.ts", {
      path: "src/auth/callback.ts",
      edits: [{ old: "return '/home'", new: `return state.next || '/dashboard' // v${i}` }],
    });
  }
  push("COMMAND", "npm test -- auth", { command: "npm test -- auth", exitCode: 1 });
  push("TEST", "auth.test.ts failed", {
    command: "npm test -- auth",
    passed: false,
    exitCode: 1,
    outputTruncated: "FAIL auth.test.ts expected /dashboard received /home",
  });

  // Turn 3: Exploration + Restore + Second attempt + Checkpoint 1
  push("USER_PROMPT", "Restore and try reading next from signed state cookie", {
    text: "Restore and try reading next from signed state cookie",
  });
  for (let i = 0; i < 30; i++) {
    push("FILE_READ", `read src/lib/cookie-${i % 6}.ts`, { path: `src/lib/cookie-${i % 6}.ts` });
  }
  for (let i = 0; i < 20; i++) {
    push("TOOL_CALL", "Grep", { tool: "Grep", input: { pattern: "cookie" }, phase: "end" });
  }
  for (let i = 0; i < 8; i++) {
    push("FILE_EDIT", "edit src/auth/session.ts", {
      path: "src/auth/session.ts",
      edits: [{ old: "sameSite: 'strict'", new: "sameSite: 'lax'" }],
    });
  }
  push("COMMAND", "npm test -- auth", { command: "npm test -- auth", exitCode: 1 });
  push("TEST", "auth.test.ts failed", {
    command: "npm test -- auth",
    passed: false,
    exitCode: 1,
    outputTruncated: "FAIL open redirect check",
  });

  // Turn 4: Fix + pass + Checkpoint 2
  push("USER_PROMPT", "Validate relative redirect path and re-run tests", {
    text: "Validate relative redirect path and re-run tests",
  });
  for (let i = 0; i < 35; i++) {
    push("FILE_READ", `read src/auth/validate-${i % 5}.ts`, { path: `src/auth/validate-${i % 5}.ts` });
  }
  for (let i = 0; i < 25; i++) {
    push("TOOL_CALL", "Read", { tool: "Read", input: {}, phase: "end" });
  }
  for (let i = 0; i < 12; i++) {
    push("FILE_EDIT", "edit src/auth/redirect.ts", {
      path: "src/auth/redirect.ts",
      edits: [{ old: "return next", new: "return safePath(next)" }],
    });
  }
  push("COMMAND", "npm test -- auth", { command: "npm test -- auth", exitCode: 0 });
  push("TEST", "auth.test.ts passed", {
    command: "npm test -- auth",
    passed: true,
    exitCode: 0,
    outputTruncated: "PASS 12/12 tests",
  });

  // Turn 5: Finalize docs & verify full suite (~15 events)
  push("USER_PROMPT", "Run full test suite and finish up", {
    text: "Run full test suite and finish up",
  });
  for (let i = 0; i < 8; i++) {
    push("FILE_READ", "read README.md", { path: "README.md" });
  }
  push("FILE_EDIT", "edit README.md", { path: "README.md", edits: [{ old: "OAuth", new: "OAuth PKCE" }] });
  push("COMMAND", "npm test", { command: "npm test", exitCode: 0 });
  push("TEST", "full suite passed", { command: "npm test", passed: true, exitCode: 0, outputTruncated: "PASS" });
  push("TASK_COMPLETED", "agent run completed", { status: "completed" });

  insertNormalizedEvents(client, projectId, events);

  const runRow = client.sqlite
    .prepare(`SELECT id FROM agent_runs WHERE task_id = ? LIMIT 1`)
    .get(taskId) as { id: string };

  // Add a RESTORE event and 2 checkpoints + 1 decision
  const restoreId = newId();
  client.sqlite
    .prepare(
      `INSERT INTO events (id, project_id, task_id, agent_run_id, type, ts, agent, dedupe_key, summary, payload_json, is_derived, updated_at)
       VALUES (?, ?, ?, ?, 'RESTORE', ?, 'cursor', ?, ?, ?, 1, ?)`
    )
    .run(
      restoreId,
      projectId,
      taskId,
      runRow.id,
      baseTs + 90_000,
      `seed-restore-${taskId}`,
      "Restored to checkpoint efe5729 after failed redirect attempt",
      JSON.stringify({ checkpointId: "cp-1", gitCommit: "efe5729" }),
      baseTs + 90_000
    );

  createCheckpoint(client, {
    projectId,
    taskId,
    agentRunId: runRow.id,
    gitCommit: "efe5729abc1234567890",
    gitBranch: "feature/oauth-fix",
    dirty: false,
    label: "before cookie refactor",
  });
  createCheckpoint(client, {
    projectId,
    taskId,
    agentRunId: runRow.id,
    gitCommit: "9a8b7c6d5e4f3a2b1c0d",
    gitBranch: "feature/oauth-fix",
    dirty: false,
    label: "oauth redirect tests passing",
  });

  const firstEv = client.sqlite
    .prepare(`SELECT id FROM events WHERE task_id = ? ORDER BY ts ASC LIMIT 1`)
    .get(taskId) as { id: string };

  insertDecisionEvent(client, {
    projectId,
    taskId,
    agentRunId: runRow.id,
    agent: "cursor",
    text: "Read redirect target from signed state cookie and validate relative path.",
    sourceEventIds: [firstEv.id],
    confidence: 0.91,
  });

  const count = (
    client.sqlite.prepare(`SELECT COUNT(*) AS cnt FROM events WHERE task_id = ?`).get(taskId) as {
      cnt: number;
    }
  ).cnt;

  return { taskId, eventCount: count };
}

// CLI entrypoint when run directly via `pnpm seed:long-task`
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const rootArgIdx = process.argv.indexOf("--root");
  const rootDir =
    rootArgIdx >= 0 && process.argv[rootArgIdx + 1]
      ? path.resolve(process.argv[rootArgIdx + 1])
      : process.cwd();
  const client = openSqlite(rootDir);
  try {
    const proj = ensureProject(client, rootDir);
    const res = seedLongTask(client, proj.id);
    console.log(`Seeded task ${res.taskId} with ${res.eventCount} events in ${rootDir}`);
  } finally {
    client.sqlite.close();
  }
}
