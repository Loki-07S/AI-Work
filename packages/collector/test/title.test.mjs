import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  ensureProject,
  insertNormalizedEvents,
  listTasks,
  openSqlite,
  renameTask,
} from "../../db/dist/index.js";
import {
  generateTaskTitle,
  normalizeHookPayload,
  sanitizeGeneratedTitle,
} from "../dist/index.js";

async function withTempProject(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiwork-title-test-"));
  const client = openSqlite(dir);
  try {
    const project = ensureProject(client, dir);
    return await fn(client, project.id, dir);
  } finally {
    client.sqlite.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("no API key: placeholder remains and nothing throws", async () => {
  await withTempProject(async (client, projectId) => {
    const evs = normalizeHookPayload("cursor", {
      hook_event_name: "beforeSubmitPrompt",
      conversation_id: "t-nokey-1",
      prompt: "   Explain   how   the   CLI   architecture   works   across   all   packages   in   detail   ",
    });
    insertNormalizedEvents(client, projectId, evs);

    const task = listTasks(client, projectId)[0];
    assert.equal(task.titleSource, "prompt");
    assert.ok(task.title.length <= 60);
    assert.ok(task.title.endsWith("…"));

    const res = await generateTaskTitle(client, task.id, { apiKey: "", geminiApiKey: "" });
    assert.equal(res.updated, false);
    assert.equal(res.reason, "no_api_key");

    const after = listTasks(client, projectId)[0];
    assert.equal(after.title, task.title);
    assert.equal(after.titleSource, "prompt");
  });
});

test("AI success: title is replaced and title_source = 'ai'", async () => {
  await withTempProject(async (client, projectId) => {
    const evs = [
      ...normalizeHookPayload("cursor", {
        hook_event_name: "beforeSubmitPrompt",
        conversation_id: "t-ai-1",
        prompt: "users are being sent to /home instead of /dashboard after OAuth login",
      }),
      ...normalizeHookPayload("cursor", {
        hook_event_name: "afterFileEdit",
        conversation_id: "t-ai-1",
        file_path: "src/auth/callback.ts",
        edits: [{ old_string: "/home", new_string: "/dashboard" }],
      }),
    ];
    insertNormalizedEvents(client, projectId, evs);
    const task = listTasks(client, projectId)[0];

    let capturedBody = null;
    const mockFetch = async (_url, init) => {
      capturedBody = JSON.parse(init.body);
      return {
        ok: true,
        json: async () => ({
          content: [{ type: "text", text: "Fix OAuth login redirect to /dashboard" }],
        }),
      };
    };

    const res = await generateTaskTitle(client, task.id, {
      apiKey: "sk-ant-fake-mock",
      fetchImpl: mockFetch,
    });
    assert.equal(res.updated, true);
    assert.equal(res.title, "Fix OAuth login redirect to /dashboard");
    assert.equal(capturedBody.max_tokens, 40);
    assert.match(capturedBody.messages[0].content, /src\/auth\/callback\.ts/);

    const updated = listTasks(client, projectId)[0];
    assert.equal(updated.title, "Fix OAuth login redirect to /dashboard");
    assert.equal(updated.titleSource, "ai");
  });
});

test("manual rename: later generateTaskTitle call does not overwrite it", async () => {
  await withTempProject(async (client, projectId) => {
    const evs = normalizeHookPayload("cursor", {
      hook_event_name: "beforeSubmitPrompt",
      conversation_id: "t-manual-1",
      prompt: "Investigate flaky webhook test",
    });
    insertNormalizedEvents(client, projectId, evs);
    const task = listTasks(client, projectId)[0];

    renameTask(client, task.id, "Fix Stripe webhook signature check");

    let called = false;
    const res = await generateTaskTitle(client, task.id, {
      apiKey: "sk-ant-fake-mock",
      fetchImpl: async () => {
        called = true;
        return { ok: true, json: async () => ({ content: [{ type: "text", text: "Other title" }] }) };
      },
    });
    assert.equal(called, false);
    assert.equal(res.updated, false);
    assert.equal(listTasks(client, projectId)[0].title, "Fix Stripe webhook signature check");
    assert.equal(listTasks(client, projectId)[0].titleSource, "manual");
  });
});

test("prompt containing a fake secret: placeholder and model input are both redacted", async () => {
  await withTempProject(async (client, projectId) => {
    const fakeSecret = "sk-ant-api03-FakeTitleTestSecret1234567890";
    const evs = normalizeHookPayload("cursor", {
      hook_event_name: "beforeSubmitPrompt",
      conversation_id: "t-sec-1",
      prompt: `Configure Anthropic key ${fakeSecret} in env`,
    });
    insertNormalizedEvents(client, projectId, evs);

    const task = listTasks(client, projectId)[0];
    assert.ok(!task.title.includes(fakeSecret));
    assert.match(task.title, /\[REDACTED:anthropic_key\]/);

    let sentPrompt = "";
    const res = await generateTaskTitle(client, task.id, {
      apiKey: "sk-ant-fake-mock",
      fetchImpl: async (_url, init) => {
        sentPrompt = JSON.parse(init.body).messages[0].content;
        return {
          ok: true,
          json: async () => ({ content: [{ type: "text", text: "Configure Anthropic API key in env" }] }),
        };
      },
    });
    assert.equal(res.updated, true);
    assert.ok(!sentPrompt.includes(fakeSecret));
    assert.match(sentPrompt, /\[REDACTED:anthropic_key\]/);
  });
});

test("sanitizes quotes, multiline replies, and >60 char model outputs", () => {
  const raw = `"Add Stripe webhook handler for subscription lifecycle events in billing"\nExtra explanation line`;
  const sanitized = sanitizeGeneratedTitle(raw);
  assert.ok(sanitized);
  assert.ok(!sanitized.includes("\n"));
  assert.ok(!sanitized.startsWith('"'));
  assert.ok(sanitized.length <= 60);
});

test("model returns text containing a fake secret: title is rejected and placeholder kept", async () => {
  await withTempProject(async (client, projectId) => {
    const evs = normalizeHookPayload("cursor", {
      hook_event_name: "beforeSubmitPrompt",
      conversation_id: "t-reject-1",
      prompt: "Explain CLI architecture",
    });
    insertNormalizedEvents(client, projectId, evs);
    const task = listTasks(client, projectId)[0];

    const res = await generateTaskTitle(client, task.id, {
      apiKey: "sk-ant-fake-mock",
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          content: [{ type: "text", text: "Use ghp_FakeLeakedToken1234567890abcdef1234" }],
        }),
      }),
    });
    assert.equal(res.updated, false);
    assert.equal(res.reason, "rejected");

    const after = listTasks(client, projectId)[0];
    assert.equal(after.title, "Explain CLI architecture");
    assert.equal(after.titleSource, "prompt");
  });
});
