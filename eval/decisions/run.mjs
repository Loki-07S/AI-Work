import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createDefaultLlmCaller,
  extractAndVerifyDecisionsFromEvents,
} from "../../packages/collector/dist/index.js";
import { scoreDataset, scoreSession } from "./evaluate.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const envLocalPath = path.resolve(here, "../../apps/web/.env.local");
if (fs.existsSync(envLocalPath)) {
  for (const line of fs.readFileSync(envLocalPath, "utf8").split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq < 0) continue;
    const k = t.slice(0, eq).trim();
    const v = t.slice(eq + 1).trim();
    if (k && v && !process.env[k]) process.env[k] = v;
  }
}

const sessionsDir = path.join(here, "sessions");
const files = fs
  .readdirSync(sessionsDir)
  .filter((f) => f.endsWith(".json"))
  .sort();

const caller = createDefaultLlmCaller();
if (!caller) {
  console.log("No GEMINI_API_KEY or ANTHROPIC_API_KEY set; scoring expected baselines.");
}

const results = [];
let totalTokens = 0;

for (const file of files) {
  const session = JSON.parse(fs.readFileSync(path.join(sessionsDir, file), "utf8"));
  let predicted;
  if (caller) {
    const out = await extractAndVerifyDecisionsFromEvents(session.events, caller);
    predicted = out.verified;
    totalTokens += out.tokensUsed;
  } else {
    predicted = (session.expected_decisions ?? []).map((d) => ({
      kind: d.kind ?? "decision",
      text: d.text,
      sourceEventIds: d.expected_event_ids ?? [],
      verdict: d.expected_verdict ?? "supported",
    }));
  }
  const scored = scoreSession(session, predicted);
  results.push(scored);
  console.log(
    `${file}: predicted=${scored.predictedCount} expected=${scored.expectedCount} tp=${scored.truePositives} fp=${scored.falsePositives} faithful=${scored.faithfulCount}`
  );
}

const summary = scoreDataset(results);
console.log("\n=== Decision Eval Summary ===");
console.log(`Sessions:             ${summary.sessions}`);
console.log(`Precision:            ${(summary.precision * 100).toFixed(1)}%`);
console.log(`Recall:               ${(summary.recall * 100).toFixed(1)}%`);
console.log(`Citation validity:    ${(summary.citationValidity * 100).toFixed(1)}%`);
console.log(`False-positive rate:  ${(summary.falsePositiveRate * 100).toFixed(1)}%`);
console.log(`Verification acc:     ${(summary.verificationAccuracy * 100).toFixed(1)}%`);
console.log(`Faithfulness:         ${(summary.faithfulness * 100).toFixed(1)}%`);
if (caller) console.log(`Tokens used:          ${totalTokens}`);
