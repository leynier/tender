import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { machineRevision, packMachineConfig } from "../src/daemon/machineconfig.ts";
import { provisionAssignments } from "../src/daemon/machines.ts";

describe("packMachineConfig", () => {
  it("skips a directory it cannot read instead of failing, as a replaced bind mount reads", () => {
    const locked = mkdtempSync(join(tmpdir(), "tender-locked-config-"));
    writeFileSync(join(locked, "AGENTS.md"), "x");
    chmodSync(locked, 0o000);
    try {
      expect(packMachineConfig(locked)).toBeNull();
    } finally {
      chmodSync(locked, 0o700);
    }
  });

  it("skips a missing, empty, or unset directory", () => {
    expect(packMachineConfig("")).toBeNull();
    expect(packMachineConfig(join(tmpdir(), "tender-missing-machine-config"))).toBeNull();
    const empty = mkdtempSync(join(tmpdir(), "tender-empty-config-"));
    expect(packMachineConfig(empty)).toBeNull();
    const placeholder = mkdtempSync(join(tmpdir(), "tender-gitkeep-config-"));
    writeFileSync(join(placeholder, ".gitkeep"), "");
    expect(packMachineConfig(placeholder)).toBeNull();
    const file = join(mkdtempSync(join(tmpdir(), "tender-file-config-")), "not-a-dir");
    writeFileSync(file, "x");
    expect(packMachineConfig(file)).toBeNull();
  });

  it("packs the same tree to the same hash and changes when a file changes", () => {
    const dir = mkdtempSync(join(tmpdir(), "tender-config-"));
    mkdirSync(join(dir, "skills"));
    writeFileSync(join(dir, "install.sh"), "#!/bin/sh\n");
    writeFileSync(join(dir, "skills", "note.txt"), "one\n");
    const first = packMachineConfig(dir);
    const again = packMachineConfig(dir);
    expect(first).not.toBeNull();
    expect(again?.hash).toBe(first?.hash);
    expect(Buffer.from(first!.b64, "base64").subarray(0, 2)).toEqual(Buffer.from([0x1f, 0x8b]));
    writeFileSync(join(dir, "skills", "note.txt"), "two\n");
    expect(packMachineConfig(dir)?.hash).not.toBe(first?.hash);
  });
});

describe("machineRevision", () => {
  it("changes when either the scripts or the packed config change", () => {
    const base = machineRevision("assets", "");
    expect(machineRevision("assets", "")).toBe(base);
    expect(machineRevision("assets2", "")).not.toBe(base);
    expect(machineRevision("assets", "cfg")).not.toBe(base);
  });
});

describe("provisionAssignments", () => {
  it("keeps a machine-config tar out of the environment so mkdir can still run", () => {
    const blob = "A".repeat(200_000);
    const dir = mkdtempSync(join(tmpdir(), "tender-arg-max-"));
    const script = `${provisionAssignments({ MACHINE_NAME: "testing", MACHINE_CONFIG_B64: blob })}
mkdir -p "$1/ok"
test "\${#MACHINE_CONFIG_B64}" -eq 200000
bash -c 'test -z "\${MACHINE_CONFIG_B64:-}"'
`;
    execFileSync("bash", ["-s", dir], { input: script, encoding: "utf8" });
    execFileSync("bash", ["-lc", 'test -d "$1/ok"', "check", dir]);
  });
});
