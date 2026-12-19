// What every cloud provider that can run a tender machine has in common. Each provider translates
// its API's states, sizes, commands, ports and billing into these few shapes.

import { HttpError } from "../shared/http.ts";

export type ProviderName = "boat" | "instabox";
export const PROVIDER_NAMES: readonly ProviderName[] = ["boat", "instabox"];
export const isProviderName = (value: string): value is ProviderName => (PROVIDER_NAMES as readonly string[]).includes(value);

export type MachineSize = "small" | "default" | "large" | "xlarge";
export const MACHINE_SIZES: readonly MachineSize[] = ["small", "default", "large", "xlarge"];
export const isMachineSize = (value: string): value is MachineSize => (MACHINE_SIZES as readonly string[]).includes(value);

/** Tender's view of a machine's power, independent of the provider's own state names. */
export type SandboxState = "running" | "stopped" | "starting" | "stopping" | "deleting" | "error" | "unknown";

export interface ProviderSandbox {
  id: string;
  name: string;
  state: SandboxState;
  /** The provider's own state name, for errors and logs. */
  rawState: string;
  stoppedAt: string | null;
  archiveAfter?: string | null;
  size?: MachineSize;
  /** True when the machine is paused (memory kept) rather than shut down. */
  paused?: boolean;
}

export const isSandboxRunning = (s: ProviderSandbox) => s.state === "running";
export const isSandboxStopped = (s: ProviderSandbox) => s.state === "stopped";

export interface CommandResult {
  success: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface Usage {
  seconds: number;
  dollars: number;
  running: boolean;
}

/** One provider's account summary for the cost report. */
export interface AccountSummary {
  provider?: ProviderName;
  tier: string | null;
  plan: string | null;
  planDollars: number | null;
  walletDollars: number | null;
  includedHours: number | null;
  includedHoursRemaining: number | null;
  periodEnd: string | null;
  trialHoursRemaining: number | null;
  /** instabox.sh: this calendar month's usage so far, and the plan's remaining allowance. */
  monthSpendDollars?: number | null;
  creditRemainingDollars?: number | null;
}

export interface AntigravityStatus {
  installed: boolean;
  signedIn: boolean;
}

export interface Provider {
  readonly name: ProviderName;
  list(): Promise<ProviderSandbox[]>;
  get(id: string): Promise<ProviderSandbox>;
  create(opts: { name: string; size: MachineSize; labels?: Record<string, string>; idempotencyKey: string }): Promise<{ id: string }>;
  /** Start or resume a sleeping machine, applying `size` when given. */
  resume(id: string, opts?: { size?: MachineSize }): Promise<void>;
  /** Put an idle machine to sleep (boat stops it; instabox.sh pauses it, keeping memory). */
  sleep(id: string): Promise<void>;
  /** Shut the machine down completely (for a size change), discarding paused memory. */
  stop(id: string): Promise<void>;
  delete(id: string): Promise<void>;
  exec(id: string, script: string, opts?: { timeoutSecs?: number; env?: Record<string, string> }): Promise<CommandResult>;
  host(id: string, port: number, title: string): Promise<string>;
  usage(id: string, since: Date, until?: Date): Promise<Usage>;
  usageByLabel(label: string, value: string, since?: Date): Promise<{ seconds: number; dollars: number }>;
  account(): Promise<AccountSummary>;
  /** Whether the provider has a trial lifetime tender must keep extending (boat free trial). */
  isTrial(): Promise<boolean>;
  extend(id: string): Promise<void>;
  /** Interactive Antigravity sign-in, where the provider automates it (boat only today). */
  antigravityStatus?(id: string): Promise<AntigravityStatus>;
  antigravityStart?(id: string): Promise<Record<string, unknown>>;
  antigravityComplete?(id: string, code: string): Promise<Record<string, unknown>>;
}

/** A provider API failure, with whether retrying the same call can succeed later. */
export class ProviderError extends HttpError {
  readonly retryable: boolean;
  /** The provider's HTTP status before 5xx is mapped to 502 for tender's API callers. */
  readonly providerStatus: number;
  /** The provider's error code, such as `machine_not_running` or `no_capacity`. */
  readonly providerCode: string;
  /** A sandbox the failed call may have left behind, for the reaper. */
  sandboxId?: string;

  constructor(status: number, message: string, code: string, retryable: boolean, providerStatus = status) {
    super(status >= 500 ? 502 : status, message, code);
    this.retryable = retryable;
    this.providerStatus = providerStatus;
    this.providerCode = code;
  }
}
