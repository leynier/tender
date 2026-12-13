// Codex on a machine reaches ChatGPT accounts through ccs-remote: a `model_provider` of its own in
// ~/.codex/config.toml. boat manages its own block in the same file, so tender's lines live in
// marked blocks around it: the top-level key first (TOML would read it as part of a table
// otherwise), the provider table last. Re-applied when anything rewrites the file.

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

const HEAD = "# >>> tender: Codex reaches ChatGPT accounts through ccs-remote >>>";
const TAIL = "# >>> tender: ccs-remote provider >>>";
const END = "# <<< tender <<<";
const BLOCK = /# >>> tender[^\n]*\n[\s\S]*?# <<< tender <<<\n?/g;

/** The file with tender's blocks for `baseUrl` (ccs-remote, no /v1), or without them when null. */
export function withCodexProvider(current: string, baseUrl: string | null): string {
  const rest = current.replace(BLOCK, "").replace(/^\n+/, "").trimEnd();
  if (baseUrl === null) return rest ? `${rest}\n` : "";
  const head = `${HEAD}\nmodel_provider = "ccs"\n${END}\n`;
  const tail = `${TAIL}\n[model_providers.ccs]\nname = "ccs-remote"\nbase_url = ${JSON.stringify(`${baseUrl}/v1`)}\nenv_key = "CCS_REMOTE_API_KEY"\nwire_api = "responses"\n${END}\n`;
  return `${head}${rest ? `${rest}\n\n` : "\n"}${tail}`;
}

/** Applies tender's blocks to `path`; true when the file changed. */
export function applyCodexProvider(path: string, baseUrl: string | null): boolean {
  const current = existsSync(path) ? readFileSync(path, "utf8") : "";
  const next = withCodexProvider(current, baseUrl);
  if (next === current) return false;
  writeFileSync(`${path}.tender`, next, { mode: 0o600 });
  renameSync(`${path}.tender`, path);
  return true;
}
