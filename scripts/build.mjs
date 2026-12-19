// Compiles the daemon and CLI with Bun AOT, bundles the watchdog for the Node on each machine,
// and builds the web panel into dist/panel.
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync } from "node:fs";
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
const define = ["--define", `__TENDER_VERSION__=${JSON.stringify(version)}`];

const runAsync = async (cmd) => {
  const proc = Bun.spawn(cmd, { cwd: root, stdout: "ignore", stderr: "inherit" });
  const code = await proc.exited;
  if (code !== 0) throw new Error(`command failed (${code}): ${cmd.join(" ")}`);
};

mkdirSync(join(root, "dist"), { recursive: true });
await Promise.all([
  runAsync(["bun", "compile", "--trim", "src/daemon/main.ts", "--outfile", "dist/daemon", ...define]),
  runAsync(["bun", "compile", "--trim", "src/cli/main.ts", "--outfile", "dist/cli", ...define]),
  // The watchdog ships as base64 inside provision.sh, so it stays a small Node script rather than
  // an AOT executable. It runs on the Node that ships with the machine.
  runAsync(["bun", "build", "src/watchdog/main.ts", "--outfile", "dist/watchdog.mjs", "--target", "node", "--format", "esm", ...define]),
  // The web panel (Vite, React, Tailwind CSS, shadcn/ui) into dist/panel.
  runAsync(["bun", "--filter", "@tender/web", "build"]),
]);
cpSync(join(root, "src/daemon/provision.sh"), join(root, "dist/provision.sh"));
console.log(`built ${version}`);
