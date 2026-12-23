#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runHookProcess } from "@aiwork/collector";
import { loadCredentials } from "@aiwork/sync";

const agentArg = process.argv.find((a) => a.startsWith("--agent="));
const rawAgent = agentArg?.slice("--agent=".length);
const agent =
  rawAgent === "claude_code"
    ? "claude_code"
    : rawAgent === "antigravity"
      ? "antigravity"
      : "cursor";

await runHookProcess(agent);

try {
  const creds = loadCredentials();
  if (creds?.accessToken && creds?.apiBaseUrl) {
    const projectRoot = process.cwd();
    const aiworkDir = path.join(projectRoot, ".aiwork");
    if (fs.existsSync(aiworkDir)) {
      const stampPath = path.join(aiworkDir, "last_auto_sync");
      const now = Date.now();
      let last = 0;
      if (fs.existsSync(stampPath)) {
        last = Number(fs.readFileSync(stampPath, "utf8").trim()) || 0;
      }
      if (now - last >= 15_000) {
        fs.writeFileSync(stampPath, String(now));
        const __dirname = path.dirname(fileURLToPath(import.meta.url));
        const binJs = path.resolve(__dirname, "bin.js");
        const child = spawn(process.execPath, [binJs, "sync", "--quiet"], {
          cwd: projectRoot,
          detached: true,
          stdio: "ignore",
          windowsHide: true,
        });
        child.unref();
      }
    }
  }
} catch {
  // Never fail a hook because of background sync
}
