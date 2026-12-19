// instabox.sh (https://instabox.sh) as a tender provider. A machine sleeps by pausing (memory and
// processes kept), so a later resume is warm and quick; a size change stops it and starts it again
// at the new size. The watchdog stops a machine through tender's internal sleep route because
// instabox.sh keeps no API credential on the machine.

import { randomUUID } from "node:crypto";
import {
  ProviderError,
  isMachineSize,
  type AccountSummary,
  type CommandResult,
  type MachineSize,
  type Provider,
  type ProviderSandbox,
  type SandboxState,
  type Usage,
} from "./provider.ts";

/** instabox.sh list prices, in dollars per hour. */
const VCPU_DOLLARS_PER_HOUR = 0.004;
const MEM_DOLLARS_PER_GIB_HOUR = 0.00225;

const SIZE_SPECS: Record<MachineSize, { vcpus: number; memMiB: number }> = {
  small: { vcpus: 2, memMiB: 4096 },
  default: { vcpus: 4, memMiB: 8192 },
  large: { vcpus: 8, memMiB: 16384 },
  xlarge: { vcpus: 16, memMiB: 32768 },
};

interface RawMachine {
  id: string;
  name: string;
  state: string;
  operationId?: string | null;
  spec?: { vcpus: number; memMiB: number; persistentDiskGiB?: number };
  runtime?: { ready?: boolean };
  autoSuspendedAt?: string | null;
  updatedAt?: string | null;
  archiveAt?: string | null;
  suspendable?: boolean;
}

interface RawOperation {
  id: string;
  machineId: string;
  type: string;
  state: "queued" | "running" | "succeeded" | "failed";
  error?: { code?: string; message?: string; retryable?: boolean; reason?: string } | null;
}

interface RawExecResult {
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  timedOut?: boolean;
  truncated?: boolean;
}

interface RawMachineUsage {
  runningSeconds?: number;
  vcpuSeconds?: number;
  memGiBSeconds?: number;
}

interface RawOrgMachineUsage extends RawMachineUsage {
  id: string;
  name: string | null;
  metadata?: Record<string, string>;
  deletedAt?: string;
}

interface RawUsage {
  org?: { id: string; name: string; tier: string; kind: string };
  cost?: {
    costUSD?: number;
    allowanceUSD?: number;
    creditRemainingUSD?: number;
    creditsUSD?: number;
    periodEnd?: string;
    overageUSD?: number;
    remainingUSD?: number;
  };
}

const TRANSIENT = new Set(["creating", "starting", "resuming", "stopping", "suspending"]);

function normalizeState(m: RawMachine): SandboxState {
  switch (m.state) {
    case "running":
      return m.runtime?.ready === false ? "starting" : "running";
    case "creating":
    case "starting":
    case "resuming":
      return "starting";
    case "stopping":
    case "suspending":
      return "stopping";
    case "deleting":
      return "deleting";
    case "suspended":
    case "stopped":
    case "deleted":
      return "stopped";
    case "error":
      return "error";
    default:
      return "unknown";
  }
}

function sizeOf(spec: RawMachine["spec"]): MachineSize | undefined {
  if (!spec) return undefined;
  for (const [name, wanted] of Object.entries(SIZE_SPECS) as [MachineSize, { vcpus: number; memMiB: number }][]) {
    if (spec.vcpus === wanted.vcpus && spec.memMiB === wanted.memMiB) return name;
  }
  return undefined;
}

function specEquals(spec: RawMachine["spec"], wanted: { vcpus: number; memMiB: number }): boolean {
  return spec?.vcpus === wanted.vcpus && spec?.memMiB === wanted.memMiB;
}

function normalize(m: RawMachine): ProviderSandbox {
  const state = normalizeState(m);
  return {
    id: m.id,
    name: m.name,
    state,
    rawState: m.state,
    stoppedAt: state === "stopped" ? (m.autoSuspendedAt ?? m.updatedAt ?? null) : null,
    archiveAfter: m.archiveAt ?? null,
    ...(sizeOf(m.spec) ? { size: sizeOf(m.spec)! } : {}),
    paused: m.state === "suspended",
  };
}

function computeDollars(usage: RawMachineUsage): number {
  return (
    ((usage.vcpuSeconds ?? 0) * VCPU_DOLLARS_PER_HOUR + (usage.memGiBSeconds ?? 0) * MEM_DOLLARS_PER_GIB_HOUR) / 3600
  );
}

const monthStart = (now: Date) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));

export class Instabox implements Provider {
  readonly name = "instabox" as const;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly template: string;

  constructor(apiKey: string, baseUrl = "https://api.instabox.sh", template = "agent-browser") {
    this.apiKey = apiKey;
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.template = template;
  }

  private async call<T>(
    method: string,
    path: string,
    body?: unknown,
    opts: { timeoutMs?: number; idempotencyKey?: string; headers?: Record<string, string> } = {},
  ): Promise<T> {
    const headers: Record<string, string> = { "x-api-key": this.apiKey, ...opts.headers };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (opts.idempotencyKey) headers["idempotency-key"] = opts.idempotencyKey;
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(opts.timeoutMs ?? 60_000),
      });
    } catch (error) {
      throw new ProviderError(502, `instabox unreachable: ${error instanceof Error ? error.message : error}`, "instabox_unreachable", true, 502);
    }
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = text.trim() ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      // Non-JSON error pages are reported by status below.
    }
    const envelope = json.error && typeof json.error === "object" ? (json.error as Record<string, unknown>) : null;
    // A streamed/keepalive exec can answer 200 and then fail in the body.
    if (envelope && typeof json.status === "number") throw this.errorFrom(json.status as number, envelope);
    if (!res.ok || envelope) {
      const status = typeof json.status === "number" ? (json.status as number) : res.status;
      if (envelope) throw this.errorFrom(status, envelope);
      throw new ProviderError(status, `instabox: HTTP ${status}`, `http_${status}`, status >= 500 || status === 429, status);
    }
    return json as T;
  }

  private errorFrom(status: number, err: Record<string, unknown>): ProviderError {
    const code = String(err.code ?? err.reason ?? "instabox_error");
    const message = String(err.message ?? err.code ?? `instabox answered ${status}`);
    const retryable = typeof err.retryable === "boolean" ? err.retryable : status >= 500 || status === 429;
    return new ProviderError(status, `instabox: ${message}`, code, retryable, status);
  }

  private async waitOperation(op: RawOperation, timeoutMs = 10 * 60_000): Promise<RawOperation> {
    let current = op;
    const deadline = Date.now() + timeoutMs;
    while (current.state !== "succeeded" && current.state !== "failed") {
      if (Date.now() >= deadline) {
        throw new ProviderError(504, "instabox operation did not finish in time", "instabox_timeout", true, 504);
      }
      current = await this.call<RawOperation>("GET", `/v1/operations/${encodeURIComponent(current.id)}?wait=25s`, undefined, {
        timeoutMs: 35_000,
      });
    }
    if (current.state === "failed") {
      const err = current.error ?? {};
      const code = String(err.code ?? err.reason ?? "operation_failed");
      const retryable = err.retryable === true;
      const error = new ProviderError(502, `instabox: ${String(err.message ?? code)}`, code, retryable, 502);
      if (current.machineId) error.sandboxId = current.machineId;
      throw error;
    }
    return current;
  }

  private async raw(id: string): Promise<RawMachine> {
    return this.call<RawMachine>("GET", `/v1/machines/${encodeURIComponent(id)}`);
  }

  private async waitSettled(id: string, timeoutMs = 10 * 60_000): Promise<RawMachine> {
    const deadline = Date.now() + timeoutMs;
    let delay = 1000;
    for (;;) {
      const m = await this.raw(id);
      if (!TRANSIENT.has(m.state)) return m;
      if (Date.now() >= deadline) throw new ProviderError(504, `instabox machine stayed ${m.state} for too long`, "instabox_timeout", true, 504);
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(delay * 1.5, 5000);
    }
  }

  private key(action: string): string {
    return `tender-${action}-${randomUUID()}`;
  }

  async list(): Promise<ProviderSandbox[]> {
    const all: ProviderSandbox[] = [];
    let cursor: string | null = null;
    do {
      const page: { machines: RawMachine[]; nextCursor?: string | null } = await this.call(
        "GET",
        `/v1/machines?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
      );
      all.push(...(page.machines ?? []).map(normalize));
      cursor = page.nextCursor ?? null;
    } while (cursor);
    return all;
  }

  async get(id: string): Promise<ProviderSandbox> {
    return normalize(await this.raw(id));
  }

  async create(opts: { name: string; size: MachineSize; labels?: Record<string, string>; idempotencyKey: string }) {
    const spec = SIZE_SPECS[opts.size];
    const op = await this.call<RawOperation>(
      "POST",
      "/v1/machines",
      {
        name: opts.name,
        templateId: this.template,
        vcpus: spec.vcpus,
        memMiB: spec.memMiB,
        ...(opts.labels ? { metadata: opts.labels } : {}),
      },
      { idempotencyKey: opts.idempotencyKey, timeoutMs: 120_000 },
    );
    const done = await this.waitOperation(op);
    return { id: done.machineId };
  }

  async resume(id: string, opts?: { size?: MachineSize }): Promise<void> {
    let m = await this.raw(id);
    if (TRANSIENT.has(m.state)) {
      m = await this.waitSettled(id);
    }
    const want = opts?.size ? SIZE_SPECS[opts.size] : null;
    const needSizeChange = want !== null && !specEquals(m.spec, want);
    if (m.state === "running") {
      if (opts?.size && needSizeChange) {
        throw new ProviderError(409, "instabox: stop the machine before resizing it", "not_stopped", false, 409);
      }
      return;
    }
    if (m.state === "suspended") {
      if (!needSizeChange) {
        const op = await this.call<RawOperation>("POST", `/v1/machines/${encodeURIComponent(id)}/resume`, {}, {
          idempotencyKey: this.key("resume"),
          timeoutMs: 120_000,
        });
        await this.waitOperation(op);
        return;
      }
      await this.stop(id);
      m = await this.raw(id);
    }
    if (m.state === "stopped") {
      const body = needSizeChange && want ? { vcpus: want.vcpus, memMiB: want.memMiB } : {};
      const op = await this.call<RawOperation>("POST", `/v1/machines/${encodeURIComponent(id)}/start`, body, {
        idempotencyKey: this.key("start"),
        timeoutMs: 180_000,
      });
      await this.waitOperation(op);
      return;
    }
    throw new ProviderError(409, `instabox: cannot wake a machine in state ${m.state}`, "machine_not_wakeable", false, 409);
  }

  async sleep(id: string): Promise<void> {
    let m = await this.raw(id);
    if (m.state === "suspended" || m.state === "stopped") return;
    if (m.state === "running") {
      if (m.suspendable === false) {
        await this.stop(id);
        return;
      }
      const op = await this.call<RawOperation>("POST", `/v1/machines/${encodeURIComponent(id)}/suspend`, {}, {
        idempotencyKey: this.key("suspend"),
        timeoutMs: 120_000,
      });
      await this.waitOperation(op);
      return;
    }
    if (TRANSIENT.has(m.state)) {
      m = await this.waitSettled(id);
      if (m.state === "running" || m.state === "suspended" || m.state === "stopped") return this.sleep(id);
    }
    throw new ProviderError(409, `instabox: cannot sleep a machine in state ${m.state}`, "machine_not_running", false, 409);
  }

  async stop(id: string): Promise<void> {
    let m = await this.raw(id);
    if (m.state === "stopped") return;
    if (m.state === "suspended") {
      const op = await this.call<RawOperation>(
        "POST",
        `/v1/machines/${encodeURIComponent(id)}/stop`,
        { discardMemory: true },
        { idempotencyKey: this.key("stop"), timeoutMs: 120_000 },
      );
      await this.waitOperation(op);
      return;
    }
    if (m.state === "running") {
      const op = await this.call<RawOperation>("POST", `/v1/machines/${encodeURIComponent(id)}/stop`, {}, {
        idempotencyKey: this.key("stop"),
        timeoutMs: 120_000,
      });
      await this.waitOperation(op);
      return;
    }
    if (TRANSIENT.has(m.state)) {
      m = await this.waitSettled(id);
      if (m.state !== "stopped") return this.stop(id);
      return;
    }
    throw new ProviderError(409, `instabox: cannot stop a machine in state ${m.state}`, "machine_not_running", false, 409);
  }

  async delete(id: string): Promise<void> {
    let op: RawOperation;
    try {
      op = await this.call<RawOperation>("DELETE", `/v1/machines/${encodeURIComponent(id)}`, undefined, {
        timeoutMs: 120_000,
        idempotencyKey: this.key("delete"),
        headers: { "x-confirm-delete": id },
      });
    } catch (error) {
      if (error instanceof ProviderError && (error.providerStatus === 404 || error.providerCode === "not_found")) return;
      throw error;
    }
    try {
      await this.waitOperation(op);
    } catch (error) {
      if (error instanceof ProviderError && (error.providerStatus === 404 || error.providerCode === "not_found")) return;
      throw error;
    }
  }

  async exec(id: string, script: string, opts: { timeoutSecs?: number; env?: Record<string, string> } = {}): Promise<CommandResult> {
    const timeoutSeconds = Math.min(600, Math.max(1, opts.timeoutSecs ?? 120));
    const body: Record<string, unknown> = { cmd: "bash -s", stdin: script, timeoutSeconds };
    if (opts.env) body.envs = opts.env;
    const result = await this.call<RawExecResult>("POST", `/v1/machines/${encodeURIComponent(id)}/exec`, body, {
      timeoutMs: (timeoutSeconds + 60) * 1000,
      headers: { "X-Instabox-Exec-Keepalive": "1" },
    });
    const exitCode = typeof result.exitCode === "number" ? result.exitCode : null;
    const timedOut = result.timedOut === true;
    return {
      success: exitCode === 0 && !timedOut,
      exitCode,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
      timedOut,
    };
  }

  async host(id: string, port: number, title: string): Promise<string> {
    const res = await this.call<{ url?: string }>("POST", `/v1/machines/${encodeURIComponent(id)}/ports`, {
      port,
      name: title,
      access: "public",
    });
    if (!res.url) throw new ProviderError(502, "instabox port publish returned no url", "no_url", true, 502);
    return res.url.replace(/\/+$/, "");
  }

  async usage(id: string, since: Date, until?: Date): Promise<Usage> {
    const params = new URLSearchParams({ from: since.toISOString(), to: (until ?? new Date()).toISOString() });
    try {
      const u = await this.call<RawMachineUsage>("GET", `/v1/machines/${encodeURIComponent(id)}/usage?${params}`);
      return { seconds: Math.round(u.runningSeconds ?? 0), dollars: computeDollars(u), running: false };
    } catch (error) {
      if (error instanceof ProviderError && (error.providerStatus === 404 || error.providerCode === "not_found")) {
        return { seconds: 0, dollars: 0, running: false };
      }
      throw error;
    }
  }

  async usageByLabel(label: string, value: string, since?: Date): Promise<{ seconds: number; dollars: number }> {
    const now = new Date();
    const from = since ?? monthStart(now);
    let seconds = 0;
    let dollars = 0;
    let offset = 0;
    for (;;) {
      const params = new URLSearchParams({
        from: from.toISOString(),
        to: now.toISOString(),
        limit: "100",
        offset: String(offset),
      });
      params.append("metadata", `${label}:${value}`);
      const page = await this.call<{ total: number; machines: RawOrgMachineUsage[] }>("GET", `/v1/usage/machines?${params}`);
      for (const m of page.machines ?? []) {
        seconds += Math.round(m.runningSeconds ?? 0);
        dollars += computeDollars(m);
      }
      offset += page.machines?.length ?? 0;
      if (offset >= page.total || (page.machines?.length ?? 0) === 0) break;
    }
    return { seconds, dollars };
  }

  async account(): Promise<AccountSummary> {
    const usage = await this.call<RawUsage>("GET", "/v1/usage");
    const cost = usage.cost ?? {};
    const tier = usage.org?.tier ?? null;
    return {
      provider: "instabox",
      tier,
      plan: tier,
      planDollars: cost.allowanceUSD ?? null,
      walletDollars: cost.creditsUSD ?? cost.creditRemainingUSD ?? null,
      includedHours: null,
      includedHoursRemaining: null,
      periodEnd: cost.periodEnd ?? null,
      trialHoursRemaining: null,
      monthSpendDollars: cost.costUSD ?? null,
      creditRemainingDollars: cost.creditRemainingUSD ?? null,
    };
  }

  async isTrial(): Promise<boolean> {
    return false;
  }

  async extend(): Promise<void> {}

  /** True when `size` is a size instabox.sh offers. */
  static sizeOfSpec = sizeOf;
  static isSize = isMachineSize;
}
