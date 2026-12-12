import fs from "node:fs";
import path from "node:path";
import { collectHookEvent, maybeSpawnBackgroundJobs, resolveProjectRoot } from "@aiwork/collector";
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

      const roots =
        env.raw && typeof env.raw === "object" && Array.isArray((env.raw as { workspace_roots?: string[] }).workspace_roots)
          ? (env.raw as { workspace_roots: string[] }).workspace_roots
          : null;
      const res = collectHookEvent(env.agent, env.raw, {
        projectRoot: resolveProjectRoot(roots, env.cwd || undefined),
        preRedactions: env.lightRedactions ?? 0,
      });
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

export async function runIngestorCmd(opts: { daemon?: boolean; idleExitMs?: number } = {}): Promise<void> {
  const lockPath = getIngestorLockPath();
  if (!acquireIngestorLock(lockPath)) {
    return;
  }

  const seenIds = new Set<string>();
  const idleLimit = opts.idleExitMs ?? IDLE_EXIT_MS;
  let lastWorkAt = Date.now();

  try {
    do {
      updateLockHeartbeat(lockPath);
      const res = drainSpoolOnce({ seenIds });
      if (res.processed > 0 || res.skippedDuplicates > 0) {
        lastWorkAt = Date.now();
        if (seenIds.size > 10_000) seenIds.clear();
      }
      if (!opts.daemon) break;
      if (Date.now() - lastWorkAt >= idleLimit) break;
      await new Promise((r) => setTimeout(r, POLL_MS));
    } while (true);
  } finally {
    releaseIngestorLock(lockPath);
  }
}
