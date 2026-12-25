// Machines already running get thread groups through T3's own settings call: no restart, no file edit.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "bun:test";
import { WebSocketServer } from "ws";
import type { Config } from "../src/daemon/config.ts";
import { Hub } from "../src/daemon/hub.ts";
import type { Machines } from "../src/daemon/machines.ts";
import type { MachineRow } from "../src/daemon/store.ts";

const closers: (() => void)[] = [];
afterEach(() => closers.splice(0).forEach((close) => close()));

/** A T3 server that answers settings and config, and records what is written. */
async function fakeT3(settings: Record<string, unknown>) {
  const patches: unknown[] = [];
  const server = createServer();
  const wss = new WebSocketServer({ server });
  wss.on("connection", (ws) =>
    ws.on("message", (data) => {
      const msg = JSON.parse(data.toString());
      if (msg.tag === "server.updateSettings") patches.push(msg.payload.patch);
      const value = msg.tag === "server.getSettings" ? settings : {};
      ws.send(JSON.stringify({ _tag: "Exit", requestId: msg.id, exit: { _tag: "Success", value } }));
    }),
  );
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(() => (wss.close(), server.close()));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, patches };
}

async function sync(machineSettings: Record<string, unknown>) {
  const hubT3 = await fakeT3({ threadGroupsEnabled: false });
  const machine = await fakeT3(machineSettings);
  const hub = new Hub({ hubT3Url: hubT3.url, linkPeers: [] } as unknown as Config, {} as Machines, "t", {});
  await hub.syncModelPrefs({ id: "m1", name: "a", state: "running", upstreamUrl: machine.url, upstreamToken: "t" } as MachineRow);
  expect(hubT3.patches).toEqual([]);
  return machine.patches;
}

describe("thread groups on running machines", () => {
  it("turns them on when they are off, even before the provider catalogs are ready", async () => {
    expect(await sync({ threadGroupsEnabled: false })).toContainEqual({ threadGroupsEnabled: true });
  });

  it("writes nothing when they are on, or when T3 does not know the setting", async () => {
    for (const settings of [{ threadGroupsEnabled: true }, {}]) {
      expect(await sync(settings)).not.toContainEqual({ threadGroupsEnabled: true });
    }
  });
});
