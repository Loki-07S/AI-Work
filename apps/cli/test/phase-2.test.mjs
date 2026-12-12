import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildTaskGlance, buildTurnGroups } from "@aiwork/core";
import {
  computeTaskEventsHash,
  getCachedTaskSummary,
  parseAndValidateSummary,
  saveCachedTaskSummary,
} from "@aiwork/collector";
import {
  ensureProject,
  listCheckpoints,
  listEventsForTask,
  openSqlite,
  searchLocal,
} from "@aiwork/db";
import { seedLongTask } from "../dist/seed-long-task.js";

test("seeded ~200-event task renders <= 12 top-level turn rows, hidden events stay searchable, glance matches data, and summary cache invalidates", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiwork-p2-"));
  const client = openSqlite(dir);
  try {
    const proj = ensureProject(client, dir, "Demo");
    const seeded = seedLongTask(client, proj.id);
    assert.ok(seeded.eventCount >= 180, `Expected ~200 events, got ${seeded.eventCount}`);

    const evs = listEventsForTask(client, seeded.taskId, 500);
    const cps = listCheckpoints(client, seeded.taskId).map((c) => ({
      id: c.id,
      git_commit: c.gitCommit,
      label: c.label,
      created_at: c.createdAt,
    }));

    const turns = buildTurnGroups(evs, { syncLevel: "full", showAll: false });
    assert.ok(turns.length <= 12, `Expected <= 12 top-level turn rows, got ${turns.length}`);

    // Hidden low-signal file reads remain searchable in FTS
    const searchHits = searchLocal(client, "cookie-0.ts", 10);
    assert.ok(searchHits.length > 0, "Hidden FILE_READ event must still appear in search");

    // Glance math matches actual events
    const glance = buildTaskGlance(evs, { checkpoints: cps, syncLevel: "full" });
    assert.equal(glance.outcome, "Tests failed, then passed");
    assert.equal(glance.counts.edits, 27); // 6 + 8 + 12 + 1
    assert.equal(glance.counts.checkpoints, 2);
    assert.equal(glance.counts.decisions, 1);
    assert.ok(glance.whatWasTried.some((w) => w.includes("Restored")));

    // Summary validation & cache invalidation when events change
    const hash1 = computeTaskEventsHash(evs);
    const validIds = new Set(evs.map((e) => e.id));
    const parsed = parseAndValidateSummary(
      JSON.stringify({
        summary: "Fixed OAuth redirect after restoring an earlier attempt. Auth tests failed twice then passed.",
        cited_event_ids: [evs[0].id, "hallucinated_id"],
      }),
      validIds
    );
    assert.deepEqual(parsed.citedEventIds, [evs[0].id]);

    saveCachedTaskSummary(client, {
      taskId: seeded.taskId,
      eventsHash: hash1,
      summaryText: parsed.summaryText,
      citedEventIds: parsed.citedEventIds,
      model: "claude-haiku-4-5-20251001",
      createdAt: Date.now(),
    });
    assert.ok(getCachedTaskSummary(client, seeded.taskId, hash1));

    const hash2 = computeTaskEventsHash([
      ...evs,
      { id: "new_ev", type: "FILE_EDIT", ts: Date.now() },
    ]);
    assert.notEqual(hash1, hash2);
    assert.equal(getCachedTaskSummary(client, seeded.taskId, hash2), null);
  } finally {
    client.sqlite.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
