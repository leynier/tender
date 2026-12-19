import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "bun:test";
import { Tombstones } from "../src/daemon/proxy/tombstones.ts";

const memory = () => {
  const values = new Map<string, string>();
  return { get: (k: string) => values.get(k), set: (k: string, v: string) => void values.set(k, v) };
};

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const port = (s.address() as AddressInfo).port;
      s.close(() => resolve(port));
    });
  });

const call = (port: number, path: string, headers: Record<string, string> = {}) =>
  new Promise<{ status: number; body: any }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, headers }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => resolve({ status: res.statusCode!, body: text ? JSON.parse(text) : null }));
    });
    req.on("error", reject);
    req.end();
  });

const descriptor = { environmentId: "env-1", label: "work-1", platform: { os: "linux", arch: "x64" }, serverVersion: "0.1.18", capabilities: {} };
let tombstones: Tombstones | undefined;
afterEach(() => tombstones?.stop());

async function deleted(name = "work-1") {
  const port = await freePort();
  tombstones = new Tombstones(memory());
  await tombstones.start("127.0.0.1", () => false);
  tombstones.add({ name, port, descriptor, deletedAt: Date.now() });
  await new Promise((r) => setTimeout(r, 20));
  return port;
}

describe("Tombstones", () => {
  it("serves the saved environment's descriptor, labelled deleted", async () => {
    const port = await deleted();
    const { status, body } = await call(port, "/.well-known/t3/environment");
    expect(status).toBe(200);
    expect(body).toMatchObject({ environmentId: "env-1", label: "work-1 (deleted)" });
  });

  it("answers everything else as T3 answers a revoked device", async () => {
    const port = await deleted();
    const { status, body } = await call(port, "/api/auth/websocket-ticket");
    expect(status).toBe(401);
    expect(body).toMatchObject({ _tag: "EnvironmentAuthInvalidError", code: "auth_invalid", reason: "invalid_credential", credentialFailureReason: "session_revoked" });
  });

  it("refuses WebSocket upgrades with 401", async () => {
    const port = await deleted();
    const { status } = await call(port, "/ws", { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" });
    expect(status).toBe(401);
  });

  it("answers for the name through the HTTPS front until a new machine takes the name", async () => {
    const port = await deleted();
    expect(tombstones!.serverFor("work-1")).toBeDefined();
    expect(tombstones!.serverFor("other")).toBeUndefined();
    tombstones!.forgetName("work-1");
    expect(tombstones!.serverFor("work-1")).toBeUndefined();
    await expect(call(port, "/.well-known/t3/environment")).rejects.toThrow();
  });

  it("gives the port back to a new machine but keeps answering on the name", async () => {
    const port = await deleted();
    await tombstones!.releasePort(port);
    await expect(call(port, "/")).rejects.toThrow();
    expect(tombstones!.serverFor("work-1")).toBeDefined();
  });

  it("keeps nothing without a descriptor, and forgets tombstones past their time", async () => {
    tombstones = new Tombstones(memory(), 0);
    tombstones.add({ name: "never-paired", port: await freePort(), descriptor: null, deletedAt: Date.now() });
    expect(tombstones.list()).toEqual([]);
    const expired = new Tombstones(memory(), 0);
    expired.add({ name: "old", port: await freePort(), descriptor, deletedAt: Date.now() - 1 });
    expect(expired.list()).toEqual([]);
    expired.stop();
  });
});
