export type SignalLevel = "high" | "medium" | "low";

export type TimelineEventInput = {
  id: string;
  task_id?: string;
  agent_run_id?: string | null;
  agentRunId?: string | null;
  type: string;
  ts: number | string;
  agent: string;
  summary: string | null;
  payload_json?: string;
  payloadJson?: string;
  is_derived?: number;
};

export type SignalContext = {
  hadFailureBefore?: boolean;
};

function parsePayload(ev: TimelineEventInput): Record<string, unknown> {
  const raw = ev.payload_json ?? ev.payloadJson ?? "{}";
  try {
    const v = JSON.parse(raw);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function isFailedEvent(ev: TimelineEventInput): boolean {
  const p = parsePayload(ev);
  if (ev.type === "ERROR") return true;
  if (ev.type === "TOOL_CALL") {
    if (p.phase === "failure" || p.isError === true) return true;
    if (typeof p.exitCode === "number" && p.exitCode !== 0) return true;
    return false;
  }
  if (ev.type === "TEST" || ev.type === "COMMAND" || ev.type === "SHELL_CMD") {
    if (p.passed === false || p.status === "failed") return true;
    if (typeof p.exitCode === "number" && p.exitCode !== 0) return true;
    const out = typeof p.outputTruncated === "string" ? p.outputTruncated : "";
    if (ev.type === "TEST" && p.passed !== true && /\b(FAIL|FAILED|AssertionError)\b/.test(out)) {
      return true;
    }
  }
  return false;
}

export function isPassingTestOrCommand(ev: TimelineEventInput): boolean {
  if (ev.type !== "TEST" && ev.type !== "COMMAND" && ev.type !== "SHELL_CMD") return false;
  if (isFailedEvent(ev)) return false;
  const p = parsePayload(ev);
  if (p.passed === true || p.exitCode === 0) return true;
  const out = typeof p.outputTruncated === "string" ? p.outputTruncated : "";
  return /\b(PASS|PASSED|0 failed)\b/i.test(out);
}

export function isThoughtEvent(ev: TimelineEventInput): boolean {
  if (ev.type === "THOUGHT") return true;
  if (ev.type !== "AGENT_RESPONSE" && ev.type !== "RESPONSE") return false;
  const p = parsePayload(ev);
  if (p.kind === "thought") return true;
  return (ev.summary ?? "").trimStart().startsWith("[thought]");
}

/**
 * Single authoritative signal classifier for timeline events.
 */
export function eventSignal(ev: TimelineEventInput, ctx: SignalContext = {}): SignalLevel {
  const t = ev.type;

  if (
    t === "USER_PROMPT" ||
    t === "FILE_EDIT" ||
    t === "ERROR" ||
    t === "CHECKPOINT" ||
    t === "RESTORE" ||
    t === "DECISION" ||
    t === "TASK_MERGED" ||
    t === "TASK_ATTACHED" ||
    t === "TASK_DONE" ||
    t === "TASK_COMPLETED"
  ) {
    return "high";
  }

  if (isFailedEvent(ev)) {
    return "high";
  }

  if ((t === "TEST" || t === "COMMAND" || t === "SHELL_CMD") && ctx.hadFailureBefore && isPassingTestOrCommand(ev)) {
    return "high";
  }

  if (t === "COMMAND" || t === "SHELL_CMD" || t === "TEST") {
    return "medium";
  }

  if (t === "AGENT_RESPONSE" || t === "RESPONSE") {
    return isThoughtEvent(ev) ? "low" : "medium";
  }

  if (t === "TOOL_CALL") {
    const p = parsePayload(ev);
    const tool = String(p.tool ?? "");
    if (tool.startsWith("MCP:") || tool.startsWith("mcp__")) {
      return "medium";
    }
    return "low";
  }

  if (t === "FILE_READ" || t === "RUN_STARTED" || t === "SESSION_START") {
    return "low";
  }

  return "low";
}

export type DisplayTimelineRow = {
  id: string;
  eventIds: string[];
  type: string;
  displayLabel: string;
  ts: number;
  agent: string;
  signal: SignalLevel;
  summary: string | null;
  payloadJson: string;
  testBadge?: "passed" | "failed" | null;
  editCount?: number;
  filePath?: string;
  collapsedKind?: "reads" | "tools" | null;
  collapsedEvents?: DisplayTimelineRow[];
  reverted?: boolean;
  outsidePaths?: string[];
};

export type TurnGroup = {
  index: number;
  id: string;
  promptEvent: DisplayTimelineRow | null;
  promptText: string;
  ts: number;
  outcome: string;
  rows: DisplayTimelineRow[];
  rawCount: number;
  editsCount: number;
  filesEdited: number;
  errorsCount: number;
  testsCount: number;
  readsCount: number;
};

function fileBasename(fp: string): string {
  const clean = fp.replace(/\\/g, "/");
  const parts = clean.split("/").filter(Boolean);
  return parts[parts.length - 1] || fp;
}

function getFilePath(ev: TimelineEventInput): string {
  const p = parsePayload(ev);
  return typeof p.path === "string" ? p.path : typeof p.file === "string" ? p.file : "";
}

function labelForType(type: string): string {
  if (type === "STOP" || type === "AGENT_STOP" || type === "TASK_COMPLETED") return "Agent run stopped";
  if (type === "TASK_DONE") return "Task completed";
  return type;
}

function sanitizeDisplayPayload(ev: TimelineEventInput, isFull: boolean): string {
  const raw = ev.payload_json ?? ev.payloadJson ?? "{}";
  if (isFull) return raw;
  const p = parsePayload(ev);
  const safe: Record<string, unknown> = {};
  if (typeof p.path === "string") safe.path = p.path;
  if (typeof p.file === "string") safe.file = p.file;
  if (typeof p.passed === "boolean") safe.passed = p.passed;
  if (typeof p.exitCode === "number") safe.exitCode = p.exitCode;
  if (typeof p.runId === "string") safe.runId = p.runId;
  if (typeof p.fromTaskId === "string") safe.fromTaskId = p.fromTaskId;
  if (typeof p.reverted === "boolean") safe.reverted = p.reverted;
  if (Array.isArray(p.paths)) safe.paths = p.paths.map(String);
  if (typeof p.kind === "string") safe.kind = p.kind;
  return JSON.stringify(safe);
}

function computeTurnOutcome(rawEvents: TimelineEventInput[]): {
  outcome: string;
  editsCount: number;
  filesEdited: number;
  errorsCount: number;
  testsCount: number;
  readsCount: number;
} {
  let editsCount = 0;
  const files = new Set<string>();
  let errorsCount = 0;
  let testsCount = 0;
  let readsCount = 0;
  let sawFail = false;
  let lastPass: boolean | null = null;

  for (const ev of rawEvents) {
    if (ev.type === "FILE_EDIT") {
      editsCount++;
      const fp = getFilePath(ev);
      if (fp) files.add(fp);
    } else if (ev.type === "FILE_READ") {
      readsCount++;
    } else if (ev.type === "ERROR") {
      errorsCount++;
    } else if (ev.type === "TEST" || ev.type === "COMMAND" || ev.type === "SHELL_CMD") {
      if (ev.type === "TEST") testsCount++;
      if (isFailedEvent(ev)) {
        sawFail = true;
        lastPass = false;
        errorsCount++;
      } else if (isPassingTestOrCommand(ev)) {
        lastPass = true;
      }
    }
  }

  const parts: string[] = [];
  if (editsCount > 0) {
    parts.push(`${editsCount} edit${editsCount === 1 ? "" : "s"} in ${files.size || 1} file${files.size === 1 ? "" : "s"}`);
  }
  if (sawFail && lastPass === true) {
    parts.push("tests failed, then passed");
  } else if (lastPass === true && testsCount > 0) {
    parts.push("tests passed");
  } else if (lastPass === false) {
    parts.push("tests failed");
  } else if (errorsCount > 0) {
    parts.push(`${errorsCount} error${errorsCount === 1 ? "" : "s"}`);
  }

  if (parts.length === 0) {
    if (readsCount > 0) {
      return {
        outcome: `Read-only: ${readsCount} file${readsCount === 1 ? "" : "s"} read`,
        editsCount,
        filesEdited: files.size,
        errorsCount,
        testsCount,
        readsCount,
      };
    }
    return {
      outcome: `${rawEvents.length} event${rawEvents.length === 1 ? "" : "s"}`,
      editsCount,
      filesEdited: files.size,
      errorsCount,
      testsCount,
      readsCount,
    };
  }

  return {
    outcome: parts.join("; "),
    editsCount,
    filesEdited: files.size,
    errorsCount,
    testsCount,
    readsCount,
  };
}

/**
 * Deterministic turn-based grouping and collapsing (never mutates or deletes data).
 */
export function buildTurnGroups(
  events: TimelineEventInput[],
  opts: { syncLevel?: string; showAll?: boolean } = {}
): TurnGroup[] {
  const isFull = (opts.syncLevel ?? "full") === "full";
  const showAll = Boolean(opts.showAll);

  // 1. Split into raw turns by USER_PROMPT
  const rawTurns: TimelineEventInput[][] = [];
  let current: TimelineEventInput[] = [];
  for (const ev of events) {
    if (ev.type === "USER_PROMPT" && current.length > 0) {
      rawTurns.push(current);
      current = [ev];
    } else {
      current.push(ev);
    }
  }
  if (current.length > 0) rawTurns.push(current);

  let hadFailureBefore = false;

  return rawTurns.map((turnEvents, idx) => {
    // Pass 1: merge COMMAND + TEST and consecutive FILE_EDITs within 60s
    const mergedRows: DisplayTimelineRow[] = [];
    for (let i = 0; i < turnEvents.length; i++) {
      const ev = turnEvents[i];
      const next = turnEvents[i + 1];
      const ts = Number(ev.ts);
      const signal = eventSignal(ev, { hadFailureBefore });
      if (isFailedEvent(ev)) hadFailureBefore = true;

      const isCmd = ev.type === "COMMAND" || ev.type === "SHELL_CMD";
      if (isCmd && next && next.type === "TEST") {
        const failed = isFailedEvent(next) || isFailedEvent(ev);
        if (failed) hadFailureBefore = true;
        const p = parsePayload(ev);
        const np = parsePayload(next);
        const cmdText = String(p.command ?? np.command ?? ev.summary ?? next.summary ?? "test");
        mergedRows.push({
          id: `${ev.id}+${next.id}`,
          eventIds: [ev.id, next.id],
          type: "TEST",
          displayLabel: "Command & Test",
          ts,
          agent: ev.agent,
          signal: failed || hadFailureBefore ? "high" : "medium",
          summary: isFull ? cmdText : "Test command",
          payloadJson: sanitizeDisplayPayload(next, isFull),
          testBadge: failed ? "failed" : "passed",
        });
        i++;
        continue;
      }

      if (ev.type === "FILE_EDIT") {
        const fp = getFilePath(ev);
        const prev = mergedRows[mergedRows.length - 1];
        if (
          prev &&
          prev.type === "FILE_EDIT" &&
          fp &&
          prev.filePath === fp &&
          ts - prev.ts <= 60_000
        ) {
          prev.editCount = (prev.editCount ?? 1) + 1;
          prev.eventIds.push(ev.id);
          prev.summary = `Edited ${fileBasename(fp)} x${prev.editCount}`;
          prev.reverted = Boolean(parsePayload(ev).reverted);
          continue;
        }
        mergedRows.push({
          id: ev.id,
          eventIds: [ev.id],
          type: ev.type,
          displayLabel: labelForType(ev.type),
          ts,
          agent: ev.agent,
          signal: "high",
          summary: fp ? `Edited ${fileBasename(fp)}` : isFull ? ev.summary : "FILE_EDIT",
          payloadJson: sanitizeDisplayPayload(ev, isFull),
          editCount: 1,
          filePath: fp,
          reverted: Boolean(parsePayload(ev).reverted),
        });
        continue;
      }

      const testBadge: "passed" | "failed" | null =
        ev.type === "TEST" || isCmd
          ? isFailedEvent(ev)
            ? "failed"
            : isPassingTestOrCommand(ev)
              ? "passed"
              : null
          : null;

      const evPayload = parsePayload(ev);
      const isOutsideChanges = ev.type === "CHECKPOINT" && evPayload.kind === "outside_changes";
      const outsidePaths = isOutsideChanges && Array.isArray(evPayload.paths)
        ? evPayload.paths.map(String)
        : undefined;

      mergedRows.push({
        id: ev.id,
        eventIds: [ev.id],
        type: ev.type,
        displayLabel: isOutsideChanges ? "Changes outside the agent" : labelForType(ev.type),
        ts,
        agent: ev.agent,
        signal,
        summary: isFull || ev.type === "DECISION" || ev.type === "CHECKPOINT" || ev.type === "RESTORE" || ev.type === "TASK_ATTACHED" || ev.type === "TASK_MERGED"
          ? ev.summary
          : labelForType(ev.type),
        payloadJson: sanitizeDisplayPayload(ev, isFull),
        testBadge,
        filePath: ev.type === "FILE_READ" ? getFilePath(ev) : undefined,
        reverted: ev.type === "FILE_EDIT" ? Boolean(evPayload.reverted) : undefined,
        outsidePaths,
      });
    }

    // Pass 2: collapse runs of low-signal events (unless showAll is on)
    let finalRows: DisplayTimelineRow[] = mergedRows;
    if (!showAll) {
      finalRows = [];
      let lowRun: DisplayTimelineRow[] = [];
      const flushLow = () => {
        if (lowRun.length === 0) return;
        if (lowRun.length === 1) {
          finalRows.push(lowRun[0]);
          lowRun = [];
          return;
        }
        const allReads = lowRun.every((r) => r.type === "FILE_READ");
        const distinctFiles = new Set(lowRun.map((r) => r.filePath).filter(Boolean));
        const label = allReads
          ? `Read ${distinctFiles.size || lowRun.length} file${(distinctFiles.size || lowRun.length) === 1 ? "" : "s"}`
          : `${lowRun.length} tool calls`;
        finalRows.push({
          id: `collapsed-${lowRun[0].id}`,
          eventIds: lowRun.flatMap((r) => r.eventIds),
          type: allReads ? "FILE_READ_GROUP" : "TOOL_GROUP",
          displayLabel: label,
          ts: lowRun[0].ts,
          agent: lowRun[0].agent,
          signal: "low",
          summary: label,
          payloadJson: "{}",
          collapsedKind: allReads ? "reads" : "tools",
          collapsedEvents: lowRun,
        });
        lowRun = [];
      };

      for (const row of mergedRows) {
        if (row.signal === "low") {
          lowRun.push(row);
        } else {
          flushLow();
          finalRows.push(row);
        }
      }
      flushLow();
    }

    const promptRow = finalRows[0]?.type === "USER_PROMPT" ? finalRows[0] : null;
    const bodyRows = promptRow ? finalRows.slice(1) : finalRows;
    const stats = computeTurnOutcome(turnEvents);
    const promptText = !isFull
      ? "Prompt (not shared at metadata_only)"
      : promptRow?.summary || "Session activity";

    return {
      index: idx,
      id: promptRow?.id ?? `turn-${idx}`,
      promptEvent: promptRow,
      promptText,
      ts: Number(turnEvents[0]?.ts ?? 0),
      outcome: stats.outcome,
      rows: bodyRows,
      rawCount: turnEvents.length,
      editsCount: stats.editsCount,
      filesEdited: stats.filesEdited,
      errorsCount: stats.errorsCount,
      testsCount: stats.testsCount,
      readsCount: stats.readsCount,
    };
  });
}

export type KeyMoment = {
  id: string;
  eventId: string;
  kind: "prompt" | "failure" | "fix" | "pass" | "checkpoint" | "restore" | "decision";
  label: string;
  ts: number;
  turnIndex: number;
};

export type GlanceOutcomeStatus = "completed" | "partially_completed" | "blocked" | "unknown";

export type TaskGlanceDecisionItem = {
  id?: string;
  text: string;
  kind?: string;
  status?: string;
  verdict?: string;
  sourceEventIds: string[];
};

export type TaskGlance = {
  outcome: string;
  outcomeStatus: GlanceOutcomeStatus;
  countsSummary: string;
  durationMs: number;
  people: string[];
  agents: string[];
  objective: {
    text: string | null;
    fullText?: string | null;
    sourceEventId: string | null;
    isInferred: false;
  };
  counts: {
    edits: number;
    files: number;
    testRuns: number;
    testRunsPassed: number;
    testRunsFailed: number;
    testCasesPassed: number;
    testCasesFailed: number;
    commandsCount: number;
    commandFailures: number;
    errorsCount: number;
    failures: number;
    checkpoints: number;
    decisions: number;
  };
  topFiles: Array<{ path: string; edits: number }>;
  keyMoments: KeyMoment[];
  whatWasTried: string[];
  recordedFacts: {
    activities: Array<{ kind: string; label: string; eventIds: string[] }>;
    problems: Array<{
      kind: "test_failure" | "command_failure" | "error" | "reverted_edit" | "restore";
      label: string;
      eventId: string;
      ts: number;
    }>;
    unresolvedBlockers: Array<{ label: string; eventId: string }>;
    importantFiles: Array<{ path: string; edits: number }>;
  };
  evidenceKnowledge: {
    confirmedDecisions: TaskGlanceDecisionItem[];
    pendingDecisions: TaskGlanceDecisionItem[];
    rejectedApproaches: TaskGlanceDecisionItem[];
  };
  aiInterpretations: {
    summary: string | null;
    citedEventIds: string[];
    suggestedNextSteps: string[];
    eventsHash: string | null;
    promptVersion: string | null;
    updatedAt: number | null;
  };
};

function toRepoRelativePath(rawPath: string, repoRoot?: string | null): string {
  const norm = rawPath.replace(/\\/g, "/");
  if (repoRoot) {
    const rootNorm = repoRoot.replace(/\\/g, "/").replace(/\/+$/, "");
    if (norm.toLowerCase().startsWith(rootNorm.toLowerCase() + "/")) {
      return norm.slice(rootNorm.length + 1);
    }
  }
  return norm.replace(/^\.\//, "");
}

function isBuildCommandText(cmd: string): boolean {
  return /\b(tsc|vite\s+build|next\s+build|webpack|esbuild|rollup|build)\b/i.test(cmd) && !/\btest\b/i.test(cmd);
}

function parseTestCaseCounts(p: Record<string, unknown>): { passed: number; failed: number } {
  if (typeof p.passedCount === "number" || typeof p.failedCount === "number") {
    return {
      passed: Number(p.passedCount ?? 0),
      failed: Number(p.failedCount ?? 0),
    };
  }
  const out = String(p.outputTruncated ?? p.output ?? "");
  let passed = 0;
  let failed = 0;
  const nodePass = out.match(/#\s*pass\s+(\d+)/i);
  const nodeFail = out.match(/#\s*fail\s+(\d+)/i);
  if (nodePass) passed = Math.max(passed, Number(nodePass[1]));
  if (nodeFail) failed = Math.max(failed, Number(nodeFail[1]));
  const genPass = out.match(/\b(\d+)\s+passed\b/i);
  const genFail = out.match(/\b(\d+)\s+failed\b/i);
  if (genPass) passed = Math.max(passed, Number(genPass[1]));
  if (genFail) failed = Math.max(failed, Number(genFail[1]));
  return { passed, failed };
}

export function buildTaskGlance(
  events: TimelineEventInput[],
  opts: {
    runs?: Array<{ author_label?: string; agent?: string; started_at?: number; ended_at?: number | null }>;
    checkpoints?: Array<{ id: string; git_commit: string; label?: string | null; created_at: number }>;
    decisions?: TaskGlanceDecisionItem[];
    cachedSummary?: {
      summaryText: string;
      citedEventIds?: string[];
      suggestedNextSteps?: string[];
      eventsHash?: string | null;
      promptVersion?: string | null;
      createdAt?: number | null;
    } | null;
    taskStatus?: string;
    repoRoot?: string | null;
    syncLevel?: string;
  } = {}
): TaskGlance {
  const isFull = (opts.syncLevel ?? "full") === "full";
  const sorted = [...events].sort((a, b) => Number(a.ts) - Number(b.ts));

  const peopleSet = new Set<string>();
  const agentsSet = new Set<string>();
  for (const r of opts.runs ?? []) {
    if (r.author_label) peopleSet.add(r.author_label);
    if (r.agent) {
      agentsSet.add(r.agent === "claude_code" ? "Claude Code" : r.agent === "antigravity" ? "Antigravity" : "Cursor");
    }
  }
  if (agentsSet.size === 0) {
    for (const e of sorted) {
      agentsSet.add(e.agent === "claude_code" ? "Claude Code" : e.agent === "antigravity" ? "Antigravity" : "Cursor");
    }
  }

  let edits = 0;
  const fileCounts = new Map<string, number>();
  let testRuns = 0;
  let testRunsPassed = 0;
  let testRunsFailed = 0;
  let testCasesPassed = 0;
  let testCasesFailed = 0;
  let commandsCount = 0;
  let commandFailures = 0;
  let errorsCount = 0;
  let sawFail = false;
  let lastTestPass: boolean | null = null;
  let trailingUnresolvedError: { label: string; eventId: string } | null = null;
  let objectiveText: string | null = null;
  let objectiveFullText: string | null = null;
  let objectiveEventId: string | null = null;

  let firstPrompt: KeyMoment | null = null;
  let firstFailure: KeyMoment | null = null;
  let firstFixAfterFail: KeyMoment | null = null;
  let finalPass: KeyMoment | null = null;
  const keyMoments: KeyMoment[] = [];
  const whatWasTried: string[] = [];
  const activities: Array<{ kind: string; label: string; eventIds: string[] }> = [];
  const problems: Array<{
    kind: "test_failure" | "command_failure" | "error" | "reverted_edit" | "restore";
    label: string;
    eventId: string;
    ts: number;
  }> = [];
  const confirmedDecisions: TaskGlanceDecisionItem[] = [];
  const pendingDecisions: TaskGlanceDecisionItem[] = [];
  const rejectedApproaches: TaskGlanceDecisionItem[] = [];
  let decisionsCount = 0;
  let turnIndex = -1;

  for (const ev of sorted) {
    const ts = Number(ev.ts);
    const p = parsePayload(ev);
    if (ev.type === "USER_PROMPT") {
      turnIndex++;
      if (!objectiveEventId) {
        objectiveEventId = ev.id;
        if (isFull) {
          const rawObj = typeof p.text === "string" && p.text.trim() ? p.text.trim() : ev.summary ?? null;
          objectiveText = rawObj ? rawObj.slice(0, 240) : null;
          objectiveFullText = rawObj && rawObj.length > 240 ? rawObj : null;
        }
      }
      if (!firstPrompt) {
        firstPrompt = {
          id: `km-${ev.id}`,
          eventId: ev.id,
          kind: "prompt",
          label: isFull && ev.summary ? `First prompt: ${ev.summary.slice(0, 60)}` : "First prompt",
          ts,
          turnIndex: Math.max(0, turnIndex),
        };
      }
    }
    const curTurn = Math.max(0, turnIndex);

    if (ev.type === "FILE_EDIT") {
      edits++;
      trailingUnresolvedError = null;
      const rawFp = getFilePath(ev);
      const fp = rawFp ? toRepoRelativePath(rawFp, opts.repoRoot) : null;
      if (fp) fileCounts.set(fp, (fileCounts.get(fp) ?? 0) + 1);
      if (p.reverted === true) {
        problems.push({
          kind: "reverted_edit",
          label: fp ? `Reverted edit in ${fp}` : "Reverted edit",
          eventId: ev.id,
          ts,
        });
      }
      if (firstFailure && !firstFixAfterFail) {
        firstFixAfterFail = {
          id: `km-fix-${ev.id}`,
          eventId: ev.id,
          kind: "fix",
          label: fp ? `Fix in ${fileBasename(fp)}` : "First edit after failure",
          ts,
          turnIndex: curTurn,
        };
      }
    }

    if (ev.type === "TEST") {
      testRuns++;
      const tc = parseTestCaseCounts(p);
      testCasesPassed += tc.passed;
      testCasesFailed += tc.failed;
      if (isFailedEvent(ev)) {
        testRunsFailed++;
        sawFail = true;
        lastTestPass = false;
        const lbl = isFull && ev.summary ? ev.summary.slice(0, 80) : "Test run failed";
        trailingUnresolvedError = { label: lbl, eventId: ev.id };
        problems.push({ kind: "test_failure", label: lbl, eventId: ev.id, ts });
        if (!firstFailure) {
          firstFailure = {
            id: `km-fail-${ev.id}`,
            eventId: ev.id,
            kind: "failure",
            label: isFull && ev.summary ? `First failure: ${ev.summary.slice(0, 50)}` : "First failure",
            ts,
            turnIndex: curTurn,
          };
        }
      } else if (isPassingTestOrCommand(ev)) {
        testRunsPassed++;
        lastTestPass = true;
        trailingUnresolvedError = null;
        finalPass = {
          id: `km-pass-${ev.id}`,
          eventId: ev.id,
          kind: "pass",
          label: isFull && ev.summary ? `Final pass: ${ev.summary.slice(0, 50)}` : "Tests passed",
          ts,
          turnIndex: curTurn,
        };
      }
    } else if (ev.type === "COMMAND" || ev.type === "SHELL_CMD") {
      commandsCount++;
      const cmdStr = String(p.command ?? ev.summary ?? "");
      if (isFailedEvent(ev)) {
        commandFailures++;
        sawFail = true;
        const lbl = isFull && cmdStr ? `Command failed: ${cmdStr.slice(0, 60)}` : "Command failed";
        trailingUnresolvedError = { label: lbl, eventId: ev.id };
        problems.push({ kind: "command_failure", label: lbl, eventId: ev.id, ts });
        if (!firstFailure) {
          firstFailure = {
            id: `km-fail-${ev.id}`,
            eventId: ev.id,
            kind: "failure",
            label: isFull && ev.summary ? `First failure: ${ev.summary.slice(0, 50)}` : "First failure",
            ts,
            turnIndex: curTurn,
          };
        }
      } else if ((isPassingTestOrCommand(ev) && !isBuildCommandText(cmdStr)) || (!isFailedEvent(ev) && p.exitCode === 0 && !isBuildCommandText(cmdStr))) {
        // Clear prior command/error blocker when a non-build command retry succeeds
        trailingUnresolvedError = null;
      }
    } else if (ev.type === "ERROR" || (ev.type === "TOOL_CALL" && isFailedEvent(ev))) {
      errorsCount++;
      sawFail = true;
      const lbl = isFull && ev.summary ? ev.summary.slice(0, 80) : "Error encountered";
      trailingUnresolvedError = { label: lbl, eventId: ev.id };
      problems.push({ kind: "error", label: lbl, eventId: ev.id, ts });
      if (!firstFailure) {
        firstFailure = {
          id: `km-fail-${ev.id}`,
          eventId: ev.id,
          kind: "failure",
          label: isFull && ev.summary ? `Error: ${ev.summary.slice(0, 50)}` : "Error",
          ts,
          turnIndex: curTurn,
        };
      }
    } else if (ev.type === "RESTORE") {
      keyMoments.push({
        id: `km-res-${ev.id}`,
        eventId: ev.id,
        kind: "restore",
        label: ev.summary || "Restored checkpoint",
        ts,
        turnIndex: curTurn,
      });
      whatWasTried.push(ev.summary || "Restored to an earlier checkpoint");
      problems.push({
        kind: "restore",
        label: ev.summary || "Restored to an earlier checkpoint",
        eventId: ev.id,
        ts,
      });
    } else if (ev.type === "CHECKPOINT") {
      keyMoments.push({
        id: `km-cp-${ev.id}`,
        eventId: ev.id,
        kind: "checkpoint",
        label: ev.summary || "Checkpoint",
        ts,
        turnIndex: curTurn,
      });
    } else if (ev.type === "DECISION") {
      decisionsCount++;
      const kind = String(p.kind ?? "decision");
      const text = String(p.text ?? ev.summary ?? "Decision");
      const srcIds = Array.isArray(p.sourceEventIds) ? p.sourceEventIds.map(String) : [ev.id];
      if (kind === "rejected_approach") {
        whatWasTried.push(`Rejected: ${text}`);
        if (!opts.decisions) rejectedApproaches.push({ text, kind, sourceEventIds: srcIds });
      } else {
        if (!opts.decisions) {
          if (p.status === "confirmed") confirmedDecisions.push({ text, kind, sourceEventIds: srcIds });
          else pendingDecisions.push({ text, kind, sourceEventIds: srcIds });
        }
        keyMoments.push({
          id: `km-dec-${ev.id}`,
          eventId: ev.id,
          kind: "decision",
          label: `Decision: ${text.slice(0, 60)}`,
          ts,
          turnIndex: curTurn,
        });
      }
    }
  }

  if (opts.decisions) {
    decisionsCount = opts.decisions.length;
    for (const d of opts.decisions) {
      if (d.kind === "rejected_approach") {
        rejectedApproaches.push(d);
      } else if (d.status === "confirmed" || d.status === "edited") {
        confirmedDecisions.push(d);
      } else if (d.status !== "rejected") {
        pendingDecisions.push(d);
      }
    }
  }

  for (const cp of opts.checkpoints ?? []) {
    keyMoments.push({
      id: `km-cp-row-${cp.id}`,
      eventId: cp.id,
      kind: "checkpoint",
      label: `Checkpoint ${cp.git_commit.slice(0, 7)}${cp.label ? ` (${cp.label})` : ""}`,
      ts: Number(cp.created_at),
      turnIndex: 0,
    });
  }

  if (firstPrompt) keyMoments.push(firstPrompt);
  if (firstFailure) keyMoments.push(firstFailure);
  if (firstFixAfterFail) keyMoments.push(firstFixAfterFail);
  if (finalPass) keyMoments.push(finalPass);
  keyMoments.sort((a, b) => a.ts - b.ts);

  // Detect files edited multiple times across failures
  for (const [fp, cnt] of fileCounts.entries()) {
    if (cnt >= 3 && sawFail) {
      whatWasTried.push(`Iterated ${cnt} times on ${fileBasename(fp)}`);
    }
  }

  const topFiles = [...fileCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([fp, count]) => ({ path: fp, edits: count }));

  // Build grouped recorded activities from turns
  const turns = buildTurnGroups(sorted, { syncLevel: opts.syncLevel, showAll: false });
  for (const t of turns) {
    activities.push({
      kind: "turn",
      label: t.outcome,
      eventIds: t.rows.flatMap((r) => r.eventIds),
    });
  }

  // Honest outcome & outcomeStatus (never infer completed from build alone)
  let outcome = "Unknown";
  let outcomeStatus: GlanceOutcomeStatus = "unknown";
  const unresolvedBlockers: Array<{ label: string; eventId: string }> = [];

  if (lastTestPass === false) {
    outcome = "Tests failed";
    outcomeStatus = "blocked";
    if (trailingUnresolvedError) unresolvedBlockers.push(trailingUnresolvedError);
  } else if (trailingUnresolvedError) {
    outcome = "Blocked by error/command failure";
    outcomeStatus = "blocked";
    unresolvedBlockers.push(trailingUnresolvedError);
  } else if (sawFail && lastTestPass === true) {
    outcome = "Tests failed, then passed";
    outcomeStatus = edits > 0 || opts.taskStatus === "done" ? "completed" : "unknown";
  } else if (lastTestPass === true && testRuns > 0) {
    outcome = "Tests passed";
    outcomeStatus = edits > 0 || opts.taskStatus === "done" ? "completed" : "unknown";
  } else if (opts.taskStatus === "done" && (edits > 0 || testRuns > 0)) {
    outcome = edits > 0 ? `${edits} edit${edits === 1 ? "" : "s"} across ${fileCounts.size} file${fileCounts.size === 1 ? "" : "s"}` : "Completed";
    outcomeStatus = "completed";
  } else if (edits > 0) {
    outcome = `${edits} edit${edits === 1 ? "" : "s"} across ${fileCounts.size} file${fileCounts.size === 1 ? "" : "s"}`;
    outcomeStatus = "partially_completed";
  } else if (sorted.some((e) => e.type === "FILE_READ")) {
    outcome = "Read-only exploration";
    outcomeStatus = "unknown";
  }

  const countParts: string[] = [`${edits} edit${edits === 1 ? "" : "s"} across ${fileCounts.size} file${fileCounts.size === 1 ? "" : "s"}`];
  if (testRuns > 0) {
    const testParts: string[] = [];
    if (testRunsPassed > 0) testParts.push(`${testRunsPassed} passed`);
    if (testRunsFailed > 0) testParts.push(`${testRunsFailed} failed`);
    countParts.push(`${testRuns} test run${testRuns === 1 ? "" : "s"}${testParts.length > 0 ? ` (${testParts.join(", ")})` : ""}`);
  }
  if (commandsCount > 0) {
    countParts.push(`${commandsCount} command${commandsCount === 1 ? "" : "s"}${commandFailures > 0 ? ` (${commandFailures} failed)` : ""}`);
  }
  if (errorsCount > 0) {
    countParts.push(`${errorsCount} error${errorsCount === 1 ? "" : "s"}`);
  }
  const countsSummary = countParts.join(" · ");

  const IDLE_GAP_MS = 5 * 60 * 1000;
  const activeEvents = sorted.filter(
    (e) => e.type !== "TASK_ATTACHED" && e.type !== "TASK_MERGED"
  );
  let durationMs = 0;
  for (let i = 1; i < activeEvents.length; i++) {
    const gap = Number(activeEvents[i].ts) - Number(activeEvents[i - 1].ts);
    if (gap > 0 && gap <= IDLE_GAP_MS) {
      durationMs += gap;
    }
  }
  if (durationMs === 0) {
    for (const r of opts.runs ?? []) {
      if (typeof r.started_at !== "number" || r.ended_at == null) continue;
      const span = Number(r.ended_at) - Number(r.started_at);
      if (span > 0 && span <= 30 * 60 * 1000) {
        durationMs += span;
      }
    }
  }

  const failures = testRunsFailed + commandFailures + errorsCount;

  return {
    outcome,
    outcomeStatus,
    countsSummary,
    durationMs,
    people: [...peopleSet],
    agents: [...agentsSet],
    objective: {
      text: objectiveText,
      fullText: objectiveFullText,
      sourceEventId: objectiveEventId,
      isInferred: false,
    },
    counts: {
      edits,
      files: fileCounts.size,
      testRuns,
      testRunsPassed,
      testRunsFailed,
      testCasesPassed,
      testCasesFailed,
      commandsCount,
      commandFailures,
      errorsCount,
      failures,
      checkpoints: (opts.checkpoints ?? []).length,
      decisions: decisionsCount,
    },
    topFiles,
    keyMoments,
    whatWasTried: [...new Set(whatWasTried)],
    recordedFacts: {
      activities,
      problems,
      unresolvedBlockers,
      importantFiles: topFiles,
    },
    evidenceKnowledge: {
      confirmedDecisions,
      pendingDecisions,
      rejectedApproaches,
    },
    aiInterpretations: {
      summary: opts.cachedSummary?.summaryText ?? null,
      citedEventIds: opts.cachedSummary?.citedEventIds ?? [],
      suggestedNextSteps: opts.cachedSummary?.suggestedNextSteps ?? [],
      eventsHash: opts.cachedSummary?.eventsHash ?? null,
      promptVersion: opts.cachedSummary?.promptVersion ?? null,
      updatedAt: opts.cachedSummary?.createdAt ?? null,
    },
  };
}
