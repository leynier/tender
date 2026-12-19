// The boat.dev client adapted to tender's provider interface.

import { Boat, type BoatLimits, type Sandbox } from "./boat.ts";
import {
  isMachineSize,
  type AccountSummary,
  type CommandResult,
  type MachineSize,
  type Provider,
  type ProviderSandbox,
  type SandboxState,
  type Usage,
} from "./provider.ts";

const RUNNING = new Set(["ready", "idle", "running"]);
const STOPPED = new Set(["archived"]);
const STARTING = new Set(["init", "provisioning", "provisioned", "cloning"]);

function normalizeState(raw: string): SandboxState {
  if (RUNNING.has(raw)) return "running";
  if (STOPPED.has(raw)) return "stopped";
  if (STARTING.has(raw)) return "starting";
  if (raw === "archiving") return "stopping";
  if (raw === "error" || raw === "cancelled") return "error";
  return "unknown";
}

function normalize(s: Sandbox): ProviderSandbox {
  return {
    id: s.id,
    name: s.name,
    state: normalizeState(s.state),
    rawState: s.state,
    stoppedAt: s.stoppedAt,
    archiveAfter: s.archiveAfter,
    ...(isMachineSize(s.type) ? { size: s.type as MachineSize } : {}),
  };
}

export class BoatProvider implements Provider {
  readonly name = "boat" as const;
  readonly boat: Boat;

  constructor(boat: Boat) {
    this.boat = boat;
  }

  async list(): Promise<ProviderSandbox[]> {
    return (await this.boat.list()).map(normalize);
  }

  async get(id: string): Promise<ProviderSandbox> {
    return normalize(await this.boat.get(id));
  }

  async create(opts: { name: string; size: MachineSize; labels?: Record<string, string>; idempotencyKey: string }) {
    const sandbox = await this.boat.create({ name: opts.name, size: opts.size, labels: opts.labels, idempotencyKey: opts.idempotencyKey });
    return { id: sandbox.id };
  }

  async resume(id: string, opts?: { size?: MachineSize }): Promise<void> {
    await this.boat.resume(id, opts?.size ? { size: opts.size } : {});
  }

  async sleep(id: string): Promise<void> {
    await this.boat.stop(id);
  }

  async stop(id: string): Promise<void> {
    await this.boat.stop(id);
  }

  async delete(id: string): Promise<void> {
    await this.boat.delete(id);
  }

  exec(id: string, script: string, opts?: { timeoutSecs?: number; env?: Record<string, string> }): Promise<CommandResult> {
    return this.boat.exec(id, script, opts);
  }

  host(id: string, port: number, title: string): Promise<string> {
    return this.boat.host(id, port, title);
  }

  usage(id: string, since: Date, until?: Date): Promise<Usage> {
    return this.boat.usage(id, since, until);
  }

  usageByLabel(label: string, value: string, since?: Date): Promise<{ seconds: number; dollars: number }> {
    return this.boat.usageByLabel(label, value, since);
  }

  async account(): Promise<AccountSummary> {
    return accountOfBoat(await this.boat.limits().catch((): BoatLimits => ({})));
  }

  isTrial(): Promise<boolean> {
    return this.boat.isTrial();
  }

  extend(id: string): Promise<void> {
    return this.boat.extend(id);
  }

  antigravityStatus(id: string) {
    return this.boat.antigravityStatus(id);
  }

  antigravityStart(id: string) {
    return this.boat.antigravityStart(id);
  }

  antigravityComplete(id: string, code: string) {
    return this.boat.antigravityComplete(id, code);
  }
}

function accountOfBoat(limits: BoatLimits): AccountSummary {
  const trialLeft =
    typeof limits.trialComputeCapSeconds === "number" && typeof limits.trialComputeUsedSeconds === "number"
      ? Math.max(0, limits.trialComputeCapSeconds - limits.trialComputeUsedSeconds) / 3600
      : null;
  return {
    provider: "boat",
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
