import fs from "node:fs";
import path from "node:path";
import {
  collectHookEvent,
  maybeSpawnBackgroundJobs,
  processNextIntelligenceJob,
  resolveProjectRoot,
  runIntelligenceStartupMaintenance,
  type WorkerRunOptions,
} from "@aiwork/collector";
import { ensureProject, openSqlite } from "@aiwork/db";
import {
  ensureRestrictedDir,
  getIngestorLockPath,
  getSpoolRootDir,
  isPidAlive,
  type SpoolEnvelope,
} from "./spool.js";

const IDLE_EXIT_MS = 60_000;
const POLL_MS = 150;

function acquireIngestorLock(lockPath: string): boolean {
  ensureRestrictedDir(path.dirname(lockPath));
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      try {
        fs.writeFileSync(
          fd,
          JSON.stringify({ pid: process.pid, heartbeatAt: Date.now() }),
          "utf8"
        );
      } finally {
        fs.closeSync(fd);
      }
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") return false;
      try {
        const raw = JSON.parse(fs.readFileSync(lockPath, "utf8")) as {
          pid?: number;
          heartbeatAt?: number;
        };
        const stale =
          !raw.pid ||
          !isPidAlive(raw.pid) ||
          (raw.heartbeatAt != null && Date.now() - raw.heartbeatAt > 90_000);
        if (stale) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        try {
          fs.unlinkSync(lockPath);
          continue;
        } catch {
          /* ignore */
        }
      }
      return false;
    }
  }
  return false;
}

function updateLockHeartbeat(lockPath: string): void {
  try {
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, heartbeatAt: Date.now() }),
      "utf8"
    );
  } catch {
    /* ignore */
  }
}

function releaseIngestorLock(lockPath: string): void {
  try {
    fs.unlinkSync(lockPath);
  } catch {
    /* ignore */
  }
}

export function drainSpoolOnce(opts: {
  spoolDir?: string;
  seenIds?: Set<string>;
  skipBackground?: boolean;
  onProjectRoot?: (projectRoot: string) => void;
} = {}): { processed: number; skippedDuplicates: number; errors: number } {
  const spoolDir = opts.spoolDir ?? getSpoolRootDir();
  if (!fs.existsSync(spoolDir)) return { processed: 0, skippedDuplicates: 0, errors: 0 };

  const files = fs
    .readdirSync(spoolDir)
    .filter((f) => f.endsWith(".json"))
    .sort(); // lexicographic sort preserves <ts>-<seq>-<pid>-<id> order

  const seen = opts.seenIds ?? new Set<string>();
  let processed = 0;
  let skippedDuplicates = 0;
  let errors = 0;

  for (const file of files) {
    const full = path.join(spoolDir, file);
    try {
      const content = fs.readFileSync(full, "utf8");
      const env = JSON.parse(content) as SpoolEnvelope;
      if (env.id && seen.has(env.id)) {
        fs.unlinkSync(full);
        skippedDuplicates++;
        continue;
      }
      if (env.id) seen.add(env.id);

      const rawObj = env.raw && typeof env.raw === "object" ? (env.raw as Record<string, unknown>) : null;
      const roots = rawObj
        ? Array.isArray(rawObj.workspace_roots)
          ? (rawObj.workspace_roots as string[])
          : Array.isArray(rawObj.workspacePaths)
            ? (rawObj.workspacePaths as string[])
            : null
        : null;
      const res = collectHookEvent(env.agent, env.raw, {
        projectRoot: resolveProjectRoot(roots, env.cwd || undefined),
        preRedactions: env.lightRedactions ?? 0,
      });
      if (res.projectRoot && opts.onProjectRoot) {
        opts.onProjectRoot(res.projectRoot);
      }
      if (!opts.skipBackground) {
        maybeSpawnBackgroundJobs(res);
      }
      fs.unlinkSync(full);
      processed++;
    } catch {
      errors++;
      // Leave unreadable/malformed or transient-error file? If JSON parse fails, remove to avoid poison pill
      try {
        JSON.parse(fs.readFileSync(full, "utf8"));
      } catch {
        try {
          fs.unlinkSync(full);
        } catch {
          /* ignore */
        }
      }
    }
  }

  return { processed, skippedDuplicates, errors };
}

export async function runIngestorCmd(
  opts: {
    daemon?: boolean;
    idleExitMs?: number;
    spoolDir?: string;
    skipBackground?: boolean;
    workerOpts?: WorkerRunOptions;
  } = {}
): Promise<void> {
  const lockPath = getIngestorLockPath();
  if (!acquireIngestorLock(lockPath)) {
    return;
  }

  const seenIds = new Set<string>();
  const idleLimit = opts.idleExitMs ?? IDLE_EXIT_MS;
  let lastWorkAt = Date.now();
  const knownRoots = new Set<string>();
  const maintainedRoots = new Set<string>();
  if (fs.existsSync(path.join(process.cwd(), ".aiwork", "aiwork.db"))) {
    knownRoots.add(process.cwd());
  }

  let workerInFlight: Promise<void> | null = null;
  let lastWorkerCheckAt = 0;
  let forceWorkerCheck = true;
  const triggerAsyncIntelligenceWorker = () => {
    if (workerInFlight || knownRoots.size === 0) return;
    if (!forceWorkerCheck && Date.now() - lastWorkerCheckAt < 500) return;
    forceWorkerCheck = false;
    lastWorkerCheckAt = Date.now();
    workerInFlight = (async () => {
      for (const rootDir of Array.from(knownRoots)) {
        const dbFile = path.join(rootDir, ".aiwork", "aiwork.db");
        if (!fs.existsSync(dbFile)) continue;
        const client = openSqlite(rootDir);
        try {
          const proj = ensureProject(client, rootDir);
          if (!maintainedRoots.has(rootDir)) {
            maintainedRoots.add(rootDir);
            await runIntelligenceStartupMaintenance(client, proj.id);
          }
          const jobRes = await processNextIntelligenceJob(client, opts.workerOpts);
          if (jobRes.ran) {
            lastWorkAt = Date.now();
            forceWorkerCheck = true;
          }
        } catch {
          /* never crash ingestor daemon */
        } finally {
          client.sqlite.close();
        }
      }
    })().finally(() => {
      workerInFlight = null;
    });
  };

  try {
    do {
      updateLockHeartbeat(lockPath);
      const res = drainSpoolOnce({
        spoolDir: opts.spoolDir,
        seenIds,
        skipBackground: opts.skipBackground,
        onProjectRoot: (r) => knownRoots.add(r),
      });
      if (res.processed > 0 || res.skippedDuplicates > 0) {
        lastWorkAt = Date.now();
        forceWorkerCheck = true;
        if (seenIds.size > 10_000) seenIds.clear();
      }

      if (opts.daemon && !workerInFlight && Date.now() - lastWorkAt >= idleLimit) break;

      // Run intelligence asynchronously so spool draining is NEVER blocked by slow LLMs
      triggerAsyncIntelligenceWorker();

      if (!opts.daemon) {
        if (workerInFlight) await workerInFlight;
        break;
      }
      await new Promise((r) => setTimeout(r, POLL_MS));
    } while (true);
  } finally {
    const pendingWorker = workerInFlight as Promise<void> | null;
    if (pendingWorker) {
      await pendingWorker.catch(() => {});
    }
    releaseIngestorLock(lockPath);
  }
}
