import { EventEmitter } from "node:events";
import { describe, expect, it } from "bun:test";
import { EventFeed, MACHINE_STATE_CHANGED, RpcError, watchMachines } from "../src/daemon/feed.ts";
import type { MachineRow } from "../src/daemon/store.ts";

const data = (machine: string, state: string) => ({ machine, machineId: `id-${machine}`, state, previousState: null, environmentId: null });

describe("EventFeed", () => {
  it("polls from now, then returns only later events that match the filter", () => {
    const feed = new EventFeed();
    feed.emit(MACHINE_STATE_CHANGED, data("old", "running"));
    const first = feed.poll({ name: MACHINE_STATE_CHANGED, cursor: null, arguments: { states: ["running"] } });
    expect(first.events).toEqual([]);
    feed.emit(MACHINE_STATE_CHANGED, data("a", "sleeping"));
    feed.emit(MACHINE_STATE_CHANGED, data("b", "running"));
    const next = feed.poll({ name: MACHINE_STATE_CHANGED, cursor: first.cursor, arguments: { states: ["running"] } });
    expect(next.events.map((e) => e.data.machine)).toEqual(["b"]);
    expect(next.truncated).toBe(false);
    expect(feed.poll({ name: MACHINE_STATE_CHANGED, cursor: next.cursor }).events).toEqual([]);
  });

  it("filters by machine name or id", () => {
    const feed = new EventFeed();
    const start = feed.cursor();
    feed.emit(MACHINE_STATE_CHANGED, data("a", "running"));
    feed.emit(MACHINE_STATE_CHANGED, data("b", "running"));
    expect(feed.poll({ name: MACHINE_STATE_CHANGED, cursor: start, arguments: { machine: "b" } }).events).toHaveLength(1);
    expect(feed.poll({ name: MACHINE_STATE_CHANGED, cursor: start, arguments: { machine: "id-a" } }).events).toHaveLength(1);
  });

  it("pages with hasMore and a cursor after the last event returned", () => {
    const feed = new EventFeed();
    const start = feed.cursor();
    for (const m of ["a", "b", "c"]) feed.emit(MACHINE_STATE_CHANGED, data(m, "running"));
    const page = feed.poll({ name: MACHINE_STATE_CHANGED, cursor: start, maxEvents: 2 });
    expect(page.events.map((e) => e.data.machine)).toEqual(["a", "b"]);
    expect(page.hasMore).toBe(true);
    const rest = feed.poll({ name: MACHINE_STATE_CHANGED, cursor: page.cursor, maxEvents: 2 });
    expect(rest.events.map((e) => e.data.machine)).toEqual(["c"]);
    expect(rest.hasMore).toBe(false);
  });

  it("reports a gap for a cursor from another run or one that fell out of the buffer", () => {
    const feed = new EventFeed(2);
    expect(feed.poll({ name: MACHINE_STATE_CHANGED, cursor: "zzz.1" }).truncated).toBe(true);
    const start = feed.cursor();
    for (const m of ["a", "b", "c"]) feed.emit(MACHINE_STATE_CHANGED, data(m, "running"));
    const read = feed.poll({ name: MACHINE_STATE_CHANGED, cursor: start });
    expect(read.truncated).toBe(true);
    expect(read.events.map((e) => e.data.machine)).toEqual(["b", "c"]);
  });

  it("rejects unknown events and bad arguments with MCP's codes", () => {
    const feed = new EventFeed();
    const code = (fn: () => unknown) => {
      try {
        fn();
      } catch (e) {
        return (e as RpcError).code;
      }
    };
    expect(code(() => feed.poll({ name: "nope" }))).toBe(-32023);
    expect(code(() => feed.poll({ name: MACHINE_STATE_CHANGED, arguments: { states: ["flying"] } }))).toBe(-32602);
    expect(code(() => feed.poll({ name: MACHINE_STATE_CHANGED, arguments: { color: "red" } }))).toBe(-32602);
  });
});

describe("watchMachines", () => {
  it("emits one event per state change, and deleted on removal", () => {
    const feed = new EventFeed();
    const emitter = new EventEmitter<{ changed: [MachineRow]; removed: [string] }>();
    const row = (state: string) => ({ id: "m1", name: "work-1", state, environmentId: "env-1" }) as MachineRow;
    watchMachines(feed, Object.assign(emitter, { list: () => [row("sleeping")] }));
    const start = feed.cursor();
    emitter.emit("changed", row("waking"));
    emitter.emit("changed", row("waking")); // Same state: an address change, not an event.
    emitter.emit("changed", row("running"));
    emitter.emit("removed", "m1");
    const events = feed.poll({ name: MACHINE_STATE_CHANGED, cursor: start }).events.map((e) => [e.data.previousState, e.data.state]);
    expect(events).toEqual([
      ["sleeping", "waking"],
      ["waking", "running"],
      ["running", "deleted"],
    ]);
  });
});
