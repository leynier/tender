// What machines cost, from each provider's own meter: per machine today and this month, the total
// for every tender sandbox (deleted ones included), the account plan and credits, and daily
// budgets. Past a budget tender drops keep-awake holds so idle machines can sleep; it never stops a
// running agent. A provider whose plan is nearly used up starts nothing more, so its machines do not
// run on extra billing the user has not accepted.

import type { Machines, PlanGuard } from "./machines.ts";
import type { MachineRow } from "./store.ts";
import type { AccountSummary, ProviderName } from "./provider.ts";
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
  /** The boat account when configured (for compatibility), else the first configured provider's. */
  account: AccountSummary;
  accounts: AccountSummary[];
}

export interface WakeCost {
  at: string;
  reason: string;
  ok: boolean | null;
  durationMs: number | null;
  /** Why the wake failed, when it did. */
  error: string | null;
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

const overageKey = (name: ProviderName) => `overage:${name}`;

/** What is left of an account's plan, or null when the provider gives no figures for one. */
export function planLeft(a: AccountSummary): { left: number; total: number; text: string } | null {
  if (a.includedHours !== null && a.includedHoursRemaining !== null) {
    return { left: a.includedHoursRemaining, total: a.includedHours, text: `${a.includedHoursRemaining.toFixed(1)} of ${a.includedHours.toFixed(0)} hours left` };
  }
  const credit = a.creditRemainingDollars;
  if (a.planDollars !== null && credit !== null && credit !== undefined) {
    return { left: credit, total: a.planDollars, text: `$${credit.toFixed(2)} of $${a.planDollars.toFixed(2)} left` };
  }
  return null;
}

export class Costs implements PlanGuard {
  private readonly machines: Machines;
  private readonly dailyBudget: number | null;
  private report: CostReport | null = null;
  private refreshing: Promise<CostReport> | null = null;
  private readonly listeners = new Set<(report: CostReport) => void>();
  /** Budget scopes already reported today ("total" or a machine id), keyed by day. */
  private readonly warned = new Map<string, string>();
  /** Wake windows that closed never change: their cost is kept for the run. */
  private readonly wakeCache = new Map<string, Spend>();

  /** Each provider's last known plan; a failed read keeps the one before. */
  private readonly plans = new Map<ProviderName, AccountSummary>();
  private readonly planReservePercent: number;

  /** `planReservePercent` of a plan is left unused; 0 turns the plan guard off. */
  constructor(machines: Machines, dailyBudget: number | null, planReservePercent = 0) {
    this.machines = machines;
    this.dailyBudget = dailyBudget;
    this.planReservePercent = planReservePercent;
  }

  /** Why `name`'s plan allows no new machine time, or null. */
  refusal(name: ProviderName): string | null {
    const account = this.plans.get(name);
    if (!account || this.planReservePercent <= 0 || this.overage(name)) return null;
    const plan = planLeft(account);
    if (!plan || !(plan.total > 0) || plan.left > (plan.total * this.planReservePercent) / 100) return null;
    // A renewed plan counts at once, before its new figures arrive.
    if (account.periodEnd && Date.parse(account.periodEnd) <= Date.now()) return null;
    const until = account.periodEnd ? ` until ${account.periodEnd.slice(0, 10)}` : "";
    return `${name}'s plan is ${plan.left > 0 ? "nearly used up" : "used up"} (${plan.text}${until}); to accept extra billing use the panel or: tender provider ${name} on --overage`;
  }

  overage(name: ProviderName): boolean {
    const accepted = this.machines.store.get(overageKey(name));
    const account = this.plans.get(name);
    return accepted !== undefined && account !== undefined && accepted === (account.periodEnd ?? "");
  }

  /** Accepts extra billing until this plan period ends, or takes that back. */
  setOverage(name: ProviderName, allowed: boolean) {
    if (!allowed) return void this.machines.store.delete(overageKey(name));
    const account = this.plans.get(name);
    if (!account) throw new HttpError(409, `${name}'s plan has not been read yet; try again in a minute`, "plan_unknown");
    this.machines.store.set(overageKey(name), account.periodEnd ?? "");
    log("plan.overage_accepted", { provider: name, until: account.periodEnd });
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

  /** Reads each provider's meter for every machine and applies budgets. One refresh at a time. */
  refresh(): Promise<CostReport> {
    this.refreshing ??= this.read().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  private async read(): Promise<CostReport> {
    const now = new Date();
    const today = dayStart(now);
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const rows = this.machines.list();
    const total = { today: { ...ZERO }, month: { ...ZERO } };
    const accounts: AccountSummary[] = [];
    const todayByMachine = new Map<string, Spend>();
    const monthByMachine = new Map<string, Spend>();
    for (const [name, provider] of this.machines.providers) {
      const providerRows = rows.filter((r) => r.provider === name);
      try {
        const [todayTotal, monthTotal, account] = await Promise.all([
          provider.usageByLabel("app", "tender", today),
          provider.usageByLabel("app", "tender", monthStart),
          provider.account().catch((error): AccountSummary => {
            log("costs.account_failed", { provider: name, error: errorMessage(error) });
            return emptyAccount(name);
          }),
        ]);
        total.today.seconds += todayTotal.seconds;
        total.today.dollars += todayTotal.dollars;
        total.month.seconds += monthTotal.seconds;
        total.month.dollars += monthTotal.dollars;
        accounts.push({ ...account, provider: name });
      } catch (error) {
        log("costs.provider_failed", { provider: name, error: errorMessage(error) });
        accounts.push(emptyAccount(name));
      }
      for (const row of providerRows) {
        if (!row.sandboxId) continue;
        try {
          const [uToday, uMonth] = await Promise.all([
            provider.usage(row.sandboxId, today),
            provider.usage(row.sandboxId, monthStart),
          ]);
          todayByMachine.set(row.id, { seconds: uToday.seconds, dollars: uToday.dollars });
          monthByMachine.set(row.id, { seconds: uMonth.seconds, dollars: uMonth.dollars });
        } catch (error) {
          log("costs.usage_failed", { id: row.id, provider: name, error: errorMessage(error) });
        }
      }
    }
    const machines: MachineCost[] = [];
    for (const row of rows) {
      const todaySpend = todayByMachine.get(row.id) ?? ZERO;
      const monthSpend = monthByMachine.get(row.id) ?? todaySpend;
      this.store(row, utcDay(now), todaySpend);
      machines.push({
        name: row.name,
        today: todaySpend,
        month: monthSpend,
        dailyBudget: row.dailyBudget,
        overBudget: row.dailyBudget !== null && todaySpend.dollars > row.dailyBudget,
      });
    }
    const report: CostReport = {
      at: now.toISOString(),
      day: utcDay(now),
      month: utcDay(now).slice(0, 7),
      machines,
      total,
      budget: { daily: this.dailyBudget, overBudget: this.dailyBudget !== null && total.today.dollars > this.dailyBudget },
      account: accounts.find((a) => a.provider === "boat") ?? accounts[0] ?? emptyAccount(),
      accounts,
    };
    this.report = report;
    this.readPlans(accounts, rows);
    for (const fn of this.listeners) fn(report);
    await this.enforce(report, rows);
    return report;
  }

  /** Keeps the plans that were read, and says when one starts or stops blocking its machines. */
  private readPlans(accounts: AccountSummary[], rows: MachineRow[]) {
    for (const account of accounts) {
      const name = account.provider;
      if (!name || !planLeft(account)) continue;
      const before = this.refusal(name);
      this.plans.set(name, account);
      const now = this.refusal(name);
      if ((before === null) === (now === null)) continue;
      log(now ? "plan.used_up" : "plan.available", { provider: name, left: planLeft(account)!.text, periodEnd: account.periodEnd });
      for (const row of rows) if (row.provider === name) this.machines.emit("changed", row);
    }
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

  /** Past a budget or a plan: say so once a day and drop keep-awake holds, so idle machines sleep. */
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
    for (const name of this.machines.providers.keys()) {
      if (this.refusal(name)) scopes.push({ key: `plan:${name}`, rows: rows.filter((r) => r.provider === name), detail: { scope: `${name} plan` } });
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
      const provider = this.machines.providers.get(row.provider);
      if (row.sandboxId && provider) {
        const key = `${row.provider}:${row.sandboxId}:${w.at}`;
        spend = this.wakeCache.get(key) ?? null;
        if (!spend) {
          try {
            const u = await provider.usage(row.sandboxId, since, newer ?? undefined);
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

function emptyAccount(provider?: ProviderName): AccountSummary {
  return {
    ...(provider ? { provider } : {}),
    tier: null,
    plan: null,
    planDollars: null,
    walletDollars: null,
    includedHours: null,
    includedHoursRemaining: null,
    periodEnd: null,
    trialHoursRemaining: null,
  };
}
