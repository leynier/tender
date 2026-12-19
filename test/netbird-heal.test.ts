// The NetBird self-heal script that provision.sh installs, run with stub commands in a temp dir.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";

const provision = readFileSync(new URL("../src/daemon/provision.sh", import.meta.url), "utf8");
const script = provision.match(/<<'HEAL'\n([\s\S]*?)\nHEAL\n/)![1]!;

let dir: string;
const path = (name: string) => join(dir, name);
const stub = (name: string, body: string) => {
  writeFileSync(path(`bin/${name}`), `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(path(`bin/${name}`), 0o755);
};

/** Runs the script once: curl answers `reachable`, NetBird shows `management` and `drops` sync drops. */
function run({ reachable, management = "Connected", drops = 0 }: { reachable: boolean; management?: string; drops?: number }) {
  writeFileSync(path("client.log"), "INFO ok\n".repeat(5) + "WARN Sync stream is unhealthy: EOF\n".repeat(drops));
  stub("curl", `exit ${reachable ? 0 : 7}`);
  stub("netbird", `[ "$1" = status ] && echo "Management: ${management}"; exit 0`);
  execFileSync("bash", [path("heal.sh")], {
    env: {
      PATH: `${path("bin")}:/usr/bin:/bin`,
      HEAL_PROBE_FILE: path("probe-url"),
      HEAL_RUN_DIR: path("run"),
      HEAL_LAST_FILE: path("last"),
      HEAL_NETBIRD_LOG: path("client.log"),
      HEAL_NETBIRD_DIRS: path("nb"),
    },
  });
}
const calls = () => (existsSync(path("calls")) ? readFileSync(path("calls"), "utf8") : "");
const logs = () => (existsSync(path("logs")) ? readFileSync(path("logs"), "utf8") : "");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "heal-"));
  mkdirSync(path("bin"));
  mkdirSync(path("nb"));
  writeFileSync(path("nb/default.json"), "{}");
  writeFileSync(path("heal.sh"), script);
  writeFileSync(path("probe-url"), "http://hub:9317/\n");
  stub("systemctl", `echo "systemctl $*" >>"${path("calls")}"`);
  stub("logger", `shift 2; echo "$*" >>"${path("logs")}"`);
  stub("sleep", "exit 0");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("tender-netbird-heal", () => {
  it("does nothing while ccs-remote answers", () => {
    for (let i = 0; i < 5; i++) run({ reachable: true, drops: 50 });
    expect(calls()).toBe("");
  });

  it("re-registers after 3 failed minutes with the management sync dropping, and drops the old identity", () => {
    run({ reachable: false, drops: 40 });
    run({ reachable: false, drops: 40 });
    expect(calls()).toBe("");
    run({ reachable: false, drops: 40 });
    expect(calls()).toContain("systemctl restart tender-netbird.service");
    expect(existsSync(path("nb/default.json"))).toBe(false);
    expect(logs()).toMatch(/re-registering/);
  });

  it("leaves a healthy-looking NetBird alone: the hub itself may be down", () => {
    for (let i = 0; i < 4; i++) run({ reachable: false, management: "Connected", drops: 2 });
    expect(calls()).toBe("");
    expect(logs()).toMatch(/not re-registering/);
  });

  it("re-registers at most once every 15 minutes", () => {
    for (let i = 0; i < 3; i++) run({ reachable: false, management: "Disconnected" });
    writeFileSync(path("calls"), "");
    for (let i = 0; i < 3; i++) run({ reachable: false, management: "Disconnected" });
    expect(calls()).toBe("");
    expect(logs()).toMatch(/waiting/);
  });

  it("starts counting again once the probe succeeds", () => {
    run({ reachable: false, drops: 40 });
    run({ reachable: false, drops: 40 });
    run({ reachable: true });
    run({ reachable: false, drops: 40 });
    expect(calls()).toBe("");
  });
});
