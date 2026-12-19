import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { registerApi, type ApiDeps } from "../src/daemon/api.ts";
import { Router } from "../src/daemon/router.ts";

describe("internal watchdog sleep route", () => {
  let server: Server | undefined;
  afterEach(() => {
    server?.close();
    server = undefined;
  });

  async function listen(stop: (id: string) => Promise<unknown>) {
    const calls: string[] = [];
    const row = { id: "m1", name: "dev", watchdogSecret: "watch-secret" };
    const machines = {
      get: () => row,
      watchdogStop: async (id: string) => {
        calls.push(id);
        return stop(id);
      },
    };
    const router = new Router();
    registerApi(router, { machines } as unknown as ApiDeps);
    const s = createServer((req, res) => void router.handle(req, res, () => false));
    server = s;
    await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(s.address() as AddressInfo).port}/internal/machines/m1/sleep`;
    return { url, calls };
  }

  it("only lets a machine's watchdog secret sleep it", async () => {
    const { url, calls } = await listen(async () => ({ ok: true, state: "sleeping" }));
    expect((await fetch(url, { method: "POST", body: "{}" })).status).toBe(401);
    expect((await fetch(url, { method: "POST", headers: { authorization: "Bearer wrong" }, body: "{}" })).status).toBe(401);
    expect(calls).toEqual([]);
    const ok = await fetch(url, { method: "POST", headers: { authorization: "Bearer watch-secret" }, body: "{}" });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ ok: true, state: "sleeping" });
    expect(calls).toEqual(["m1"]);
  });
});
