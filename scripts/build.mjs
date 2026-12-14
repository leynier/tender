// Bundles the daemon, the CLI and the machine watchdog into dist/*.mjs, and the web panel into dist/panel.
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { readFileSync, cpSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
let commit = process.env.TENDER_COMMIT ?? "";
if (!commit) {
  try {
    commit = execFileSync("git", ["-C", root, "rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim();
  } catch {
    commit = "unknown";
  }
}
const version = `${pkg.version}+${commit}`;
const common = {
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node24",
  sourcemap: false,
  logLevel: "warning",
  define: { __TENDER_VERSION__: JSON.stringify(version) },
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
};
mkdirSync(join(root, "dist"), { recursive: true });
await Promise.all([
  build({ ...common, entryPoints: [join(root, "src/daemon/main.ts")], outfile: join(root, "dist/daemon.mjs") }),
  build({
    ...common,
    entryPoints: [join(root, "src/cli/main.ts")],
    outfile: join(root, "dist/cli.mjs"),
    banner: { js: `#!/usr/bin/env node\n${common.banner.js}` },
  }),
  // Runs on machines with the Node that ships there: no dependencies, one file.
  build({ ...common, entryPoints: [join(root, "src/watchdog/main.ts")], outfile: join(root, "dist/watchdog.mjs") }),
]);
// The web panel (Vite, React, Tailwind, shadcn/ui) into dist/panel.
execFileSync("pnpm", ["--filter", "@tender/web", "build"], { cwd: root, stdio: ["ignore", "ignore", "inherit"] });
cpSync(join(root, "src/daemon/provision.sh"), join(root, "dist/provision.sh"));
console.log(`built ${version}`);
