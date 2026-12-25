// provision.sh installs the latest agent CLIs into user-local bins and prefers those over the image copies.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";

const provision = readFileSync(new URL("../src/daemon/provision.sh", import.meta.url), "utf8");
const helpers = provision.match(/# First x\.y\.z[\s\S]*?\nrequire_cli\(\) \{[\s\S]*?\n\}\n/)![0]!;
if (!helpers.includes("cli_latest()")) throw new Error("cli-provision helpers were not extracted");

const run = (script: string, env: NodeJS.ProcessEnv = {}) =>
  execFileSync("bash", ["-c", `${helpers}\n${script}`], { encoding: "utf8", env: { ...process.env, ...env } }).trim();

describe("agent CLI provisioning", () => {
  it("reads the vendor version from each CLI's --version line", () => {
    expect(run(`cli_semver '2.1.353 (Claude Code)'`)).toBe("2.1.353");
    expect(run(`cli_semver 'codex-cli 0.179.0'`)).toBe("0.179.0");
    expect(run(`cli_semver 'opencode v2.6.4'`)).toBe("2.6.4");
    expect(run(`cli_semver '1.6.1'`)).toBe("1.6.1");
  });

  it("treats OpenCode 1.x as missing so provision installs 2.x", () => {
    expect(run(`cli_semver 'opencode 1.19.6'`)).toBe("1.19.6");
    expect(run(`case "$(cli_semver 'opencode 1.19.6')" in 2.*) echo yes ;; *) echo no ;; esac`)).toBe("no");
    expect(run(`case "$(cli_semver 'opencode v2.6.4')" in 2.*) echo yes ;; *) echo no ;; esac`)).toBe("yes");
  });

  it("installs when the binary is missing or behind latest, and keeps a current copy", () => {
    const dir = mkdtempSync(join(tmpdir(), "cli-"));
    mkdirSync(join(dir, "bin"));
    const stub = (name: string, version: string) => {
      const path = join(dir, "bin", name);
      writeFileSync(path, `#!/usr/bin/env bash\necho '${version}'\n`);
      chmodSync(path, 0o755);
      return path;
    };
    const needs = (bin: string, latest: string) => {
      try {
        execFileSync("bash", ["-c", `${helpers}\nneeds_cli "$1" "$2"`, "needs-cli", bin, latest]);
        return true;
      } catch {
        return false;
      }
    };
    expect(needs(join(dir, "bin", "missing"), "2.1.353")).toBe(true);
    expect(needs(stub("old", "2.1.336 (Claude Code)"), "2.1.353")).toBe(true);
    expect(needs(stub("current", "2.1.353 (Claude Code)"), "2.1.353")).toBe(false);
    expect(needs(stub("unknown-latest", "2.1.336 (Claude Code)"), "")).toBe(false);
  });

  it("reads latest versions from the vendor metadata provision queries", () => {
    expect(run(`printf '%s' '{"tag_name":"rust-v0.179.0"}' | json_field tag_name`)).toBe("0.179.0");
    expect(run(`printf '%s' '{"version":"2.6.4"}' | json_field version`)).toBe("2.6.4");
    expect(run(`printf '%s' '{"version":"1.6.1"}' | json_field version`)).toBe("1.6.1");
    expect(run(`printf '%s' 'not-json' | json_field version`)).toBe("");
    expect(run(`cli_latest '2.1.353'`)).toBe("2.1.353");
    expect(run(`cli_latest '<html>nope</html>'`)).toBe("");
  });

  it("installs from the official latest channels and puts those bins first on T3's PATH", () => {
    expect(provision).toContain("https://claude.ai/install.sh");
    expect(provision).toContain("https://chatgpt.com/codex/install.sh");
    expect(provision).toContain("https://opencode.ai/v2/install");
    expect(provision).toContain("https://antigravity.google/cli/install.sh");
    expect(provision).toContain('Environment=PATH=$HOME/.opencode/bin:$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin');
    expect(provision).toContain('"$agy_bin" update');
    expect(provision).toContain('ln -sfn "$opencode_bin" "$HOME/.local/bin/opencode"');
    expect(provision).toContain("binaryPath: process.env.OPENCODE_BIN");
    expect(provision).toContain("OPENCODE_AUTH_B64");
    expect(provision).toContain("antigravity-acp");
    expect(provision).toContain("antigravity-oauth-token");
    expect(provision).toContain('{"auth":{"type":"oauth-personal"}}');
    expect(provision).toContain('"$agy_bin" usage --json');
  });

  it("unpacks an optional machine-config bundle and runs install.sh when the hash changed", () => {
    expect(provision).toContain("MACHINE_CONFIG_B64");
    expect(provision).toContain("machine-config.hash");
    expect(provision).toContain('bash "$dir/machine-config/install.sh"');
  });
});

describe("T3 release", () => {
  const PIN = "0.1.18-nightly.20261224.6720";
  const target = provision.match(/newest_version\(\)[\s\S]*?\nt3_target\(\) \{[\s\S]*?\n\}\n/)![0]!;
  /** What a machine whose service runs `current` gets; undefined: a new machine, with no service. */
  const release = (current?: string) => {
    const unit = join(mkdtempSync(join(tmpdir(), "t3-unit-")), "t3code.service");
    if (current) writeFileSync(unit, `[Service]\nExecStart=/home/user/.t3/runtime/versions/${current}/t3 __service-launcher\n`);
    // The script's own options: a failing step ends provisioning.
    return execFileSync("bash", ["-c", `set -euo pipefail\n${target}\nr="$(t3_target "$1" "$2")"\necho "$r"`, "t3", PIN, unit], { encoding: "utf8" }).trim();
  };

  it("installs the pin on a new machine, which has no service yet", () => {
    expect(release()).toBe(PIN);
  });

  it("moves older releases to the pin and keeps a newer nightly", () => {
    expect(release("0.1.17-nightly.20261219.6451")).toBe(PIN);
    expect(release("0.1.17")).toBe(PIN);
    expect(release(PIN)).toBe(PIN);
    expect(release("0.1.18-nightly.20261225.6761")).toBe("0.1.18-nightly.20261225.6761");
  });

  it("takes the newest nightly, never stable, when a stable release is ahead of the pin", () => {
    expect(release("0.1.18")).toBe("nightly");
    expect(release("0.2.0")).toBe("nightly");
  });

  it("never lets the installer fall back to its stable default", () => {
    expect(provision.match(/t3\.codes\/install\.sh/g)).toHaveLength(1);
    expect(provision).toContain('T3CODE_CHANNEL=nightly T3CODE_VERSION="${target#nightly}"');
  });
});
