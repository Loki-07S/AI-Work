import { listEventsForTask, updateTaskTitleFromAi, type SqliteDb } from "@aiwork/db";
import { redactText } from "@aiwork/redact";

export const TITLE_SYSTEM_PROMPT =
  "Write a task title for a developer work log. One line, under 60 characters, imperative verb first (Fix, Add, Refactor, Investigate, Explain, Review), specific nouns from the files or error. No quotes, no punctuation at the end, no ids. Reply with the title only.";

export function sanitizeGeneratedTitle(raw: string): string | null {
  if (!raw || typeof raw !== "string") return null;
  const firstLine =
    raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0) ?? "";

  if (!firstLine) return null;

  let cleaned = firstLine
    .replace(/^["'`]+|["'`]+$/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.,;:!?]+$/, "")
    .trim();

  if (!cleaned) return null;

  if (cleaned.length > 60) {
    cleaned = cleaned.slice(0, 60).trim().replace(/[.,;:!?]+$/, "").trim();
  }

  if (!cleaned) return null;

  const redacted = redactText(cleaned);
  if (redacted.count > 0) {
    return null;
  }

  return cleaned;
}

export type GenerateTaskTitleOptions = {
  apiKey?: string;
  geminiApiKey?: string;
  model?: string;
  fetchImpl?: typeof fetch;
  force?: boolean;
};

export type GenerateTaskTitleResult = {
  updated: boolean;
  title?: string;
  reason?: string;
};

export function buildTitlePromptInput(
  client: SqliteDb,
  taskId: string
): { prompt: string; files: string[]; testStatus: "passed" | "failed" | "none" } {
  const evs = listEventsForTask(client, taskId, 200);
  let prompt = "";
  const files: string[] = [];
  const seenFiles = new Set<string>();
  let testStatus: "passed" | "failed" | "none" = "none";

  for (const e of evs) {
    let p: Record<string, unknown> = {};
    try {
      p = JSON.parse(e.payloadJson) as Record<string, unknown>;
    } catch {
      p = {};
    }

    if (!prompt && e.type === "USER_PROMPT" && typeof p.text === "string") {
      const clipped = p.text.replace(/\s+/g, " ").trim().slice(0, 800);
      prompt = redactText(clipped).text;
    }

    if ((e.type === "FILE_EDIT" || e.type === "FILE_READ") && typeof p.path === "string" && p.path) {
      const redactedPath = redactText(p.path).text;
      if (!seenFiles.has(redactedPath) && files.length < 10) {
        seenFiles.add(redactedPath);
        files.push(redactedPath);
      }
    }

    if (e.type === "TEST") {
      if (p.passed === false) testStatus = "failed";
      else if (p.passed === true && testStatus !== "failed") testStatus = "passed";
    }
  }

  return { prompt, files, testStatus };
}

export async function generateTaskTitle(
  client: SqliteDb,
  taskId: string,
  opts: GenerateTaskTitleOptions = {}
): Promise<GenerateTaskTitleResult> {
  try {
    const row = client.sqlite
      .prepare(`SELECT id, title_source as titleSource FROM tasks WHERE id = ?`)
      .get(taskId) as { id: string; titleSource: string } | undefined;

    if (!row) return { updated: false, reason: "not_found" };
    if (!opts.force && (row.titleSource === "manual" || row.titleSource === "ai")) {
      return { updated: false, reason: `already_${row.titleSource}` };
    }

    const anthropicKey = opts.apiKey !== undefined ? opts.apiKey : process.env.ANTHROPIC_API_KEY;
    const geminiKey = opts.geminiApiKey !== undefined ? opts.geminiApiKey : process.env.GEMINI_API_KEY;

    if (!anthropicKey && !geminiKey) {
      return { updated: false, reason: "no_api_key" };
    }

    const { prompt, files, testStatus } = buildTitlePromptInput(client, taskId);
    if (!prompt && files.length === 0) {
      return { updated: false, reason: "no_input" };
    }

    const userContent = [
      `Prompt: ${prompt || "(none)"}`,
      `Files: ${files.length > 0 ? files.join(", ") : "(none)"}`,
      `Tests: ${testStatus}`,
    ].join("\n");

    const fetchFn = opts.fetchImpl ?? fetch;
    let rawReply = "";
    let lastErrorReason = "";

    if (anthropicKey) {
      const model = opts.model ?? process.env.AIWORK_MODEL_FAST ?? "claude-haiku-5-5";
      const res: any = await fetchFn("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": anthropicKey,
          "anthropic-version": "2023-06-01",
        },
        signal: AbortSignal.timeout(15000),
        body: JSON.stringify({
          model,
          max_tokens: 40,
          system: TITLE_SYSTEM_PROMPT,
          messages: [{ role: "user", content: userContent }],
        }),
      });
      if (res.ok) {
        const body = (await res.json()) as {
          content?: Array<{ type: string; text?: string }>;
        };
        rawReply = body.content?.find((c) => c.type === "text")?.text ?? "";
      } else {
        const errBody = await res.text().catch(() => "");
        lastErrorReason = `api_${res.status}: ${errBody.slice(0, 120)}`;
      }
    }

    if (!rawReply && geminiKey) {
      const candidates = [
        opts.model ?? process.env.AIWORK_GEMINI_MODEL ?? process.env.AIWORK_MODEL_FAST ?? "gemini-3.8-flash",
        "gemini-flash-latest",
        "gemini-3.5-flash-lite",
      ];
      for (const model of [...new Set(candidates)]) {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(geminiKey)}`;
        const res: any = await fetchFn(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          signal: AbortSignal.timeout(15000),
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: TITLE_SYSTEM_PROMPT }] },
            contents: [{ role: "user", parts: [{ text: userContent }] }],
            generationConfig: { maxOutputTokens: 100 },
          }),
        });
        if (res.ok) {
          const body = (await res.json()) as {
            candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
          };
          rawReply = body.candidates?.[0]?.content?.parts?.[0]?.text ?? "";
          lastErrorReason = "";
          break;
        } else {
          const errBody = await res.text().catch(() => "");
          lastErrorReason = `gemini_${res.status}: ${errBody.slice(0, 120)}`;
          if (res.status !== 404 && res.status !== 429 && res.status !== 503) break;
        }
      }
    }

    if (!rawReply && lastErrorReason) {
      return { updated: false, reason: lastErrorReason };
    }

    const sanitized = sanitizeGeneratedTitle(rawReply);
    if (!sanitized) {
      return { updated: false, reason: "rejected" };
    }

    const updated = updateTaskTitleFromAi(client, taskId, sanitized);
    return updated ? { updated: true, title: sanitized } : { updated: false, reason: "race_or_manual" };
  } catch (err) {
    return { updated: false, reason: `error: ${err instanceof Error ? err.message : String(err)}` };
  }
}
