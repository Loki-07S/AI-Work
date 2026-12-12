# Decision Extraction Evaluation Harness

This folder contains hand-labelled agent sessions for measuring decision extraction quality (**precision**, **faithfulness**, and **recall**).

## Running the eval

```bash
# With GEMINI_API_KEY or ANTHROPIC_API_KEY set:
pnpm eval:decisions
```

## Session JSON format

Put each labelled session in `eval/decisions/sessions/<name>.json`:

```json
{
  "id": "session-1",
  "events": [
    {
      "id": "ev_1",
      "type": "USER_PROMPT",
      "ts": 1700000000000,
      "agent": "cursor",
      "summary": "Switch session storage to httpOnly cookies",
      "payload_json": "{}"
    }
  ],
  "expected_decisions": [
    {
      "kind": "decision",
      "text": "Store session tokens in httpOnly cookies instead of localStorage",
      "expected_event_ids": ["ev_1", "ev_2"]
    }
  ]
}
```

## How to label ~30 real sessions

1. Pick ~30 completed tasks across bug fixes, refactors, and feature work (include 5+ tasks with failing tests or `RESTORE` checkpoints so `rejected_approach` is covered, and 3+ read-only tasks where `expected_decisions` is `[]`).
2. Export a task's events from SQLite (`sqlite3 .aiwork/aiwork.db "SELECT id, type, ts, agent, summary, payload_json FROM events WHERE task_id='...' ORDER BY ts ASC" -json`) into a new JSON file under `eval/decisions/sessions/`.
3. Read the timeline and write `expected_decisions`:
   - Use `kind: "decision"` for concrete architectural, library, API, or implementation choices that stuck.
   - Use `kind: "rejected_approach"` for approaches that were tried and abandoned (cite the failure/restore event IDs).
   - Cite the exact `expected_event_ids` that prove each decision.
4. Run `pnpm eval:decisions` after prompt or model changes and aim for **>= 80% precision**, **>= 95% faithfulness**, and **>= 70% recall**.
