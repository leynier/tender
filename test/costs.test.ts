import { describe, expect, it } from "vitest";
import { Costs } from "../src/daemon/costs.ts";
import type { Machines } from "../src/daemon/machines.ts";
import { Store, type MachineRow } from "../src/daemon/store.ts";

type Json = any;

const row = (id: string, name: string, patch: Partial<MachineRow> = {}): MachineRow => ({
  id,
  name,
  sandboxId: `bx_${id}`,
  size: "default",
  state: "running",
  port: Number(id.replace(/\D/g, "")) || 1,
  upstreamUrl: null,
  upstreamToken: null,
  watchdogUrl: "https://w",
  watchdogSecret: "s",
  environmentId: null,
  t3Version: null,
  provisionRevision: null,
  createdAt: 0,
  lastWakeAt: null,
  lastSleepAt: null,
  nextDueAt: null,
  lastError: null,
  dailyBudget: null,
  captureSequence: null,
  captureConfirmed: 0,
  ...patch,
});

/** Machines with a boat whose meter the test sets, and watchdogs that record keep-awake calls. */
function setup(opts: { today: Record<string, number>; month: Record<string, number>; totalToday: number; keepAwake?: boolean }) {
  const store = new Store(":memory:");
  const dropped: string[] = [];
  const usageCalls: { id: string; since: string; until?: string }[] = [];
  const boat = {
    list: async () => Object.entries(opts.month).map(([id, dollars]) => ({ id, cost: { since: "", seconds: dollars * 100000, dollars } })),
    usage: async (id: string, since: Date, until?: Date) => {
      usageCalls.push({ id, since: since.toISOString(), until: until?.toISOString() });
      const dollars = opts.today[id] ?? 0;
      return { seconds: dollars * 100000, dollars, running: false };
    },
    usageByLabel: async (_l: string, _v: string, since?: Date) =>
      since ? { seconds: opts.totalToday * 100000, dollars: opts.totalToday } : { seconds: 0, dollars: Object.values(opts.month).reduce((a, b) => a + b, 0) },
    limits: async () => ({ accessTier: "standard", sandboxPlanKey: "box_20", planIncluded: { vmHours: 555.56, vmHoursRemaining: 500, periodEnd: "2027-01-14T00:00:00Z" } }),
  };
  const machines = {
    boat,
    store,
    list: () => store.machines(),
    get: (idOrName: string) => store.machine(idOrName)!,
    watchdog: (r: MachineRow) => ({
      status: async () => ({ keepAwakeForever: opts.keepAwake ?? false, keepAwakeSecs: 0 }),
      keepAwake: async (minutes: number) => {
        dropped.push(`${r.name}:${minutes}`);
        return {};
      },
    }),
    wakes: (id: string) =>
      (store.db.prepare("SELECT at, reason, ok, duration_ms AS durationMs FROM wakes WHERE machine_id = ? ORDER BY at DESC").all(id) as Json[]).map((w) => ({
        ...w,
        at: new Date(w.at).toISOString(),
        ok: w.ok === null ? null : w.ok === 1,
      })),
  } as unknown as Machines;
  return { store, machines, dropped, usageCalls };
}

describe("costs", () => {
  it("reports each machine and the total from boat's meter, and keeps a daily row", async () => {
    const { store, machines } = setup({ today: { bx_a1: 0.12 }, month: { bx_a1: 1.5, bx_b2: 0.3 }, totalToday: 0.2 });
    store.insertMachine(row("a1", "web"));
    store.insertMachine(row("b2", "api"));
    const report = await new Costs(machines, null).refresh();
    expect(report.machines.find((m) => m.name === "web")).toMatchObject({ today: { dollars: 0.12 }, month: { dollars: 1.5 }, overBudget: false });
    expect(report.total.today.dollars).toBe(0.2);
    expect(report.total.month.dollars).toBeCloseTo(1.8);
    expect(report.account.includedHoursRemaining).toBe(500);
    expect(store.db.prepare("SELECT dollars FROM costs WHERE machine_id = 'a1'").get()).toEqual({ dollars: 0.12 });
  });

  it("past a machine's budget it drops that machine's keep-awake and refuses new ones", async () => {
    const { store, machines, dropped } = setup({ today: { bx_a1: 2.5, bx_b2: 0.1 }, month: {}, totalToday: 2.6, keepAwake: true });
    store.insertMachine(row("a1", "web", { dailyBudget: 2 }));
    store.insertMachine(row("b2", "api", { dailyBudget: 2 }));
    const costs = new Costs(machines, null);
    await costs.refresh();
    expect(dropped).toEqual(["web:0"]);
    expect(costs.overBudget(store.machine("web")!)).toMatch(/past its budget/);
    expect(costs.overBudget(store.machine("api")!)).toBeNull();
  });

  it("past the total budget it drops every hold, but leaves sleeping machines alone", async () => {
    const { store, machines, dropped } = setup({ today: {}, month: {}, totalToday: 6, keepAwake: true });
    store.insertMachine(row("a1", "web"));
    store.insertMachine(row("b2", "api", { state: "sleeping" }));
    const costs = new Costs(machines, 5);
    const report = await costs.refresh();
    expect(report.budget.overBudget).toBe(true);
    expect(dropped).toEqual(["web:0"]);
  });

  it("prices each wake up to the next one, and the latest up to now", async () => {
    const { store, machines, usageCalls } = setup({ today: { bx_a1: 0.01 }, month: {}, totalToday: 0 });
    store.insertMachine(row("a1", "web"));
    store.db.prepare("INSERT INTO wakes (machine_id, at, reason, ok) VALUES ('a1', ?, 'chat', 1), ('a1', ?, 'schedule', 1)").run(1_000_000, 2_000_000);
    const costs = new Costs(machines, null);
    const wakes = await costs.wakes("web");
    expect(wakes.map((w) => w.reason)).toEqual(["schedule", "chat"]);
    expect(usageCalls).toEqual([
      { id: "bx_a1", since: new Date(2_000_000).toISOString(), until: undefined },
      { id: "bx_a1", since: new Date(1_000_000).toISOString(), until: new Date(2_000_000).toISOString() },
    ]);
    // A closed window is not asked for again.
    await costs.wakes("web");
    expect(usageCalls).toHaveLength(3);
  });
});
