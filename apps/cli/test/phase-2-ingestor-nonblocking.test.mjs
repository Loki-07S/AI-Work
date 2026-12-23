import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createTask, enqueueIntelligenceJob, ensureProject, openSqlite } from "@aiwork/db";
import { runIngestorCmd } from "../dist/ingestor.js";
import { writeSpoolEvent } from "../dist/spool.js";

test("Phase 2 ingestor: spool event ingestion continues while LLM request is deliberately delayed", async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "aiwork-ing-repo-"));
  const spoolDir = fs.mkdtempSync(path.join(os.tmpdir(), "aiwork-ing-spool-"));
  const lockFile = path.join(spoolDir, "ingestor.lock");
  process.env.AIWORK_SPOOL_DIR = spoolDir;
  process.env.AIWORK_INGESTOR_LOCK = lockFile;

  const origCwd = process.cwd();
  const origAnthropic = process.env.ANTHROPIC_API_KEY;
  const origGemini = process.env.GEMINI_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.GEMINI_API_KEY;
  try {
    const client = openSqlite(repo);
    const proj = ensureProject(client, repo);
    client.sqlite.prepare(`UPDATE projects SET sync_level = 'full' WHERE id = ?`).run(proj.id);
    const tId = createTask(client, proj.id, "Slow LLM test", "manual");
    const now = Date.now();
    client.sqlite.prepare(`INSERT INTO events (id, project_id, task_id, agent_run_id, type, ts, agent, summary, payload_json, updated_at) VALUES ('e1', ?, ?, 'r1', 'USER_PROMPT', ?, 'cursor', 'hi', '{"text":"hi"}', ?)`).run(proj.id, tId, now, now);
    client.sqlite.prepare(`INSERT INTO events (id, project_id, task_id, agent_run_id, type, ts, agent, summary, payload_json, updated_at) VALUES ('e2', ?, ?, 'r1', 'FILE_EDIT', ?, 'cursor', 'edit1', '{"path":"a.ts","edits":[{"old":"a","new":"b"}]}', ?)`).run(proj.id, tId, now + 10, now + 10);
    client.sqlite.prepare(`INSERT INTO events (id, project_id, task_id, agent_run_id, type, ts, agent, summary, payload_json, updated_at) VALUES ('e3', ?, ?, 'r1', 'FILE_EDIT', ?, 'cursor', 'edit2', '{"path":"b.ts","edits":[{"old":"c","new":"d"}]}', ?)`).run(proj.id, tId, now + 20, now + 20);
    client.sqlite.prepare(`UPDATE tasks SET status = 'done' WHERE id = ?`).run(tId);
    enqueueIntelligenceJob(client, { projectId: proj.id, taskId: tId, jobType: "decision_extract", eventsHash: "slowh", debounceMs: 0 });
    client.sqlite.close();

    let llmStarted = false;
    let llmFinished = false;
    const slowCaller = async () => {
      llmStarted = true;
      await new Promise((r) => setTimeout(r, 1500));
      llmFinished = true;
      return { text: '{"decisions":[]}', tokens: 10, model: "slow-mock" };
    };

    process.chdir(repo);
    const daemonPromise = runIngestorCmd({
      daemon: true,
      idleExitMs: 800,
      spoolDir,
      skipBackground: true,
      workerOpts: {
        caller: slowCaller,
        summaryFetch: async () => new Response(JSON.stringify({ content: [{ type: "text", text: '{"summary":"ok","cited_event_ids":["e1"]}' }] }), { status: 200 }),
        minProviderIntervalMs: 0,
      },
    });

    try {
    // Wait until slow LLM call has started
    const waitStart = Date.now();
    while (!llmStarted && Date.now() - waitStart < 3000) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(llmStarted, true);
    assert.equal(llmFinished, false);

    // Write a new spool event WHILE the slow LLM call is still pending
    writeSpoolEvent(
      "cursor",
      repo,
      {
        hook_event_name: "beforeSubmitPrompt",
        conversation_id: "conv-fast-during-llm",
        prompt: "Fast event during slow LLM",
        workspace_roots: [repo],
      },
      spoolDir
    );

    // Verify spool file is drained into SQLite BEFORE the 1500ms LLM call finishes!
    let ingestedBeforeLlm = false;
    const pollStart = Date.now();
    while (Date.now() - pollStart < 1200) {
      const c2 = openSqlite(repo);
      const row = c2.sqlite.prepare(`SELECT 1 FROM events WHERE summary LIKE '%Fast event during slow LLM%'`).get();
      c2.sqlite.close();
      if (row) {
        ingestedBeforeLlm = !llmFinished;
        break;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(ingestedBeforeLlm, true, "expected spool event to ingest while LLM request was still in flight");
    } finally {
      await daemonPromise;
    }
  } finally {
    process.chdir(origCwd);
    if (origAnthropic !== undefined) process.env.ANTHROPIC_API_KEY = origAnthropic;
    if (origGemini !== undefined) process.env.GEMINI_API_KEY = origGemini;
    delete process.env.AIWORK_SPOOL_DIR;
    delete process.env.AIWORK_INGESTOR_LOCK;
    fs.rmSync(repo, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
    fs.rmSync(spoolDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  }
});
