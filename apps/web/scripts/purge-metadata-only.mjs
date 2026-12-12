/**
 * Standalone purge script to downgrade existing projects to 'metadata_only'
 * and strip excluded prompt/response/command/diff fields from cloud rows.
 *
 * Usage:
 *   node apps/web/scripts/purge-metadata-only.mjs [--org <orgId>] [--project <projectId>] [--dry-run]
 */
import { readFileSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { sanitizeEventForSyncLevel } from "@aiwork/sync";

const __dirname = dirname(fileURLToPath(import.meta.url));
const envPath = resolve(__dirname, "../.env.local");
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, "utf8").split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const i = t.indexOf("=");
    if (i < 0) continue;
    const k = t.slice(0, i).trim();
    const v = t.slice(i + 1).trim();
    if (k && v && !process.env[k]) process.env[k] = v;
  }
}

const args = process.argv.slice(2);
const flag = (name) => {
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : undefined;
};
const orgId = flag("--org");
const projectId = flag("--project");
const dryRun = args.includes("--dry-run");

const dbUrl =
  process.env.DATABASE_ADMIN_URL ||
  process.env.MIGRATION_DATABASE_URL ||
  process.env.DATABASE_URL;
if (!dbUrl) {
  console.error("ERROR: DATABASE_ADMIN_URL (or DATABASE_URL) is not set.");
  process.exit(1);
}

const req = createRequire(resolve(__dirname, "../package.json"));
const { default: postgres } = await import(pathToFileURL(req.resolve("postgres")).href);
const sql = postgres(dbUrl, { max: 1, ssl: "require" });

try {
  const result = await sql.begin(async (tx) => {
    const targetProjects = projectId
      ? await tx`SELECT id, org_id FROM projects WHERE id = ${projectId}`
      : orgId
        ? await tx`SELECT id, org_id FROM projects WHERE org_id = ${orgId}`
        : await tx`SELECT id, org_id FROM projects`;

    let projectsUpdated = 0;
    let eventsPurged = 0;

    for (const p of targetProjects) {
      const evRows = await tx`
        SELECT id, type, summary, payload_json, redactions, redaction_version
        FROM events WHERE project_id = ${p.id}
      `;
      if (!dryRun) {
        await tx`UPDATE projects SET sync_level = 'metadata_only', updated_at = ${Date.now()} WHERE id = ${p.id}`;
        for (const ev of evRows) {
          const clean = sanitizeEventForSyncLevel(ev, "metadata_only");
          await tx`
            UPDATE events
            SET summary = ${String(clean.summary ?? "")},
                payload_json = ${String(clean.payload_json ?? "{}")},
                raw_payload = NULL,
                search_tsv = to_tsvector('english', coalesce(${String(clean.summary ?? "")}, ''))
            WHERE id = ${ev.id}
          `;
        }
      }
      projectsUpdated++;
      eventsPurged += evRows.length;
    }

    return { dryRun, projectsUpdated, eventsPurged };
  });

  console.log("Metadata-only purge complete:", JSON.stringify(result, null, 2));
} finally {
  await sql.end();
}
