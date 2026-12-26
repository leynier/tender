import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Config } from "../src/daemon/config.ts";
import { failureText, Machines } from "../src/daemon/machines.ts";
import type { Provider, ProviderName, SandboxState } from "../src/daemon/provider.ts";
import { Store, type MachineRow } from "../src/daemon/store.ts";
import { needsT3 } from "../src/shared/version.ts";
import { T3_VERSION } from "../src/policies/generated/rpc.ts";

/** A cloud whose sandboxes the test moves between states. */
class FakeCloud {
  readonly states = new Map<string, SandboxState>();
  readonly calls: string[] = [];
  readonly name: ProviderName;
  constructor(name: ProviderName) {
    this.name = name;
  }
  async get(id: string) {
    return { id, name: id, state: this.states.get(id) ?? "stopped", rawState: "", stoppedAt: null };
  }
  async sleep(id: string) {
    this.calls.push(`sleep ${id}`);
    this.states.set(id, "stopped");
  }
  async resume(id: string) {
    this.calls.push(`resume ${id}`);
    this.states.set(id, "running");
  }
}

describe("providers", () => {
  let dir: string;
  let store: Store;
  let server: Server;
  let url: string;
  let boat: FakeCloud;
  let instabox: FakeCloud;
  let machines: Machines;
  /** Machines whose watchdog refuses to drain: an agent is working. */
  let busy: Set<string>;
  let watchdogCalls: string[];
  let liveT3: string;

  const add = (name: string, provider: ProviderName, state: MachineRow["state"]) => {
    store.insertMachine({
      id: `m-${name}`, name, provider, sandboxId: `sb-${name}`, size: "default", state, port: 47800 + store.machines().length,
      upstreamUrl: url, upstreamToken: "t", watchdogUrl: `${url}/${name}`, watchdogSecret: "s", environmentId: null, t3Version: T3_VERSION,
      provisionRevision: null, createdAt: 1, lastWakeAt: null, lastSleepAt: null, nextDueAt: null, lastError: null, dailyBudget: null,
      captureSequence: null, captureConfirmed: 0,
    });
    (provider === "boat" ? boat : instabox).states.set(`sb-${name}`, state === "sleeping" ? "stopped" : "running");
  };

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "tender-providers-"));
    store = new Store(join(dir, "tender.sqlite"));
    busy = new Set();
    watchdogCalls = [];
    liveT3 = T3_VERSION;
    // Every machine's T3 and watchdog.
    server = createServer((req, res) => {
      const [, name, action] = req.url!.split("/");
      if (action) watchdogCalls.push(`${name} ${action}`);
      const refused = action === "drain" && busy.has(name!);
      res.writeHead(refused ? 409 : 200, { "content-type": "application/json" });
      res.end(JSON.stringify(refused ? { error: "busy", message: "an agent is working" } : { phase: "active", serverVersion: liveT3 }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    boat = new FakeCloud("boat");
    instabox = new FakeCloud("instabox");
    const providers = new Map<ProviderName, Provider>([
      ["boat", boat as unknown as Provider],
      ["instabox", instabox as unknown as Provider],
    ]);
    const config = { publicHost: "h", proxyPorts: { first: 47800, last: 47819 }, defaultSize: "default", machineConfigDir: "", secretsDir: dir, gitName: "", gitEmail: "" } as Config;
    machines = new Machines(config, store, providers, "boat", { provisionScript: "", watchdogBundle: "" });
  });
  afterEach(() => {
    store.close();
    server.close();
    server.closeAllConnections();
    rmSync(dir, { recursive: true, force: true });
  });

  it("off: idle machines go to sleep, a working one is left to finish, others are untouched", async () => {
    add("idle", "instabox", "running");
    add("work", "instabox", "running");
    add("asleep", "instabox", "sleeping");
    add("other", "boat", "running");
    busy.add("work");
    const out = await machines.setProviderEnabled("instabox", false);
    expect(out).toMatchObject({ enabled: false, sleeping: ["idle"], working: ["work"], failed: [] });
    expect(watchdogCalls.filter((c) => c.endsWith("drain")).sort()).toEqual(["idle drain", "work drain"]);
    expect(machines.get("other").state).toBe("running");
    expect(machines.view(machines.get("idle")).providerEnabled).toBe(false);
    expect(machines.providerViews()).toEqual([
      { name: "boat", enabled: true, planRefusal: null, overage: false, machines: 1, awake: 1 },
      { name: "instabox", enabled: false, planRefusal: null, overage: false, machines: 3, awake: 2 },
    ]);
  });

  it("off with force stops working machines at once", async () => {
    add("work", "instabox", "running");
    busy.add("work");
    expect((await machines.setProviderEnabled("instabox", false, { force: true })).sleeping).toEqual(["work"]);
    expect(instabox.calls).toEqual(["sleep sb-work"]);
    expect(machines.get("work").state).toBe("sleeping");
  });

  it("off: nothing wakes, resizes, keeps awake or creates its machines, and no failed wake is logged", async () => {
    add("a", "instabox", "sleeping");
    await machines.setProviderEnabled("instabox", false);
    await expect(machines.wake("a", "test")).rejects.toThrow("turned off");
    await expect(machines.resize("a", "large")).rejects.toThrow("turned off");
    await expect(machines.keepAwake("a", 30)).rejects.toThrow("turned off");
    await expect(machines.create("new", "default", "instabox")).rejects.toThrow("turned off");
    expect(instabox.calls).toEqual([]);
    expect(machines.wakes("a")).toEqual([]);
  });

  it("on again, a wake resumes the machine; the switch survives a restart", async () => {
    add("a", "instabox", "sleeping");
    await machines.setProviderEnabled("instabox", false);
    const again = new Machines(machines.config, store, machines.providers, "boat", { provisionScript: "", watchdogBundle: "" });
    expect(again.providerEnabled("instabox")).toBe(false);
    await again.setProviderEnabled("instabox", true);
    store.updateMachine("m-a", { provisionRevision: (again as unknown as { revision: string }).revision });
    expect((await again.wake("a", "test")).state).toBe("running");
    expect(instabox.calls).toEqual(["resume sb-a"]);
  });

  it("takes the other provider for new machines while the default one is off", async () => {
    await machines.setProviderEnabled("boat", false);
    expect(machines.enabledDefaultProvider()).toBe("instabox");
    await machines.setProviderEnabled("instabox", false);
    expect(() => machines.enabledDefaultProvider()).toThrow("every provider is turned off");
  });

  it("a used-up plan starts nothing but a short essential wake, and turning the provider on needs overage", async () => {
    add("a", "boat", "sleeping");
    add("up", "boat", "running");
    store.updateMachine("m-a", { provisionRevision: (machines as unknown as { revision: string }).revision });
    let accepted = false;
    machines.planGuard = { refusal: (n) => (n === "boat" && !accepted ? "boat's plan is used up" : null), overage: () => accepted, setOverage: (_n, on) => void (accepted = on) };
    await expect(machines.wake("a", "test")).rejects.toMatchObject({ code: "plan_used" });
    await expect(machines.create("new", "default", "boat")).rejects.toThrow("used up");
    expect((await machines.wake("up", "test")).state).toBe("running");
    expect(machines.enabledDefaultProvider()).toBe("instabox");
    expect(machines.view(machines.get("a")).blocked).toContain("used up");
    expect(boat.calls).toEqual([]);
    expect((await machines.wake("a", "disk", { essential: true })).state).toBe("running");
    expect((await machines.setProviderEnabled("boat", true)).planRefusal).toContain("used up");
    expect((await machines.setProviderEnabled("boat", true, { overage: true })).planRefusal).toBeNull();
    await machines.setProviderEnabled("boat", false);
    expect(accepted).toBe(false);
    expect(machines.wakeRefusal(machines.get("a"), { essential: true })).toContain("turned off");
  });

  it("a wake records the T3 the machine really runs, and moves it back to a nightly", async () => {
    add("a", "instabox", "sleeping");
    store.updateMachine("m-a", { provisionRevision: (machines as unknown as { revision: string }).revision });
    const provisioned: string[] = [];
    (instabox as unknown as { exec: Provider["exec"] }).exec = async (_id, script) => {
      provisioned.push(script.match(/export T3_VERSION='([^']*)'/)![1]!);
      return { success: true, exitCode: 0, stdout: JSON.stringify({ environmentId: "e", t3Version: T3_VERSION }), stderr: "", timedOut: false };
    };
    liveT3 = "0.2.0"; // Updated from an app on the stable channel.
    expect((await machines.wake("a", "test")).t3Version).toBe(T3_VERSION);
    expect(provisioned).toEqual([T3_VERSION]);
  });

  it("confirmPower records a machine that stopped as asleep, and starts nothing", async () => {
    add("a", "instabox", "running");
    await machines.confirmPower("m-a");
    expect(machines.get("a").state).toBe("running");
    instabox.states.set("sb-a", "stopped");
    await machines.confirmPower("m-a");
    expect(machines.get("a").state).toBe("sleeping");
    expect(instabox.calls).toEqual([]);
    expect(machines.wakes("a")).toEqual([]);
  });
});

describe("needsT3", () => {
  it("orders nightlies by build and versions by number", () => {
    expect(needsT3("0.1.17-nightly.20261219.6451", "0.1.18-nightly.20261224.6720")).toBe(true);
    expect(needsT3("0.1.18-nightly.20261224.6720", "0.1.18-nightly.20261224.6720")).toBe(false);
    // Updated from the app past the pin: left as it is.
    expect(needsT3("0.1.18-nightly.20261225.6800", "0.1.18-nightly.20261224.6720")).toBe(false);
    expect(needsT3(null, "0.1.18-nightly.20261224.6720")).toBe(true);
  });

  it("moves a machine off a stable release, whatever its number", () => {
    for (const stable of ["0.1.17", "0.1.18", "0.2.0"]) expect(needsT3(stable, "0.1.18-nightly.20261224.6720")).toBe(true);
  });
});

describe("failureText", () => {
  it("keeps the line that names the error above a long stack trace", () => {
    const text = ["Using the release", "ERROR: this build does not support the database", ...Array.from({ length: 12 }, (_, i) => `    at frame ${i}`)].join("\n");
    expect(failureText(text)).toStartWith("ERROR: this build does not support the database\n    at frame 4");
  });
});
