import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { ProxyAuth } from "../src/daemon/proxy/auth.ts";
import { Cache } from "../src/daemon/proxy/cache.ts";
import type { MachineRuntime, Power } from "../src/daemon/proxy/runtime.ts";
import { MachineProxy } from "../src/daemon/proxy/server.ts";
import { Store, type MachineRow } from "../src/daemon/store.ts";

type Json = any;

const listen = (server: Server) =>
  new Promise<string>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)),
  );

/** The machine's T3: issues a link token at the MCP token step, and records what reached it. */
function fakeMachineT3(resource = "https://127.0.0.1:3773/mcp") {
  const seen: string[] = [];
  const bodies: any[] = [];
  const server = createServer((req, res) => {
    seen.push(req.url ?? "");
    let raw = "";
    req.on("data", (chunk: Buffer) => (raw += chunk.toString()));
    req.on("end", () => {
      let body: any = raw;
      try {
        body = raw ? (req.headers["content-type"]?.includes("json") ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw))) : {};
      } catch {}
      bodies.push({ path: req.url, body, authorization: req.headers.authorization });
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url === "/.well-known/oauth-protected-resource") return res.end(JSON.stringify({ resource }));
      res.end(JSON.stringify(req.url === "/oauth/mcp/token" ? { access_token: "link-token", token_type: "Bearer" } : { credential: "machine-code", expiresAt: new Date().toISOString() }));
    });
  });
  return { server, seen, bodies };
}

class FakeMachine extends EventEmitter {
  id = "m1";
  cache: Cache;
  powerNow: Power = "running";
  wakes: string[] = [];
  url: string;
  constructor(dir: string, url: string) {
    super();
    this.cache = new Cache(dir);
    this.url = url;
  }
  power() {
    return this.powerNow;
  }
  async settledPower() {
    return this.powerNow;
  }
  upstream() {
    return { url: this.url, token: "machine-token" };
  }
  async wakeForRequest(why: string) {
    this.wakes.push(why);
    this.powerNow = "running";
  }
}

const machineRow = (): MachineRow => ({
  id: "m1",
  name: "dev",
  provider: "boat",
  sandboxId: null,
  size: "default",
  state: "running",
  port: 1,
  upstreamUrl: null,
  upstreamToken: null,
  watchdogUrl: null,
  watchdogSecret: null,
  environmentId: null,
  t3Version: null,
  provisionRevision: null,
  createdAt: Date.now(),
  lastWakeAt: null,
  lastSleepAt: null,
  nextDueAt: null,
  lastError: null,
  dailyBudget: null,
  captureSequence: null,
  captureConfirmed: 0,
});

describe("connect from a linked T3 server", () => {
  let dir: string;
  let store: Store;
  let upstream: ReturnType<typeof fakeMachineT3>;
  let machine: FakeMachine;
  let proxy: MachineProxy;
  let proxyUrl: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "tender-link-"));
    store = new Store(":memory:");
    store.insertMachine(machineRow());
    upstream = fakeMachineT3();
    machine = new FakeMachine(dir, await listen(upstream.server));
    proxy = new MachineProxy(machine as unknown as MachineRuntime, new ProxyAuth(store), 0);
    proxyUrl = await listen(proxy.server);
  });
  afterEach(() => {
    proxy.close();
    upstream.server.close();
    machine.cache.dispose();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const askPairing = (token: string, body: Json, headers: Record<string, string> = {}) =>
    fetch(`${proxyUrl}/api/peer-link/client-pairing`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });

  it("pairs the linker's client at the proxy while the machine sleeps", async () => {
    // The link handshake's token step passes through while the machine is awake.
    const linked = await fetch(`${proxyUrl}/oauth/mcp/token`, { method: "POST", body: "grant_type=authorization_code&resource=x" });
    expect((await linked.json()).access_token).toBe("link-token");

    machine.powerNow = "stopped";
    const pairing = await askPairing("link-token", { scopes: ["orchestration:read"], clientLabel: "Windows app" });
    expect(pairing.status).toBe(200);
    const { credential, expiresAt } = await pairing.json();
    expect(Date.parse(expiresAt)).toBeGreaterThan(Date.now());
    expect(machine.wakes).toEqual([]);

    const redeemed = await fetch(`${proxyUrl}/oauth/token`, { method: "POST", body: new URLSearchParams({ subject_token: credential, client_label: "Windows app" }) });
    expect(redeemed.status).toBe(200);
    expect(typeof (await redeemed.json()).access_token).toBe("string");
    expect(upstream.seen).toEqual(["/.well-known/oauth-protected-resource", "/oauth/mcp/token"]);
  });

  it("refuses tokens it did not see issued, and browsers", async () => {
    expect((await askPairing("someone-else", { scopes: [], clientLabel: "x" })).status).toBe(401);
    await fetch(`${proxyUrl}/oauth/mcp/token`, { method: "POST", body: "grant_type=authorization_code" });
    expect((await askPairing("link-token", { scopes: [], clientLabel: "x" }, { origin: "https://app.t3.codes" })).status).toBe(403);
  });

  it("sends a pairing for another link to the machine", async () => {
    await fetch(`${proxyUrl}/oauth/mcp/token`, { method: "POST", body: "grant_type=authorization_code" });
    machine.powerNow = "stopped";
    const pairing = await askPairing("link-token", { scopes: [], clientLabel: "x", link: { access: "full-access" } });
    expect((await pairing.json()).credential).toBe("machine-code");
    expect(machine.wakes).toEqual(["a link pairing"]);
  });

  it("passes a linked thread read to the machine with the link's own token", async () => {
    const read = await fetch(`${proxyUrl}/api/links/thread/history?thread=t1`, { headers: { authorization: "Bearer link-token" } });
    expect(read.status).toBe(200);
    const sent = upstream.bodies.find((r) => r.path.startsWith("/api/links/thread/history"));
    expect(sent?.path).toBe("/api/links/thread/history?thread=t1");
    expect(sent?.authorization).toBe("Bearer link-token");
  });

  it("wakes a sleeping machine for a linked thread read only with a link token it saw issued", async () => {
    machine.powerNow = "stopped";
    const stranger = await fetch(`${proxyUrl}/api/links/thread/history?thread=t1`, { headers: { authorization: "Bearer someone-else" } });
    expect(stranger.status).toBe(401);
    expect(machine.wakes).toEqual([]);

    machine.powerNow = "running";
    await fetch(`${proxyUrl}/oauth/mcp/token`, { method: "POST", body: "grant_type=authorization_code" });
    machine.powerNow = "stopped";
    const read = await fetch(`${proxyUrl}/api/links/thread/item?thread=t1&item=i1`, { headers: { authorization: "Bearer link-token" } });
    expect(read.status).toBe(200);
    expect(machine.wakes).toEqual(["a linked thread read"]);
  });

  it("rewrites the link resource to the one the machine advertises behind its edge", async () => {
    const decision = await fetch(`${proxyUrl}/oauth/mcp/decision`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ authorization: { resource: "http://127.0.0.1:47800/mcp" } }),
    });
    expect(decision.status).toBe(200);
    const sent = upstream.bodies.find((r) => r.path === "/oauth/mcp/decision");
    expect(sent?.body.authorization.resource).toBe("https://127.0.0.1:3773/mcp");
  });
});
