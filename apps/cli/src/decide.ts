import { redactText } from "@aiwork/redact";

export type RawTaskEvent = {
  id: string;
  type: string;
  ts: number;
  agent: string;
  summary: string | null;
  payloadJson: string;
  agentRunId?: string;
};

export type EvidenceItem = {
  id: string;
  type: string;
  agent: string;
  ts: number;
  evidence: string;
};

export type ExtractedDecision = {
  text: string;
  confidence: number | null;
  sourceEventIds: string[];
};

function clip(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max) + "…";
}

function parseJsonSafe(raw: string): Record<string, unknown> {
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/**
 * Build bounded, high-signal evidence from task events so the LLM
 * sees actual prompts, responses, file edits, commands, and errors
 * rather than truncated one-line summaries.
 */
export function buildDecisionEvidence(events: RawTaskEvent[]): EvidenceItem[] {
  const highSignal = events.filter(
    (e) =>
      e.type !== "DECISION" &&
      e.type !== "TASK_MERGED" &&
      e.type !== "TOOL_CALL"
  );
  const source = highSignal.length > 0 ? highSignal : events.filter((e) => e.type !== "DECISION");

  return source.map((e) => {
    const p = parseJsonSafe(e.payloadJson);
    let evidence = e.summary ?? "";

    if (e.type === "USER_PROMPT" || e.type === "AGENT_RESPONSE") {
      if (typeof p.text === "string" && p.text.trim()) {
        evidence = clip(p.text.trim(), 1500);
      }
    } else if (e.type === "FILE_EDIT") {
      const filePath = typeof p.path === "string" ? p.path : "";
      const edits = Array.isArray(p.edits)
        ? (p.edits as Array<{ old?: string; new?: string }>)
            .slice(0, 3)
            .map((h) => `- ${clip(h.old ?? "", 200)}\n+ ${clip(h.new ?? "", 200)}`)
            .join("\n")
        : "";
      evidence = [filePath, edits].filter(Boolean).join("\n") || evidence;
    } else if (e.type === "FILE_READ") {
      evidence = typeof p.path === "string" ? p.path : evidence;
    } else if (e.type === "COMMAND" || e.type === "TEST") {
      const cmd = typeof p.command === "string" ? p.command : "";
      const out = typeof p.outputTruncated === "string" ? clip(p.outputTruncated, 500) : "";
      evidence = [cmd, out].filter(Boolean).join("\n") || evidence;
    } else if (e.type === "ERROR") {
      const msg = typeof p.message === "string" ? p.message : "";
      evidence = [p.tool ? `[${p.tool}]` : "", msg].filter(Boolean).join(" ") || evidence;
    }

    return {
      id: e.id,
      type: e.type,
      agent: e.agent,
      ts: e.ts,
      evidence: redactText(clip(evidence, 1500)).text,
    };
  });
}

export type DecisionValidationResult = {
  accepted: ExtractedDecision[];
  skippedUncited: number;
  skippedDuplicate: number;
};

/**
 * Parse LLM JSON output, enforce that every decision cites at least one real
 * event ID from `validIds`, clamp confidence, and deduplicate against existing decisions.
 */
export function parseAndValidateDecisions(
  rawText: string,
  validIds: Set<string>,
  existingDecisionTexts: string[] = []
): DecisionValidationResult {
  const jsonMatch = rawText.match(/\{[\s\S]*\}/);
  if (!jsonMatch) {
    throw new Error(`Could not parse decisions JSON: ${rawText.slice(0, 300)}`);
  }

  const parsed = JSON.parse(jsonMatch[0]) as {
    decisions?: Array<{
      text?: string;
      confidence?: number;
      source_event_ids?: string[];
    }>;
  };

  const seen = new Set(existingDecisionTexts.map((t) => t.trim().toLowerCase()));
  const accepted: ExtractedDecision[] = [];
  let skippedUncited = 0;
  let skippedDuplicate = 0;

  for (const d of parsed.decisions ?? []) {
    const text = typeof d.text === "string" ? d.text.trim() : "";
    if (!text) continue;

    const sources = Array.isArray(d.source_event_ids)
      ? [...new Set(d.source_event_ids.filter((sid) => typeof sid === "string" && validIds.has(sid)))]
      : [];

    if (sources.length === 0) {
      skippedUncited++;
      continue;
    }

    const norm = text.toLowerCase();
    if (seen.has(norm)) {
      skippedDuplicate++;
      continue;
    }
    seen.add(norm);

    const conf =
      typeof d.confidence === "number" && Number.isFinite(d.confidence)
        ? Math.max(0, Math.min(1, d.confidence))
        : null;

    accepted.push({
      text,
      confidence: conf,
      sourceEventIds: sources,
    });
  }

  return { accepted, skippedUncited, skippedDuplicate };
}
