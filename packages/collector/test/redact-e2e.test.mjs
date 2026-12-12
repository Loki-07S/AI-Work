import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { normalizeCursorHook } from "../../core/dist/index.js";
import {
  ensureProject,
  listEventsForTask,
  listTasks,
  openSqlite,
  redactExistingLocalData,
  searchLocal,
} from "../../db/dist/index.js";
import { buildPushPayload } from "../../sync/dist/index.js";
import { buildDecisionEvidence } from "../../../apps/cli/dist/decide.js";
import { collectHookEvent, normalizeHookPayload } from "../dist/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOOK_JS = path.resolve(__dirname, "../../../apps/cli/dist/hook.js");
const BIN_JS = path.resolve(__dirname, "../../../apps/cli/dist/bin.js");

test("E2E hook.js: fake sk-ant key is redacted from .db, .db-wal, FTS, task title, push payload, and decide evidence", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiwork-e2e-redact-"));
  try {
    const fakeKey = "sk-ant-api03-FakeE2ETestKey9876543210abcdef";
    const payload = {
      hook_event_name: "beforeSubmitPrompt",
      conversation_id: "e2e-conv-1",
      generation_id: "e2e-gen-1",
      model_id: "cursor-grok-4.6",
      prompt: `Please configure Anthropic with ${fakeKey}`,
      workspace_roots: [dir],
    };

    const spoolDir = path.join(dir, "spool");
    const lockFile = path.join(dir, "ingestor.lock");
    fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, heartbeatAt: Date.now() }));
    const env = { ...process.env, AIWORK_SPOOL_DIR: spoolDir, AIWORK_INGESTOR_LOCK: lockFile };

    const stdout = execFileSync("node", [HOOK_JS, "--agent=cursor"], {
      input: JSON.stringify(payload),
      encoding: "utf8",
      env,
    });
    assert.deepEqual(JSON.parse(stdout), { continue: true });
    fs.unlinkSync(lockFile);
    execFileSync("node", [BIN_JS, "ingest-spool"], { encoding: "utf8", env });

    const client = openSqlite(dir);
    try {
      const project = ensureProject(client, dir);
      const tasks = listTasks(client, project.id);
      assert.equal(tasks.length, 1);
      assert.ok(!tasks[0].title.includes(fakeKey), "fake key must not appear in tasks.title");
      assert.match(tasks[0].title, /\[REDACTED:anthropic_key\]/);

      const evs = listEventsForTask(client, tasks[0].id, 50);
      assert.equal(evs.length, 1);
      assert.ok(evs[0].redactions > 0, "redactions count must be > 0");
      assert.equal(evs[0].redactionVersion, 1);
      assert.ok(!evs[0].payloadJson.includes(fakeKey));

      // FTS tables must not match the secret
      assert.equal(searchLocal(client, "FakeE2ETestKey9876543210abcdef", 10).length, 0);

      // Sync push payload must not contain the secret
      const push = buildPushPayload(client, project.id, null);
      assert.ok(!JSON.stringify(push).includes(fakeKey), "push payload must not contain secret");

      // Decide evidence must not contain the secret
      const evidence = buildDecisionEvidence(evs);
      assert.ok(!JSON.stringify(evidence).includes(fakeKey), "decide evidence must not contain secret");
    } finally {
      client.sqlite.close();
    }

    // Raw .db and .db-wal bytes must not contain the secret
    const dbPath = path.join(dir, ".aiwork", "aiwork.db");
    const walPath = dbPath + "-wal";
    assert.ok(!fs.readFileSync(dbPath).includes(fakeKey), "raw .db must not contain secret");
    if (fs.existsSync(walPath)) {
      assert.ok(!fs.readFileSync(walPath).includes(fakeKey), "raw .db-wal must not contain secret");
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("redactExistingLocalData scrubs legacy rows and raw .db / .db-wal files", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiwork-legacy-redact-"));
  const legacyKey = "sk-ant-api03-LegacyPlaintextKey1122334455";
  try {
    const client = openSqlite(dir);
    try {
      const project = ensureProject(client, dir);
      const taskId = "01LEGACY_TASK_0001";
      const runId = "01LEGACY_RUN_0001";
      const evId = "01LEGACY_EV_0001";
      const ts = Date.now();

      client.sqlite
        .prepare(`INSERT INTO tasks (id, project_id, title, status, source, created_at, updated_at) VALUES (?, ?, ?, 'open', 'auto', ?, ?)`)
        .run(taskId, project.id, `Use ${legacyKey}`, ts, ts);
      client.sqlite
        .prepare(`INSERT INTO tasks_fts (task_id, title) VALUES (?, ?)`)
        .run(taskId, `Use ${legacyKey}`);
      client.sqlite
        .prepare(`INSERT INTO agent_runs (id, task_id, project_id, agent, external_session_id, status, started_at, updated_at) VALUES (?, ?, ?, 'cursor', 'leg-1', 'running', ?, ?)`)
        .run(runId, taskId, project.id, ts, ts);
      client.sqlite
        .prepare(
          `INSERT INTO events (id, project_id, task_id, agent_run_id, type, ts, agent, summary, payload_json, raw_payload, is_derived, updated_at)
           VALUES (?, ?, ?, ?, 'USER_PROMPT', ?, 'cursor', ?, ?, ?, 0, ?)`
        )
        .run(
          evId,
          project.id,
          taskId,
          runId,
          ts,
          `Use ${legacyKey}`,
          JSON.stringify({ text: `Use ${legacyKey}` }),
          JSON.stringify({ prompt: `Use ${legacyKey}` }),
          ts
        );
      client.sqlite
        .prepare(`INSERT INTO events_fts (event_id, task_id, type, summary, payload_text, file_paths) VALUES (?, ?, 'USER_PROMPT', ?, ?, '')`)
        .run(evId, taskId, `Use ${legacyKey}`, `Use ${legacyKey}`);

      const res = redactExistingLocalData(client);
      assert.equal(res.tasksUpdated, 1);
      assert.equal(res.eventsUpdated, 1);
      assert.ok(res.valuesRedacted >= 4);
      assert.equal(searchLocal(client, "LegacyPlaintextKey1122334455", 10).length, 0);
    } finally {
      client.sqlite.close();
    }

    const dbPath = path.join(dir, ".aiwork", "aiwork.db");
    const walPath = dbPath + "-wal";
    assert.ok(!fs.readFileSync(dbPath).includes(legacyKey), "raw .db must not contain legacy key after VACUUM");
    if (fs.existsSync(walPath)) {
      assert.ok(!fs.readFileSync(walPath).includes(legacyKey), "raw .db-wal must not contain legacy key after wal_checkpoint(TRUNCATE)");
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("sensitive file edits and sensitive command outputs drop contents while keeping path/command", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiwork-sens-files-"));
  try {
    collectHookEvent("cursor", {
      hook_event_name: "afterFileEdit",
      conversation_id: "sens-1",
      file_path: path.join(dir, ".env.local"),
      edits: [{ old_string: "", new_string: "SECRET=super_secret_value_123" }],
      workspace_roots: [dir],
    });
    collectHookEvent("cursor", {
      hook_event_name: "afterShellExecution",
      conversation_id: "sens-1",
      command: "cat .env.local",
      output: "DATABASE_URL=postgres://user:pass@host/db",
      workspace_roots: [dir],
    });

    const client = openSqlite(dir);
    try {
      const project = ensureProject(client, dir);
      const tasks = listTasks(client, project.id);
      const evs = listEventsForTask(client, tasks[0].id, 20);
      const editEv = evs.find((e) => e.type === "FILE_EDIT");
      const cmdEv = evs.find((e) => e.type === "COMMAND");
      assert.ok(editEv && cmdEv);

      const editPayload = JSON.parse(editEv.payloadJson);
      assert.match(editPayload.path, /\.env\.local$/);
      assert.deepEqual(editPayload.edits, []);

      const cmdPayload = JSON.parse(cmdEv.payloadJson);
      assert.equal(cmdPayload.command, "cat .env.local");
      assert.equal(cmdPayload.outputTruncated, "[REDACTED:sensitive-file-output]");
    } finally {
      client.sqlite.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("regression: real session payloads without secrets produce identical normalized output", () => {
  const realPayloads = [
    {
      hook_event_name: "beforeSubmitPrompt",
      conversation_id: "289858b8-1acf-4e9e-873b-9fc50f6e8077",
      generation_id: "c2a092fd-5be8-44b1-ac87-d0a7d73cb5fb",
      model_id: "cursor-grok-4.6-medium",
      prompt: "what files are in the src folder",
    },
    {
      hook_event_name: "afterShellExecution",
      conversation_id: "289858b8-1acf-4e9e-873b-9fc50f6e8077",
      generation_id: "c2a092fd-5be8-44b1-ac87-d0a7d73cb5fb",
      command: 'Get-ChildItem -Path "c:\\Users\\Lokesh\\AI work\\aiwork" -Recurse',
      output: "apps/cli/src\npackages/core/src",
    },
    {
      hook_event_name: "afterAgentResponse",
      conversation_id: "289858b8-1acf-4e9e-873b-9fc50f6e8077",
      generation_id: "c2a092fd-5be8-44b1-ac87-d0a7d73cb5fb",
      text: "The project has 8 source folders under aiwork.",
    },
  ];

  for (const raw of realPayloads) {
    const withoutRedact = normalizeCursorHook(raw);
    const withRedact = normalizeHookPayload("cursor", raw);
    assert.equal(withRedact.length, withoutRedact.length);
    for (let i = 0; i < withoutRedact.length; i++) {
      assert.equal(withRedact[i].type, withoutRedact[i].type);
      assert.equal(withRedact[i].summary, withoutRedact[i].summary);
      assert.deepEqual(withRedact[i].payload, withoutRedact[i].payload);
      assert.equal(withRedact[i].redactions, 0);
    }
  }
});
