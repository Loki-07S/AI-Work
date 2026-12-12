import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const hookJs = path.resolve(here, "../apps/cli/dist/hook.js");
const runs = Number(process.env.BENCH_RUNS ?? 30);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aiwork-bench-hook-"));
const spoolDir = path.join(tmp, "spool");
const lockFile = path.join(tmp, "ingestor.lock");
// Pre-populate a live lock so the benchmark measures pure hook + spool speed without spawning ingestor
fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, heartbeatAt: Date.now() }));

const times = [];
for (let i = 0; i < runs; i++) {
  const s = performance.now();
  const res = spawnSync(process.execPath, [hookJs, "--agent", "cursor"], {
    cwd: tmp,
    input: JSON.stringify({
      hook_event_name: "postToolUse",
      tool_name: "Read",
      tool_input: { path: "src/index.ts" },
      conversation_id: "bench_conv",
      workspace_roots: [tmp],
    }),
    env: {
      ...process.env,
      AIWORK_SPOOL_DIR: spoolDir,
      AIWORK_INGESTOR_LOCK: lockFile,
    },
    encoding: "utf8",
    windowsHide: true,
  });
  if (res.status !== 0) {
    console.error("Hook failed:", res.stderr);
  }
  times.push(performance.now() - s);
}

times.sort((a, b) => a - b);
const p50 = +times[Math.floor(times.length * 0.5)].toFixed(1);
const p95 = +times[Math.min(times.length - 1, Math.floor(times.length * 0.95))].toFixed(1);

try {
  fs.rmSync(tmp, { recursive: true, force: true });
} catch {
  /* ignore */
}

console.log(JSON.stringify({ runs, p50Ms: p50, p95Ms: p95 }));
const warnP50 = Number(process.env.BENCH_HOOK_WARN_P50 ?? 250);
const warnP95 = Number(process.env.BENCH_HOOK_WARN_P95 ?? 450);
if (p50 > warnP50 || p95 > warnP95) {
  console.warn(`WARN: hook latency above threshold (p50=${p50}ms > ${warnP50}ms or p95=${p95}ms > ${warnP95}ms)`);
}
