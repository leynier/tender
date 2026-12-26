import { createServer, type IncomingMessage, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Boat } from "../src/daemon/boat.ts";
import { BoatProvider } from "../src/daemon/boatprovider.ts";
import type { Config } from "../src/daemon/config.ts";
import { Machines } from "../src/daemon/machines.ts";
import { Monitor } from "../src/daemon/monitor.ts";
import type { Provider, ProviderName } from "../src/daemon/provider.ts";
import { Store } from "../src/daemon/store.ts";

describe("boat", () => {
  let dir: string;
  let store: Store;
  let server: Server;
  let url: string;
  let orgs: (string | string[] | undefined)[];
  let answer: (req: IncomingMessage) => [number, unknown];

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "tender-boat-"));
    store = new Store(join(dir, "tender.sqlite"));
    orgs = [];
    server = createServer((req, res) => {
      orgs.push(req.headers["x-boat-org"]);
      const [status, body] = answer(req);
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(() => {
    store.close();
    server.close();
    server.closeAllConnections();
    rmSync(dir, { recursive: true, force: true });
  });

  it("names its wallet on every call, so the account's active one never decides", async () => {
    answer = () => [200, { ok: true, sandboxes: [], groups: [], sandbox: { id: "bx_1" } }];
    const personal = new Boat("k", url);
    await personal.list();
    await personal.limits();
    await personal.create({ name: "a", size: "default", idempotencyKey: "i" });
    await personal.delete("bx_1");
    // create also reads the limits, for the trial.
    expect(orgs).toEqual(Array(5).fill("personal"));
    orgs = [];
    await new Boat("k", url, "team_x").usageByLabel("app", "tender");
    expect(orgs).toEqual(["team_x"]);
  });

  it("keeps deleting a sandbox the list leaves out until boat no longer knows it", async () => {
    let known = true;
    answer = (req) => {
      if (req.method === "GET" && req.url!.startsWith("/sandboxes?")) return [200, { ok: true, sandboxes: [] }];
      if (req.method === "GET") return known ? [200, { ok: true, sandbox: { id: "bx_1", state: "archived" } }] : [404, { ok: false, code: "not_found" }];
      return [200, { ok: true }];
    };
    const providers = new Map<ProviderName, Provider>([["boat", new BoatProvider(new Boat("k", url))]]);
    const config = { publicHost: "h", proxyPorts: { first: 47800, last: 47819 }, defaultSize: "default", machineConfigDir: "", secretsDir: dir } as Config;
    const machines = new Machines(config, store, providers, "boat", { provisionScript: "", watchdogBundle: "" });
    const monitor = new Monitor(machines) as unknown as { reap(): Promise<void> };
    const queued = () => store.db.prepare("SELECT sandbox_id FROM reaper").all().length;
    machines.queueReap("boat", "bx_1", "test");
    await monitor.reap();
    expect(queued()).toBe(1);
    known = false;
    await monitor.reap();
    expect(queued()).toBe(0);
  });
});
