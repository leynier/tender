// What machines cost, from boat's own meter: per machine today and this month, the total for every
// tender sandbox (deleted ones included), the plan's remaining hours, and daily budgets. Past a
// budget tender drops keep-awake holds so idle machines can sleep; it never stops a running agent.

import type { BoatLimits } from "./boat.ts";
import type { Machines } from "./machines.ts";
import type { MachineRow } from "./store.ts";
import { HttpError } from "../shared/http.ts";
import { errorMessage, log } from "../shared/log.ts";

export interface Spend {
  seconds: number;
  dollars: number;
}

export interface MachineCost {
  name: string;
  today: Spend;
  month: Spend;
  dailyBudget: number | null;
  overBudget: boolean;
}

export interface CostReport {
  at: string;
  /** UTC day and month the figures cover. */
  day: string;
  month: string;
  machines: MachineCost[];
  /** Every tender sandbox, deleted machines included. */
  total: { today: Spend; month: Spend };
  budget: { daily: number | null; overBudget: boolean };
  account: {
    tier: string | null;
    plan: string | null;
    planDollars: number | null;
    walletDollars: number | null;
    /** Machine hours the plan includes this period, and what is left. */
    includedHours: number | null;
    includedHoursRemaining: number | null;
    periodEnd: string | null;
    /** Only before the first payment: the trial's compute allowance. */
    trialHoursRemaining: number | null;
  };
}

export interface WakeCost {
  at: string;
  reason: string;
  ok: boolean | null;
  durationMs: number | null;
  /** Machine time from this wake to the next one (or now): what this wake cost. */
  seconds: number | null;
  dollars: number | null;
}

const ZERO: Spend = { seconds: 0, dollars: 0 };
/** A report younger than this is served as is. */
const FRESH_MS = 60_000;

const utcDay = (d: Date) => d.toISOString().slice(0, 10);
const dayStart = (d: Date) => new Date(`${utcDay(d)}T00:00:00.000Z`);
const round = (n: number) => Math.round(n * 1e6) / 1e6;
/** Cents, or four decimals below a cent so a small budget still reads. */
const usd = (n: number) => `$${n < 0.01 ? n.toFixed(4) : n.toFixed(2)}`;

export class Costs {
  private readonly machines: Machines;
  private readonly dailyBudget: number | null;
  private report: CostReport | null = null;
  private refreshing: Promise<CostReport> | null = null;
  private readonly listeners = new Set<(report: CostReport) => void>();
  /** Budget scopes already reported today ("total" or a machine id), keyed by day. */
  private readonly warned = new Map<string, string>();
  /** Wake windows that closed never change: their cost is kept for the run. */
  private readonly wakeCache = new Map<string, Spend>();

  constructor(machines: Machines, dailyBudget: number | null) {
    this.machines = machines;
    this.dailyBudget = dailyBudget;
  }

  /** Called with every new report (the web panel's live updates). */
  onReport(fn: (report: CostReport) => void) {
    this.listeners.add(fn);
  }

  /** The latest report, refreshed when older than a minute. */
  async get(): Promise<CostReport> {
    const names = this.machines
      .list()
      .map((r) => r.name)
      .join("\0");
    const same = this.report?.machines.map((m) => m.name).join("\0") === names;
    if (this.report && same && Date.now() - Date.parse(this.report.at) < FRESH_MS) return this.report;
    return this.refresh();
  }

  /** Reads boat's meter for every machine and applies budgets. One refresh at a time. */
  refresh(): Promise<CostReport> {
    this.refreshing ??= this.read().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  private async read(): Promise<CostReport> {
    const boat = this.machines.boat;
    const now = new Date();
    const today = dayStart(now);
    const rows = this.machines.list();
    const [sandboxes, totalToday, totalMonth, limits] = await Promise.all([
      boat.list("cost"),
      boat.usageByLabel("app", "tender", today),
      boat.usageByLabel("app", "tender"),
      boat.limits().catch((): BoatLimits => ({})),
    ]);
    const monthBySandbox = new Map(sandboxes.map((s) => [s.id, s.cost]));
    const machines: MachineCost[] = [];
    for (const row of rows) {
      let todaySpend = ZERO;
      if (row.sandboxId) {
        try {
          const u = await boat.usage(row.sandboxId, today);
          todaySpend = { seconds: u.seconds, dollars: u.dollars };
        } catch (error) {
          log("costs.usage_failed", { id: row.id, error: errorMessage(error) });
        }
      }
      const month = row.sandboxId ? monthBySandbox.get(row.sandboxId) : undefined;
      this.store(row, utcDay(now), todaySpend);
      machines.push({
        name: row.name,
        today: todaySpend,
        month: month ? { seconds: month.seconds, dollars: month.dollars } : todaySpend,
        dailyBudget: row.dailyBudget,
        overBudget: row.dailyBudget !== null && todaySpend.dollars > row.dailyBudget,
      });
    }
    const report: CostReport = {
      at: now.toISOString(),
      day: utcDay(now),
      month: utcDay(now).slice(0, 7),
      machines,
      total: { today: totalToday, month: totalMonth },
      budget: { daily: this.dailyBudget, overBudget: this.dailyBudget !== null && totalToday.dollars > this.dailyBudget },
      account: accountOf(limits),
    };
    this.report = report;
    for (const fn of this.listeners) fn(report);
    await this.enforce(report, rows);
    return report;
  }

  private store(row: MachineRow, day: string, spend: Spend) {
    this.machines.store.db
      .prepare(
        "INSERT INTO costs (machine_id, day, seconds, dollars) VALUES (?, ?, ?, ?) ON CONFLICT(machine_id, day) DO UPDATE SET seconds = excluded.seconds, dollars = excluded.dollars",
      )
      .run(row.id, day, spend.seconds, spend.dollars);
  }

  /** Daily totals tender recorded for a machine, newest first. */
  history(idOrName: string, days = 31): { day: string; seconds: number; dollars: number }[] {
    const row = this.machines.get(idOrName);
    return this.machines.store.db
      .prepare("SELECT day, seconds, dollars FROM costs WHERE machine_id = ? ORDER BY day DESC LIMIT ?")
      .all(row.id, days) as { day: string; seconds: number; dollars: number }[];
  }

  /** Whether today's spend for all machines is past the daily budget. */
  totalOverBudget(): boolean {
    const report = this.report;
    return report !== null && report.day === utcDay(new Date()) && report.budget.overBudget;
  }

  /** Whether a new keep-awake hold on `row` would go past a budget today. */
  overBudget(row: MachineRow): string | null {
    const report = this.report;
    if (!report || report.day !== utcDay(new Date())) return null;
    if (report.budget.overBudget) return `today's spend ${usd(report.total.today.dollars)} is past the daily budget of $${report.budget.daily}`;
    const own = report.machines.find((m) => m.name === row.name);
    if (own?.overBudget) return `${row.name} spent ${usd(own.today.dollars)} today, past its budget of $${own.dailyBudget}`;
    return null;
  }

  /** Past a budget: say so once a day and drop keep-awake holds, so idle machines sleep. */
  private async enforce(report: CostReport, rows: MachineRow[]) {
    const scopes: { key: string; rows: MachineRow[]; detail: Record<string, unknown> }[] = [];
    if (report.budget.overBudget) {
      scopes.push({ key: "total", rows, detail: { scope: "total", today: report.total.today.dollars, budget: report.budget.daily } });
    }
    for (const m of report.machines) {
      if (!m.overBudget) continue;
      const row = rows.find((r) => r.name === m.name);
      if (row) scopes.push({ key: row.id, rows: [row], detail: { scope: m.name, today: m.today.dollars, budget: m.dailyBudget } });
    }
    for (const scope of scopes) {
      if (this.warned.get(scope.key) !== report.day) {
        this.warned.set(scope.key, report.day);
        log("budget.exceeded", scope.detail);
      }
      for (const row of scope.rows) {
        if (row.state !== "running") continue;
        const watchdog = this.machines.watchdog(row);
        if (!watchdog) continue;
        try {
          const status = await watchdog.status();
          if (!status.keepAwakeForever && status.keepAwakeSecs <= 0) continue;
          await watchdog.keepAwake(0);
          log("budget.keep_awake_dropped", { id: row.id, name: row.name, ...scope.detail });
        } catch (error) {
          log("budget.keep_awake_drop_failed", { id: row.id, error: errorMessage(error) });
        }
      }
    }
  }

  /** The machine's recent wakes, each with what it cost until the next wake. */
  async wakes(idOrName: string, limit = 20): Promise<WakeCost[]> {
    const row = this.machines.get(idOrName);
    const wakes = this.machines.wakes(row.id, limit);
    const out: WakeCost[] = [];
    for (let i = 0; i < wakes.length; i++) {
      const w = wakes[i]!;
      const since = new Date(w.at);
      const newer = i > 0 ? new Date(wakes[i - 1]!.at) : null;
      let spend: Spend | null = null;
      if (row.sandboxId) {
        const key = `${row.sandboxId}:${w.at}`;
        spend = this.wakeCache.get(key) ?? null;
        if (!spend) {
          try {
            const u = await this.machines.boat.usage(row.sandboxId, since, newer ?? undefined);
            spend = { seconds: u.seconds, dollars: u.dollars };
            // Only a window with a later wake is closed; the latest grows until the next one.
            if (newer) this.wakeCache.set(key, spend);
          } catch (error) {
            log("costs.wake_usage_failed", { id: row.id, error: errorMessage(error) });
          }
        }
      }
      out.push({ ...w, seconds: spend?.seconds ?? null, dollars: spend ? round(spend.dollars) : null });
    }
    return out;
  }

  /** Sets or clears a machine's daily budget in dollars. */
  setBudget(idOrName: string, dollars: number | null): MachineRow {
    if (dollars !== null && !(Number.isFinite(dollars) && dollars > 0)) throw new HttpError(400, "budget must be a positive number of dollars", "bad_budget");
    const row = this.machines.get(idOrName);
    this.machines.store.updateMachine(row.id, { dailyBudget: dollars });
    this.report = null;
    return this.machines.get(row.id);
  }
}

function accountOf(limits: BoatLimits): CostReport["account"] {
  const trialLeft =
    typeof limits.trialComputeCapSeconds === "number" && typeof limits.trialComputeUsedSeconds === "number"
      ? Math.max(0, limits.trialComputeCapSeconds - limits.trialComputeUsedSeconds) / 3600
      : null;
  return {
    tier: limits.accessTier ?? null,
    plan: limits.sandboxPlanKey ?? null,
    planDollars: limits.sandboxPlanDollars ?? null,
    walletDollars: limits.wallet?.balanceDollars ?? null,
    includedHours: limits.planIncluded?.vmHours ?? null,
    includedHoursRemaining: limits.planIncluded?.vmHoursRemaining ?? null,
    periodEnd: limits.planIncluded?.periodEnd ?? null,
    trialHoursRemaining: trialLeft === null ? null : Math.round(trialLeft * 100) / 100,
  };
}
