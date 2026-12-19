import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { ApiDeps } from "../src/daemon/api.ts";
import { EventFeed, MACHINE_STATE_CHANGED } from "../src/daemon/feed.ts";
import { registerMcp } from "../src/daemon/mcp.ts";
import { Router } from "../src/daemon/router.ts";

const MODERN = "2026-07-28";
const meta = (extensions: Record<string, object> = {}) => ({
  "io.modelcontextprotocol/protocolVersion": MODERN,
  "io.modelcontextprotocol/clientCapabilities": { extensions },
  "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
});
const TASKS = { "io.modelcontextprotocol/tasks": {} };

let release: (() => void) | undefined;
const feed = new EventFeed();
const machines = {
  // A creation that finishes only when the test says so.
  create: (name: string) => new Promise((resolve) => (release = () => resolve({ id: "m1", name, state: "running" }))),
  view: (row: unknown) => row,
  get: () => {
    throw new Error("no machine");
  },
};
const deps = { machines, pairing: () => ({ pairingUrl: "p" }), feed } as unknown as ApiDeps;

let server: Server;
let base: string;
beforeAll(async () => {
  const router = new Router();
  registerMcp(router, deps);
  server = createServer((req, res) => void router.handle(req, res, () => true));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
});
afterAll(() => server.close());

let nextId = 1;
async function rpc(method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  const res = await fetch(base, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
  });
  return { status: res.status, body: (await res.json()) as any };
}

describe("MCP, earlier revisions", () => {
  it("keeps the initialize handshake and lists wait_for_job", async () => {
    const init = await rpc("initialize", { protocolVersion: "2025-06-18" });
    expect(init.body.result.protocolVersion).toBe("2025-06-18");
    const list = await rpc("tools/list");
    expect(list.body.result.tools.map((t: { name: string }) => t.name)).toContain("wait_for_job");
  });
});

describe("MCP 2026-07-28", () => {
  it("advertises tasks and events in server/discover", async () => {
    const { body } = await rpc("server/discover", { _meta: meta() });
    expect(body.result.resultType).toBe("complete");
    expect(body.result.supportedVersions).toEqual([MODERN]);
    expect(Object.keys(body.result.capabilities.extensions)).toEqual(["io.modelcontextprotocol/tasks", "io.modelcontextprotocol/events"]);
  });

  it("answers a slow tool as a task, and tasks/get carries the result once it ends", async () => {
    const created = await rpc("tools/call", { name: "create_machine", arguments: { name: "w" }, _meta: meta(TASKS) });
    expect(created.body.result).toMatchObject({ resultType: "task", status: "working" });
    const taskId = created.body.result.taskId;
    const working = await rpc("tasks/get", { taskId, _meta: meta(TASKS) });
    expect(working.body.result).toMatchObject({ resultType: "complete", status: "working", ttlMs: null });
    release!();
    await new Promise((r) => setTimeout(r, 20));
    const done = await rpc("tasks/get", { taskId, _meta: meta(TASKS) });
    expect(done.body.result.status).toBe("completed");
    expect(JSON.parse(done.body.result.result.content[0].text).machine.name).toBe("w");
    expect((await rpc("tasks/get", { taskId: "nope", _meta: meta(TASKS) })).body.error.code).toBe(-32602);
  });

  it("answers with a job for wait_for_job when the client lacks the tasks extension", async () => {
    const created = await rpc("tools/call", { name: "create_machine", arguments: { name: "w2" }, _meta: meta() });
    const reply = JSON.parse(created.body.result.content[0].text);
    expect(reply).toMatchObject({ pending: true });
    release!();
    const collected = await rpc("tools/call", { name: "wait_for_job", arguments: { job: reply.job }, _meta: meta() });
    expect(JSON.parse(collected.body.result.content[0].text).machine.name).toBe("w2");
  });

  it("rejects other versions, mismatched headers and unknown methods with the HTTP status MCP requires", async () => {
    const old = await rpc("tools/list", { _meta: { ...meta(), "io.modelcontextprotocol/protocolVersion": "2099-01-01" } });
    expect(old.status).toBe(400);
    expect(old.body.error).toMatchObject({ code: -32022, data: { supported: [MODERN], requested: "2099-01-01" } });
    const mismatch = await rpc("tools/list", { _meta: meta() }, { "mcp-method": "tools/call" });
    expect(mismatch.status).toBe(400);
    expect(mismatch.body.error.code).toBe(-32020);
    const unknown = await rpc("prompts/list", { _meta: meta() });
    expect(unknown.status).toBe(404);
    expect(unknown.body.error.code).toBe(-32601);
  });

  it("polls machine events", async () => {
    const first = await rpc("events/poll", { name: MACHINE_STATE_CHANGED, cursor: null, _meta: meta() });
    feed.emit(MACHINE_STATE_CHANGED, { machine: "a", machineId: "m", state: "running", previousState: "creating", environmentId: "e" });
    const next = await rpc("events/poll", { name: MACHINE_STATE_CHANGED, cursor: first.body.result.cursor, _meta: meta() });
    expect(next.body.result.events.map((e: { data: { machine: string } }) => e.data.machine)).toEqual(["a"]);
  });

  it("pushes machine events on an events/stream until the client leaves", async () => {
    const frames: any[] = [];
    const received = new Promise<void>((done, fail) => {
      const req = request(base, { method: "POST", headers: { "content-type": "application/json", accept: "text/event-stream" } }, (res) => {
        expect(res.headers["content-type"]).toMatch(/text\/event-stream/);
        let buffer = "";
        res.on("data", (chunk: Buffer) => {
          buffer += chunk.toString();
          for (let i = buffer.indexOf("\n\n"); i >= 0; i = buffer.indexOf("\n\n")) {
            frames.push(JSON.parse(buffer.slice(0, i).replace(/^data: /, "")));
            buffer = buffer.slice(i + 2);
            if (frames.length === 1) feed.emit(MACHINE_STATE_CHANGED, { machine: "b", machineId: "m2", state: "sleeping", previousState: "running", environmentId: null });
            if (frames.length === 2) {
              req.destroy();
              done();
            }
          }
        });
      });
      req.on("error", (e) => (frames.length >= 2 ? undefined : fail(e)));
      req.end(JSON.stringify({ jsonrpc: "2.0", id: "sub-1", method: "events/stream", params: { name: MACHINE_STATE_CHANGED, arguments: { states: ["sleeping"] }, cursor: null, _meta: meta() } }));
    });
    await received;
    expect(frames[0]).toMatchObject({ method: "notifications/events/active", params: { truncated: false, _meta: { "io.modelcontextprotocol/subscriptionId": "sub-1" } } });
    expect(frames[1]).toMatchObject({ method: "notifications/events/event", params: { name: MACHINE_STATE_CHANGED, data: { machine: "b", state: "sleeping" } } });
  });
});
