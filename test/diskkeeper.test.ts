import { describe, expect, it } from "bun:test";
import { DiskKeeper, dueForRefresh, REFRESH_REASON } from "../src/daemon/diskkeeper.ts";
import type { MachineRow } from "../src/daemon/store.ts";

const DAY = 24 * 60 * 60_000;
const NOW = Date.parse("2026-12-20T12:00:00Z");

const row = (name: string, patch: Partial<MachineRow> = {}): MachineRow =>
  ({ id: `id-${name}`, name, provider: "boat", state: "sleeping", createdAt: NOW - 30 * DAY, lastWakeAt: null, lastSleepAt: NOW - DAY, ...patch }) as MachineRow;

describe("dueForRefresh", () => {
  it("picks boat machines asleep at least the threshold, the longest asleep first", () => {
    const rows = [
      row("fresh", { lastSleepAt: NOW - 2 * DAY }),
      row("old", { lastSleepAt: NOW - 13 * DAY }),
      row("older", { lastSleepAt: NOW - 20 * DAY }),
    ];
    expect(dueForRefresh(rows, NOW, 13 * DAY).map((r) => r.name)).toEqual(["older", "old"]);
  });

  it("leaves running machines and instabox machines alone", () => {
    const rows = [
      row("awake", { state: "running", lastSleepAt: NOW - 20 * DAY }),
      row("instabox", { provider: "instabox", lastSleepAt: NOW - 20 * DAY }),
    ];
    expect(dueForRefresh(rows, NOW, 13 * DAY)).toEqual([]);
  });

  it("falls back to the last wake, then the creation, when the sleep time is unknown", () => {
    const rows = [row("never-slept-on-record", { lastSleepAt: null, lastWakeAt: null, createdAt: NOW - 14 * DAY })];
    expect(dueForRefresh(rows, NOW, 13 * DAY).map((r) => r.name)).toEqual(["never-slept-on-record"]);
  });
});

describe("DiskKeeper", () => {
  const fleet = (rows: MachineRow[], fail: string[] = [], off: string[] = []) => {
    const woken: string[] = [];
    let concurrent = 0;
    let maxConcurrent = 0;
    return {
      woken,
      max: () => maxConcurrent,
      list: () => rows,
      wakeRefusal: (r: MachineRow) => (off.includes(r.id) ? "boat is turned off" : null),
      wake: async (id: string, reason: string) => {
        concurrent++;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        await new Promise((r) => setTimeout(r, 5));
        concurrent--;
        if (fail.includes(id)) throw new Error("boat said no");
        woken.push(`${id}:${reason}`);
        return rows.find((r) => r.id === id)!;
      },
    };
  };

  it("wakes the due machines one at a time and goes on past a failure", async () => {
    const machines = fleet([row("a", { lastSleepAt: NOW - 15 * DAY }), row("b", { lastSleepAt: NOW - 14 * DAY }), row("c")], ["id-a"]);
    const woken = await new DiskKeeper(machines, 13).sweep(NOW);
    expect(woken).toEqual(["b"]);
    expect(machines.woken).toEqual([`id-b:${REFRESH_REASON}`]);
    expect(machines.max()).toBe(1);
  });

  it("leaves a machine asleep while its provider is turned off", async () => {
    const machines = fleet([row("a", { lastSleepAt: NOW - 15 * DAY })], [], ["id-a"]);
    expect(await new DiskKeeper(machines, 13).sweep(NOW)).toEqual([]);
    expect(machines.woken).toEqual([]);
  });

  it("does nothing when turned off with 0 days", async () => {
    const machines = fleet([row("a", { lastSleepAt: NOW - 30 * DAY })]);
    expect(await new DiskKeeper(machines, 0).sweep(NOW)).toEqual([]);
    expect(machines.woken).toEqual([]);
  });
});
