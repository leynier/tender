// Picks the machine an agent should send work to, or creates one, within limits: how many agents a
// machine of each size runs at once, how many machines may exist, and the budgets. Agents call it
// before `delegate_task`, so they never have to decide on their own how to spread work.

import { randomBytes } from "node:crypto";
import type { MachineSize, ProviderName } from "./provider.ts";
import type { Costs } from "./costs.ts";
import type { Hub } from "./hub.ts";
import type { MachineView, Machines } from "./machines.ts";
import type { Monitor } from "./monitor.ts";
import type { MachineRow } from "./store.ts";
import { HttpError } from "../shared/http.ts";
import { errorMessage, log } from "../shared/log.ts";

/** Agents a machine of each size runs at once before work goes elsewhere. */
export const AGENTS_PER_SIZE: Record<MachineSize, number> = { small: 1, default: 2, large: 4, xlarge: 8 };
const SIZE_ORDER: MachineSize[] = ["small", "default", "large", "xlarge"];

/** How long a machine handed out counts as having one more agent, until the watchdog reports it. */
export const RESERVED_MS = 5 * 60_000;

export interface Reservation {
  machine: string;
  at: number;
  /** Agents already working there when it was handed out. */
  before: number;
}

/** Agents on a machine now, counting the work just sent there that has not started yet. */
export function withReserved(machine: string, working: number, reservations: Reservation[], now: number): number {
  const live = reservations.filter((r) => r.machine === machine && now - r.at < RESERVED_MS);
  return live.length === 0 ? working : Math.max(working, live[0]!.before + live.length);
}

export interface Candidate {
  row: Pick<MachineRow, "id" | "name" | "provider" | "size" | "state">;
  /** Agents working on it now (0 while it sleeps). */
  working: number;
  hasProject: boolean;
  overBudget: boolean;
  /** Its provider is turned off or its plan is used up. */
  off?: boolean;
}

export type Choice =
  | { kind: "use"; id: string; reason: string }
  | { kind: "create"; reason: string }
  | { kind: "full"; id: string | null; reason: string };

const USABLE = new Set(["running", "sleeping", "draining", "waking"]);

/**
 * The placement rule, without I/O. Among machines at least `size`, with room and within budget:
 * one that has the project first, then one with no agent on it (two builds at once run a default
 * machine out of memory), then an awake one (no wake to wait for), then the least busy.
 * None: create one if below `maxMachines`, else hand back the least busy machine to queue on.
 */
export function choose(
  candidates: Candidate[],
  opts: { size: MachineSize; maxMachines: number; wantsProject: boolean; provider?: ProviderName },
): Choice {
  const minSize = SIZE_ORDER.indexOf(opts.size);
  const fits = candidates.filter(
    (c) =>
      USABLE.has(c.row.state) &&
      !c.overBudget &&
      !c.off &&
      (!opts.provider || c.row.provider === opts.provider) &&
      SIZE_ORDER.indexOf(c.row.size as MachineSize) >= minSize,
  );
  const room = (c: Candidate) => AGENTS_PER_SIZE[c.row.size as MachineSize] - c.working;
  const withRoom = fits.filter((c) => room(c) > 0);
  const rank = (c: Candidate) => [opts.wantsProject && c.hasProject ? 0 : 1, c.working === 0 ? 0 : 1, c.row.state === "sleeping" ? 1 : 0, -room(c), c.working] as const;
  const byRank = (a: Candidate, b: Candidate) => {
    const ra = rank(a);
    const rb = rank(b);
    for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return ra[i]! - rb[i]!;
    return a.row.name.localeCompare(b.row.name);
  };
  const best = withRoom.sort(byRank)[0];
  if (best) {
    const parts = [
      best.working === 0 ? "no agent is working on it" : `${best.working} of ${AGENTS_PER_SIZE[best.row.size as MachineSize]} agent slots in use`,
      best.row.state === "sleeping" ? "asleep, woken now" : "awake",
      ...(opts.wantsProject ? [best.hasProject ? "it already has the project" : "the project is cloned onto it"] : []),
    ];
    return { kind: "use", id: best.row.id, reason: parts.join("; ") };
  }
  const existing = candidates.filter((c) => USABLE.has(c.row.state) || c.row.state === "creating").length;
  if (existing < opts.maxMachines) {
    return { kind: "create", reason: fits.length ? "every machine that fits is full" : `no ${opts.size} machine or larger is free` };
  }
  const leastBusy = fits.sort(
    (a, b) => a.working / AGENTS_PER_SIZE[a.row.size as MachineSize] - b.working / AGENTS_PER_SIZE[b.row.size as MachineSize],
  )[0];
  return {
    kind: "full",
    id: leastBusy?.row.id ?? null,
    reason: `the limit of ${opts.maxMachines} machines is reached and every one is full${leastBusy ? "; the least busy is returned, so work there queues behind its agents" : ""}`,
  };
}

export interface Acquired {
  machine: MachineView;
  /** Pass as `target.environmentId` to `delegate_task`. */
  environmentId: string | null;
  /** Pass as `target.projectId` when a project was asked for. */
  projectId: string | null;
  created: boolean;
  woken: boolean;
  /** True when every machine was full at the limit: work will wait behind running agents. */
  full: boolean;
  reason: string;
  next: string;
}

export class Placement {
  private readonly machines: Machines;
  private readonly monitor: Monitor;
  private readonly hub: Hub;
  private readonly costs: Costs;
  private readonly maxMachines: number;
  /** One placement at a time, so two agents asking together do not both create a machine. */
  private tail: Promise<unknown> = Promise.resolve();
  private reservations: Reservation[] = [];

  constructor(machines: Machines, monitor: Monitor, hub: Hub, costs: Costs, maxMachines: number) {
    this.machines = machines;
    this.monitor = monitor;
    this.hub = hub;
    this.costs = costs;
    this.maxMachines = maxMachines;
  }

  acquire(opts: { project?: string; size?: string; reason?: string; provider?: string }): Promise<Acquired> {
    const run = this.tail.then(() => this.place(opts));
    this.tail = run.catch(() => {});
    return run;
  }

  private async place(opts: { project?: string; size?: string; reason?: string; provider?: string }): Promise<Acquired> {
    const size = (opts.size ?? "default") as MachineSize;
    if (!SIZE_ORDER.includes(size)) throw new HttpError(400, `size must be one of ${SIZE_ORDER.join(", ")}`, "bad_size");
    const provider = opts.provider?.trim().toLowerCase() || undefined;
    if (provider && !this.machines.providers.has(provider as ProviderName)) {
      throw new HttpError(400, `provider must be one of ${[...this.machines.providers.keys()].join(", ")}`, "bad_provider");
    }
    const refusal = provider ? this.machines.providerRefusal(provider as ProviderName) : null;
    if (refusal) throw new HttpError(409, refusal, "provider_off");
    // Fails here, before cloning or creating anything, when no provider can start a machine.
    this.machines.enabledDefaultProvider();
    const project = opts.project ? await this.hub.findProject(opts.project) : null;
    const why = opts.reason?.trim() || "an agent's work";
    const rows = this.machines.list();
    const withProject = new Set(
      project
        ? (this.machines.store.db.prepare("SELECT machine_id AS id FROM machine_projects WHERE hub_project = ?").all(project.id) as { id: string }[]).map((r) => r.id)
        : [],
    );
    const now = Date.now();
    this.reservations = this.reservations.filter((r) => now - r.at < RESERVED_MS);
    const candidates: Candidate[] = rows.map((row) => {
      const status = row.state === "running" || row.state === "draining" ? this.monitor.status(row.id) : null;
      return {
        row,
        working: withReserved(row.id, status ? status.workingThreads + status.workingSubagents : 0, this.reservations, now),
        hasProject: withProject.has(row.id),
        overBudget: this.costs.overBudget(row) !== null,
        off: this.machines.wakeRefusal(row) !== null,
      };
    });
    const choice = choose(candidates, {
      size,
      maxMachines: this.maxMachines,
      wantsProject: project !== null,
      ...(provider ? { provider: provider as ProviderName } : {}),
    });
    log("placement.choice", { kind: choice.kind, reason: choice.reason, project: project?.name ?? null, provider: provider ?? null, why });

    let row: MachineRow;
    let created = false;
    if (choice.kind === "create") {
      if (this.costs.totalOverBudget()) throw new HttpError(409, "today's spend is past the daily budget: no new machine", "over_budget");
      row = await this.machines.create(this.freeName(), size, provider);
      created = true;
    } else if (choice.id) {
      row = this.machines.get(choice.id);
    } else {
      throw new HttpError(409, `${choice.reason}; no machine of size ${size} or larger fits`, "no_machine");
    }

    let woken = false;
    if (row.state !== "running") {
      row = await this.machines.wake(row.id, `placement: ${why}`);
      woken = true;
    }
    // Linked before returning, so the caller's T3 can delegate to it at once.
    await this.hub.ensureLinked(row).catch((error) => log("placement.link_failed", { id: row.id, error: errorMessage(error) }));

    let projectId: string | null = null;
    if (project) {
      const known = this.machines.store.db
        .prepare("SELECT project_id AS projectId FROM machine_projects WHERE machine_id = ? AND hub_project = ?")
        .get(row.id, project.id) as { projectId: string } | undefined;
      projectId = known?.projectId ?? (await this.hub.addProject(row.id, project.id)).projectId;
    }

    // From now on, not from the choice: the wake and the clone above can take minutes.
    const live = this.monitor.status(row.id);
    this.reservations.push({ machine: row.id, at: Date.now(), before: live ? live.workingThreads + live.workingSubagents : 0 });

    const env = row.environmentId;
    return {
      machine: this.machines.view(row, this.monitor.status(row.id)),
      environmentId: env,
      projectId,
      created,
      woken,
      full: choice.kind === "full",
      reason: created ? `created ${row.name}: ${choice.reason}` : `${row.name}: ${choice.reason}`,
      next: `Delegate with delegate_task, target.environmentId "${env}"${projectId ? ` and target.projectId "${projectId}"` : " (pass a projectId on that machine)"}. It sleeps on its own when the work is done.${created ? " It was created for this work; delete_machine it afterwards if it is not needed again." : ""}`,
    };
  }

  /** `work-1`, `work-2`, ...: the first name not taken. */
  private freeName(): string {
    for (let i = 1; i < 1000; i++) {
      const name = `work-${i}`;
      if (!this.machines.store.machine(name)) return name;
    }
    return `work-${randomBytes(3).toString("hex")}`;
  }
}
