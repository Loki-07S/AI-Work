import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cliRoot = path.resolve(__dirname, "..");
const dist = path.join(cliRoot, "dist");

// Ensure shebang on bin
const binPath = path.join(dist, "bin.js");
if (fs.existsSync(binPath)) {
  let content = fs.readFileSync(binPath, "utf8");
  if (!content.startsWith("#!")) {
    content = "#!/usr/bin/env node\n" + content;
    fs.writeFileSync(binPath, content);
  }
}

// Bundle minimal single-file hook (hook-fast.ts -> dist/hook.js)
const req = createRequire(path.join(cliRoot, "package.json"));
let esbuild;
try {
  esbuild = req("esbuild");
} catch {
  esbuild = req(path.resolve(cliRoot, "../../node_modules/.pnpm/esbuild@0.24.2/node_modules/esbuild"));
}
await esbuild.build({
  entryPoints: [path.join(cliRoot, "src", "hook-fast.ts")],
  outfile: path.join(dist, "hook.js"),
  bundle: true,
  platform: "node",
  format: "esm",
  minify: true,
  target: "node20",
});
