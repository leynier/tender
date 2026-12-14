import { HttpError } from "../shared/http.ts";

export type BoatSize = "small" | "default" | "large" | "xlarge";
export const BOAT_SIZES: readonly BoatSize[] = ["small", "default", "large", "xlarge"];
/** The longest lifetime a free-trial sandbox may have. */
export const TRIAL_TTL_SECS = 2 * 60 * 60;

export interface Sandbox {
  id: string;
  name: string;
  state: string;
  type: BoatSize;
  stoppedAt: string | null;
  dataExpiredAt: string | null;
  createdAt: string | null;
  url: string | null;
  ttlSeconds: number | null;
  archiveAfter: string | null;
  labels?: Record<string, string>;
  /** With `include=cost`: machine time this calendar month (UTC), at list price. */
  cost?: { since: string; seconds: number; dollars: number };
}

export interface Usage {
  seconds: number;
  dollars: number;
  running: boolean;
}

export interface BoatLimits {
  accessTier?: string;
  sandboxPlanKey?: string | null;
  sandboxPlanDollars?: number | null;
  wallet?: { balanceDollars?: number } | null;
  planIncluded?: { vmHours: number; vmHoursRemaining: number; periodEnd: string } | null;
  trialComputeCapSeconds?: number | null;
  trialComputeUsedSeconds?: number | null;
}

export interface CommandResult {
  success: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** Sandbox states boat answers while it runs (or is about to). */
const RUNNING = new Set(["ready", "idle", "running"]);
const STOPPED = new Set(["archived"]);
const STARTING = new Set(["init", "provisioning", "provisioned", "cloning"]);

export const isRunning = (s: Sandbox) => RUNNING.has(s.state);
export const isStopped = (s: Sandbox) => STOPPED.has(s.state);
export const isStarting = (s: Sandbox) => STARTING.has(s.state);

export class BoatError extends HttpError {
  readonly retryable: boolean;
  /** boat's own status, before mapping 5xx to 502 for API callers. */
  readonly boatStatus: number;
  constructor(status: number, message: string, code: string, retryable: boolean) {
    super(status >= 500 ? 502 : status, message, code);
    this.retryable = retryable;
    this.boatStatus = status;
  }
}

/** Thin client for boat's REST API. Every call is one HTTP request; callers decide retries. */
export class Boat {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  constructor(apiKey: string, baseUrl = "https://boat.dev/api/v1") {
    this.apiKey = apiKey;
    this.baseUrl = baseUrl;
  }

  private async call<T>(
    method: string,
    path: string,
    body?: unknown,
    opts: { timeoutMs?: number; idempotencyKey?: string; headers?: Record<string, string> } = {},
  ): Promise<T> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.apiKey}`, ...opts.headers };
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
      throw new BoatError(502, `boat unreachable: ${error instanceof Error ? error.message : error}`, "boat_unreachable", true);
    }
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      // Non-JSON error pages are reported by status below.
    }
    if (!res.ok || json.ok === false) {
      const code = String(json.error ?? json.code ?? `http_${res.status}`);
      const message = String(json.message ?? json.error ?? `boat answered ${res.status}`);
      throw new BoatError(res.status, `boat: ${message}`, code, res.status >= 500 || res.status === 429);
    }
    return json as T;
  }

  /** Every sandbox; `include: "cost"` adds each one's machine time this calendar month. */
  async list(include?: string): Promise<Sandbox[]> {
    const all: Sandbox[] = [];
    let cursor: string | null = null;
    do {
      const page: { sandboxes: Sandbox[]; pageInfo?: { nextCursor: string | null } } = await this.call(
        "GET",
        `/sandboxes?limit=100${include ? `&include=${encodeURIComponent(include)}` : ""}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
      );
      all.push(...page.sandboxes);
      cursor = page.pageInfo?.nextCursor ?? null;
    } while (cursor);
    return all;
  }

  /** Billable machine time of one sandbox in a window: boat's own meter, also after a delete. */
  async usage(id: string, since: Date, until?: Date): Promise<Usage> {
    const query = `since=${encodeURIComponent(since.toISOString())}${until ? `&until=${encodeURIComponent(until.toISOString())}` : ""}`;
    const u = await this.call<Usage>("GET", `/sandboxes/${encodeURIComponent(id)}/usage?${query}`);
    return { seconds: u.seconds, dollars: u.dollars, running: u.running };
  }

  /** Machine time of every sandbox with `label`, deleted ones included, from `since` (default: this month). */
  async usageByLabel(label: string, value: string, since?: Date): Promise<{ seconds: number; dollars: number }> {
    const query = `groupBy=${encodeURIComponent(`label:${label}`)}${since ? `&since=${encodeURIComponent(since.toISOString())}` : ""}`;
    const res = await this.call<{ groups: { value: string | null; seconds: number; dollars: number }[] }>("GET", `/usage?${query}`);
    const group = res.groups.find((g) => g.value === value);
    return { seconds: group?.seconds ?? 0, dollars: group?.dollars ?? 0 };
  }

  /** The account's plan, included hours, wallet and trial allowance. */
  limits(): Promise<BoatLimits> {
    return this.call<BoatLimits>("GET", "/limits");
  }

  async get(id: string): Promise<Sandbox> {
    return (await this.call<{ sandbox: Sandbox }>("GET", `/sandboxes/${encodeURIComponent(id)}`)).sandbox;
  }

  private trialCheckedAt = 0;
  private trial = false;

  /**
   * A free trial refuses sandboxes without auto-stop: there machines run with the trial's longest
   * lifetime, which tender pushes back while they run. Checked at most hourly.
   */
  async isTrial(): Promise<boolean> {
    if (Date.now() - this.trialCheckedAt < 60 * 60_000) return this.trial;
    try {
      const limits = await this.call<{ accessTier?: string }>("GET", "/limits");
      this.trial = limits.accessTier === "trial";
      this.trialCheckedAt = Date.now();
    } catch {
      // Unknown: keep the last answer.
    }
    return this.trial;
  }

  /** Auto-stop off, or the trial's longest lifetime: the machine's watchdog decides when it sleeps. */
  private async lifetime(): Promise<number | null> {
    return (await this.isTrial()) ? TRIAL_TTL_SECS : null;
  }

  async create(opts: { name: string; size: BoatSize; labels?: Record<string, string>; idempotencyKey: string }): Promise<Sandbox> {
    const res = await this.call<{ sandbox: Sandbox }>(
      "POST",
      "/sandboxes",
      { name: opts.name, type: opts.size, ttlSeconds: await this.lifetime(), labels: opts.labels ?? {} },
      { idempotencyKey: opts.idempotencyKey, timeoutMs: 120_000 },
    );
    return res.sandbox;
  }

  /** Resets a trial sandbox's lifetime to the longest. */
  async extend(id: string): Promise<void> {
    await this.call("PATCH", `/sandboxes/${encodeURIComponent(id)}`, { ttlSeconds: TRIAL_TTL_SECS });
  }

  async resume(id: string, opts: { size?: BoatSize } = {}): Promise<Sandbox | null> {
    const body: Record<string, unknown> = { ttlSeconds: await this.lifetime() };
    if (opts.size) body.type = opts.size;
    const res = await this.call<{ sandbox?: Sandbox | null }>("POST", `/sandboxes/${encodeURIComponent(id)}/resume`, body, {
      timeoutMs: 180_000,
    });
    return res.sandbox ?? null;
  }

  async stop(id: string): Promise<void> {
    await this.call("POST", `/sandboxes/${encodeURIComponent(id)}/stop`, {}, { timeoutMs: 120_000 });
  }

  async delete(id: string): Promise<void> {
    try {
      // boat asks for the exact id again before it deletes anything.
      await this.call("DELETE", `/sandboxes/${encodeURIComponent(id)}`, undefined, {
        timeoutMs: 120_000,
        headers: { "x-ascii-confirm-delete": id },
      });
    } catch (error) {
      if (error instanceof BoatError && error.boatStatus === 404) return;
      throw error;
    }
  }

  async exec(id: string, script: string, opts: { timeoutSecs?: number; env?: Record<string, string> } = {}): Promise<CommandResult> {
    const timeoutSeconds = Math.min(600, Math.max(1, opts.timeoutSecs ?? 120));
    return this.call<CommandResult>(
      "POST",
      `/sandboxes/${encodeURIComponent(id)}/commands`,
      { command: "bash -l -s", stdin: script, timeoutSeconds, env: opts.env },
      { timeoutMs: (timeoutSeconds + 60) * 1000 },
    );
  }

  /** Exposes a loopback port on a stable public HTTPS URL. Idempotent. */
  async host(id: string, port: number, title: string): Promise<string> {
    const res = await this.call<{ url?: string }>("POST", `/sandboxes/${encodeURIComponent(id)}/host`, {
      port,
      public: true,
      localhost: true,
      title,
    });
    if (!res.url) throw new BoatError(502, "boat host returned no url", "no_url", true);
    return res.url.replace(/\/+$/, "");
  }

  async writeFile(id: string, path: string, content: string, mode?: string): Promise<void> {
    const params = new URLSearchParams({ path });
    await this.call("PUT", `/sandboxes/${encodeURIComponent(id)}/files?${params}`, { content, ...(mode ? { mode } : {}) });
  }

  /** Antigravity's Google sign-in on a running sandbox: status, start (a Google link), complete (the code). */
  antigravityStatus(id: string): Promise<{ installed: boolean; signedIn: boolean }> {
    return this.call("GET", `/sandboxes/${encodeURIComponent(id)}/ai-sign-in/antigravity`);
  }
  antigravityStart(id: string): Promise<Record<string, unknown>> {
    return this.call("POST", `/sandboxes/${encodeURIComponent(id)}/ai-sign-in/antigravity`, {});
  }
  antigravityComplete(id: string, code: string): Promise<Record<string, unknown>> {
    return this.call("POST", `/sandboxes/${encodeURIComponent(id)}/ai-sign-in/antigravity/complete`, { code });
  }
}
