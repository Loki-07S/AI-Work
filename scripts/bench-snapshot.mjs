import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { snapshotWorkingTree } from "../packages/git/dist/index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = process.argv[2] ? path.resolve(process.argv[2]) : path.resolve(here, "..");
const runs = Number(process.env.BENCH_RUNS ?? 10);

const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], {
  cwd: repo,
  encoding: "utf8",
  maxBuffer: 64 * 1024 * 1024,
  windowsHide: true,
})
  .trim()
  .split(/\r?\n/)
  .filter(Boolean);

const t0 = performance.now();
const cold = snapshotWorkingTree(repo, {
  projectId: "bench",
  taskId: "bench",
  trigger: "manual",
});
const coldMs = +(performance.now() - t0).toFixed(1);
const prevTree = cold?.tree ?? null;
if (cold?.ref) {
  try {
    execFileSync("git", ["update-ref", "-d", cold.ref], { cwd: repo, windowsHide: true });
  } catch {
    /* ignore */
  }
}

const warmTimes = [];
for (let i = 0; i < runs; i++) {
  const s = performance.now();
  snapshotWorkingTree(repo, {
    projectId: "bench",
    taskId: "bench",
    trigger: "manual",
    prevTree,
  });
  warmTimes.push(performance.now() - s);
}

warmTimes.sort((a, b) => a - b);
const warmP50Ms = +warmTimes[Math.floor(warmTimes.length * 0.5)].toFixed(1);
const warmP95Ms = +warmTimes[Math.min(warmTimes.length - 1, Math.floor(warmTimes.length * 0.95))].toFixed(1);

console.log(JSON.stringify({ repoFiles: files.length, coldMs, warmRuns: runs, warmP50Ms, warmP95Ms }));
const warnWarm = Number(process.env.BENCH_SNAP_WARN_MS ?? 1000);
if (warmP50Ms > warnWarm) {
  console.warn(`WARN: warm snapshot p50 (${warmP50Ms}ms) exceeded ${warnWarm}ms`);
}
