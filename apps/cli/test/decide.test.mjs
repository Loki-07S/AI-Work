import test from "node:test";
import assert from "node:assert/strict";
import { buildDecisionEvidence, parseAndValidateDecisions } from "../dist/decide.js";

test("buildDecisionEvidence extracts rich payload text and filters noisy TOOL_CALL events", () => {
  const events = [
    {
      id: "ev-1",
      type: "USER_PROMPT",
      ts: 1000,
      agent: "cursor",
      summary: "short summary",
      payloadJson: JSON.stringify({ text: "Use Postgres tsvector instead of vector embeddings for V1" }),
    },
    {
      id: "ev-2",
      type: "TOOL_CALL",
      ts: 1100,
      agent: "cursor",
      summary: "Grep",
      payloadJson: JSON.stringify({ tool: "Grep", phase: "start" }),
    },
    {
      id: "ev-3",
      type: "FILE_EDIT",
      ts: 1200,
      agent: "cursor",
      summary: "edit db.ts",
      payloadJson: JSON.stringify({
        path: "apps/web/src/lib/db.ts",
        edits: [{ old: "TEXT", new: "search_tsv tsvector" }],
      }),
    },
  ];

  const evidence = buildDecisionEvidence(events);
  assert.equal(evidence.length, 2);
  assert.equal(evidence[0].id, "ev-1");
  assert.match(evidence[0].evidence, /Postgres tsvector/);
  assert.equal(evidence[1].id, "ev-3");
  assert.match(evidence[1].evidence, /apps\/web\/src\/lib\/db\.ts/);
  assert.match(evidence[1].evidence, /search_tsv tsvector/);
});

test("parseAndValidateDecisions rejects uncited/hallucinated IDs, clamps confidence, and deduplicates", () => {
  const validIds = new Set(["ev-1", "ev-3"]);
  const existing = ["Already recorded decision"];

  const modelOutput = `Here is the JSON:
  {
    "decisions": [
      {
        "text": "Use Postgres tsvector for V1 search",
        "confidence": 1.4,
        "source_event_ids": ["ev-1", "ev-fake", "ev-1"]
      },
      {
        "text": "Hallucinated decision with no valid sources",
        "confidence": 0.9,
        "source_event_ids": ["non-existent-id"]
      },
      {
        "text": "Already recorded decision",
        "confidence": 0.8,
        "source_event_ids": ["ev-3"]
      }
    ]
  }`;

  const res = parseAndValidateDecisions(modelOutput, validIds, existing);
  assert.equal(res.accepted.length, 1);
  assert.equal(res.skippedUncited, 1);
  assert.equal(res.skippedDuplicate, 1);
  assert.equal(res.accepted[0].text, "Use Postgres tsvector for V1 search");
  assert.equal(res.accepted[0].confidence, 1);
  assert.deepEqual(res.accepted[0].sourceEventIds, ["ev-1"]);
});
