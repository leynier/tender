import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { createServer } from "node:http";
import WebSocket, { WebSocketServer } from "ws";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Cache, type Capture } from "../src/daemon/proxy/cache.ts";
import { Session } from "../src/daemon/proxy/session.ts";
import type { MachineRuntime, Power } from "../src/daemon/proxy/runtime.ts";

type Json = any;

/** A T3 server stand-in: answers every request, streams a config snapshot. */
function fakeUpstream() {
  const seen: Json[] = [];
  const server = createServer();
  const wss = new WebSocketServer({ server });
  wss.on("connection", (ws) => {
    ws.on("message", (data) => {
      const msg = JSON.parse(data.toString());
      seen.push(msg);
      if (msg._tag !== "Request") return;
      if (msg.tag === "subscribeServerConfig") {
        ws.send(JSON.stringify({ _tag: "Chunk", requestId: msg.id, values: [{ version: 1, type: "snapshot", config: { directEndpoints: ["http://lan"], serverTime: "old", providers: [] } }] }));
      } else {
        ws.send(JSON.stringify({ _tag: "Exit", requestId: msg.id, exit: { _tag: "Success", value: { echo: msg.tag } } }));
      }
    });
  });
  return new Promise<{ url: string; seen: Json[]; close: () => void }>((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({ url: `http://127.0.0.1:${port}`, seen, close: () => (wss.close(), server.close()) });
    }),
  );
}

/** A machine runtime whose power the test controls. */
class FakeMachine extends EventEmitter {
  id = "m1";
  cache: Cache;
  powerNow: Power = "running";
  wakes: string[] = [];
  capture: Capture | null = null;
  url: string;
  constructor(dir: string, url: string) {
    super();
    this.cache = new Cache(dir);
    this.url = url;
  }
  power() {
    return this.powerNow;
  }
  setPower(p: Power) {
    this.powerNow = p;
    this.emit("power", p);
  }
  async settledPower() {
    return this.powerNow;
  }
  async flushDeferredCommands() {
    return true;
  }
  upstream() {
    return { url: this.url, token: "t" };
  }
  async wakeForRequest(why: string) {
    this.wakes.push(why);
    this.setPower("running");
  }
  /** What the provider says when asked about a machine that does not answer. */
  confirmed: Power = "running";
  confirms = 0;
  refusal: string | null = null;
  async confirmPower() {
    this.confirms++;
    if (this.confirmed !== this.powerNow) this.setPower(this.confirmed);
    return this.powerNow;
  }
  wakeRefusal() {
    return this.refusal;
  }
  userAction() {}
  freshCapture() {
    return this.powerNow === "stopped" ? this.capture : null;
  }
  storedThread() {
    return null;
  }
}

/** A client socket pair: the session gets the server side. */
async function clientPair() {
  const server = createServer();
  const wss = new WebSocketServer({ server });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  const accepted = new Promise<WebSocket>((r) => wss.once("connection", r));
  const client = new WebSocket(`ws://127.0.0.1:${port}`);
  const inbox: Json[] = [];
  const waiters: (() => void)[] = [];
  client.on("message", (d) => {
    inbox.push(JSON.parse(d.toString()));
    waiters.splice(0).forEach((w) => w());
  });
  await new Promise((r) => client.once("open", r));
  const next = async (pred: (m: Json) => boolean, ms = 3000): Promise<Json> => {
    const deadline = Date.now() + ms;
    for (;;) {
      const i = inbox.findIndex(pred);
      if (i >= 0) return inbox.splice(i, 1)[0];
      if (Date.now() > deadline) throw new Error(`no matching message; got ${JSON.stringify(inbox)}`);
      await new Promise<void>((r) => {
        waiters.push(r);
        setTimeout(r, 50);
      });
    }
  };
  return { client, server: await accepted, next, close: () => (client.close(), wss.close(), server.close()) };
}

const request = (id: string, tag: string, payload: Json = {}) => JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] });

describe("proxy session", () => {
  let dir: string;
  let upstream: Awaited<ReturnType<typeof fakeUpstream>>;
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "tender-session-"));
    upstream = await fakeUpstream();
  });
  afterEach(() => {
    upstream.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("relays while awake, strips directEndpoints and records the config", async () => {
    const m = new FakeMachine(dir, upstream.url);
    const c = await clientPair();
    new Session(m as unknown as MachineRuntime, c.server, new URLSearchParams(), () => {});
    c.client.send(request("1", "subscribeServerConfig"));
    const chunk = await c.next((x) => x._tag === "Chunk");
    expect(chunk.values[0].config.directEndpoints).toBeUndefined();
    c.client.send(JSON.stringify({ _tag: "Ping" }));
    await c.next((x) => x._tag === "Pong");
    expect(upstream.seen.some((x) => x._tag === "Ping")).toBe(false);
    expect(m.cache.stream('subscribeServerConfig {}')).not.toBeNull();
    c.close();
  });

  it("never wakes a machine that stops answering on its way to sleep", async () => {
    // Its address refuses connections while tender still has it as running.
    const m = new FakeMachine(dir, "http://127.0.0.1:1");
    m.cache.recordStreamItems("subscribeServerConfig", "subscribeServerConfig {}", [{ type: "snapshot", config: {} }], true);
    m.confirmed = "stopped";
    const c = await clientPair();
    new Session(m as unknown as MachineRuntime, c.server, new URLSearchParams(), () => {});
    c.client.send(request("1", "subscribeServerConfig"));
    expect((await c.next((x) => x._tag === "Chunk")).values[0].type).toBe("snapshot");
    expect(m.confirms).toBe(1);
    expect(m.wakes).toEqual([]);
    c.close();
  });

  it("lets the app reconnect, without a wake, when a running machine stays unreachable", async () => {
    const m = new FakeMachine(dir, "http://127.0.0.1:1");
    const c = await clientPair();
    const closed = new Promise<number>((r) => c.client.once("close", r));
    new Session(m as unknown as MachineRuntime, c.server, new URLSearchParams(), () => {});
    expect(await closed).toBe(1012);
    expect(m.wakes).toEqual([]);
    c.close();
  });

  it("connects an updated app, and answers fleet-wide reads, without waking the machine", async () => {
    const m = new FakeMachine(dir, upstream.url);
    m.cache.recordStreamItems("subscribeServerConfig", "subscribeServerConfig {}", [{ type: "snapshot", config: { settings: { a: 1 } } }], true);
    m.powerNow = "stopped";
    const c = await clientPair();
    new Session(m as unknown as MachineRuntime, c.server, new URLSearchParams(), () => {});
    c.client.send(request("1", "subscribeServerConfig", { sparseSettings: true, settingsDefaultsDigest: "a build nobody recorded" }));
    expect((await c.next((x) => x._tag === "Chunk")).values[0].config.settings).toEqual({ a: 1 });
    c.client.send(request("2", "server.getUsageSummary", { sinceDay: "2026-12-01" }));
    expect((await c.next((x) => x.requestId === "2")).exit._tag).toBe("Failure");
    c.client.send(request("3", "orchestration.searchThreads", { query: "x" }));
    expect((await c.next((x) => x.requestId === "3")).exit._tag).toBe("Failure");
    // Held for the next wake.
    c.client.send(request("4", "server.setTelemetryTier", { tier: "off" }));
    c.client.send(request("5", "server.probe"));
    await c.next((x) => x.requestId === "5");
    expect(m.wakes).toEqual([]);
    m.setPower("running");
    c.close();
  });

  it("refuses a message to a machine whose provider is turned off instead of taking it", async () => {
    const m = new FakeMachine(dir, upstream.url);
    m.powerNow = "stopped";
    m.refusal = "instabox is turned off in tender";
    m.capture = { at: 0, sequence: 5, threads: {}, shell: {}, flags: null };
    const c = await clientPair();
    new Session(m as unknown as MachineRuntime, c.server, new URLSearchParams(), () => {});
    c.client.send(request("1", "orchestration.dispatchCommand", { type: "message.dispatch", commandId: "c1" }));
    const answer = await c.next((x) => x.requestId === "1");
    expect(JSON.stringify(answer.exit)).toContain("turned off");
    expect(m.cache.data.deferredCommands).toEqual([]);
    expect(m.wakes).toEqual([]);
    c.close();
  });

  it("answers a sleeping machine's connection without waking it, and wakes for an action", async () => {
    const m = new FakeMachine(dir, upstream.url);
    m.cache.recordStreamItems("subscribeServerConfig", "subscribeServerConfig {}", [{ type: "snapshot", config: { serverTime: "old" } }], true);
    m.powerNow = "stopped";
    const c = await clientPair();
    new Session(m as unknown as MachineRuntime, c.server, new URLSearchParams(), () => {});
    c.client.send(request("1", "subscribeServerConfig"));
    const config = await c.next((x) => x._tag === "Chunk" && x.requestId === "1");
    expect(config.values[0].config.serverTime).not.toBe("old");
    c.client.send(request("2", "server.probe"));
    expect((await c.next((x) => x.requestId === "2")).exit._tag).toBe("Success");
    c.client.send(request("3", "server.reportClientActivity", { visible: true }));
    expect((await c.next((x) => x.requestId === "3")).exit.value).toBeNull();
    expect(m.wakes).toEqual([]);
    // An action wakes the machine; once it runs, the held request goes upstream.
    c.client.send(request("4", "terminal.open", { threadId: "t" }));
    const answered = await c.next((x) => x.requestId === "4");
    expect(answered.exit.value).toEqual({ echo: "terminal.open" });
    expect(m.wakes).toEqual(["terminal.open"]);
    c.close();
  });

  it("accepts a message for a sleeping machine at once and wakes it", async () => {
    const m = new FakeMachine(dir, upstream.url);
    m.capture = { at: Date.now(), sequence: 42, threads: {}, shell: { threads: [] }, flags: null };
    m.powerNow = "stopped";
    m.wakeForRequest = async (why: string) => {
      m.wakes.push(why); // Stays asleep: the test only checks acceptance.
    };
    const c = await clientPair();
    new Session(m as unknown as MachineRuntime, c.server, new URLSearchParams(), () => {});
    c.client.send(request("1", "orchestration.dispatchCommand", { type: "message.dispatch", commandId: "c1" }));
    const exit = await c.next((x) => x.requestId === "1");
    expect(exit.exit.value).toEqual({ sequence: 42 });
    expect(m.cache.data.deferredCommands).toHaveLength(1);
    expect(m.wakes).toEqual(["message.dispatch"]);
    c.client.send(request("2", "orchestration.subscribeShell", {}));
    const shell = await c.next((x) => x.requestId === "2");
    expect(shell.values.map((v: Json) => v.kind)).toEqual(["snapshot", "synchronized"]);
    c.close();
  });

  it("an unknown method needs the machine", async () => {
    const m = new FakeMachine(dir, upstream.url);
    m.capture = { at: Date.now(), sequence: 1, threads: {}, shell: {}, flags: null };
    m.powerNow = "stopped";
    const c = await clientPair();
    new Session(m as unknown as MachineRuntime, c.server, new URLSearchParams(), () => {});
    c.client.send(request("1", "someFuture.method"));
    expect((await c.next((x) => x.requestId === "1")).exit.value).toEqual({ echo: "someFuture.method" });
    expect(m.wakes).toEqual(["someFuture.method"]);
    c.close();
  });
});
