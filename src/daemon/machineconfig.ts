import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { log } from "../shared/log.ts";

/** A packed optional host directory, ready to send with provision. */
export interface PackedMachineConfig {
  hash: string;
  b64: string;
}

const TAR_ARGS = [
  "--sort=name",
  "--owner=0",
  "--group=0",
  "--numeric-owner",
  "--mtime=@0",
  "--exclude=.gitkeep",
  "-C",
] as const;

const ignoredName = (name: string) => name === ".gitkeep";

const warned = new Set<string>();
function warnOnce(dir: string, error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  if (warned.has(message)) return;
  warned.add(message);
  log("machine_config.unreadable", { dir, error: message, hint: "recreate the container if the host directory was replaced" });
}

/**
 * Packs `dir` as a deterministic gzip tar. Missing, empty, or unset dirs yield null so
 * provisioning stays unchanged. A placeholder `.gitkeep` does not count as content.
 */
export function packMachineConfig(dir: string): PackedMachineConfig | null {
  if (!dir) return null;
  let names: string[];
  try {
    if (!existsSync(dir) || !statSync(dir).isDirectory()) return null;
    names = readdirSync(dir);
  } catch (error) {
    // A bind mount whose host directory was replaced reads as missing. The config is optional:
    // provision without it rather than failing every wake.
    warnOnce(dir, error);
    return null;
  }
  if (names.every(ignoredName)) return null;
  const packed = spawnSync("tar", [...TAR_ARGS, dir, "-czf", "-", "."], {
    encoding: "buffer",
    maxBuffer: 32 * 1024 * 1024,
  });
  if (packed.status !== 0 || !packed.stdout?.length) {
    const detail = packed.stderr?.toString().trim() || packed.error?.message || "tar failed";
    throw new Error(`could not pack machine config from ${dir}: ${detail}`);
  }
  return {
    hash: createHash("sha256").update(packed.stdout).digest("hex").slice(0, 16),
    b64: packed.stdout.toString("base64"),
  };
}

/** Scripts plus the current machine-config pack; a change re-provisions on the next wake. */
export function machineRevision(assetsHash: string, configHash: string) {
  return createHash("sha256").update(assetsHash).update("\0").update(configHash).digest("hex").slice(0, 16);
}
