/** What a machine's watchdog reports (see src/watchdog/main.ts `status()`). */
export interface WatchdogStatus {
  phase: "active" | "draining" | "stopping";
  busy: boolean;
  cpuBusy: boolean;
  agentsUnknown: boolean;
  workingThreads: number;
  workingSubagents: number;
  waitingThreads: number;
  keepAwakeForever: boolean;
  keepAwakeSecs: number;
  idleSecs: number;
  sleepBroken: boolean;
  acked: boolean;
  sleepAfterSecs: number;
  nextDueAt: number | null;
  workDue: boolean;
  manifest: { sequence: number; threads: Record<string, number> } | null;
}

export class WatchdogError extends Error {
  readonly status: number;
  readonly body: Record<string, unknown>;
  constructor(status: number, message: string, body: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

/** Talks to a machine's watchdog through its public provider URL, with the machine's secret. */
export class WatchdogClient {
  private readonly url: string;
  private readonly secret: string;
  constructor(url: string, secret: string) {
    this.url = url.replace(/\/+$/, "");
    this.secret = secret;
  }

  private async call(method: string, path: string, body?: unknown, timeoutMs = 15_000): Promise<WatchdogStatus> {
    let res: Response;
    try {
      res = await fetch(`${this.url}${path}`, {
        method,
        headers: { authorization: `Bearer ${this.secret}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new WatchdogError(0, `watchdog unreachable: ${error instanceof Error ? error.message : error}`);
    }
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {}
    if (!res.ok) throw new WatchdogError(res.status, String(json.error ?? `watchdog answered ${res.status}`), json);
    return json as unknown as WatchdogStatus;
  }

  status(fresh = false) {
    return this.call("GET", fresh ? "/status?fresh" : "/status");
  }
  activity(resumed = false) {
    return this.call("POST", "/activity", { resumed });
  }
  drain() {
    return this.call("POST", "/drain", {}, 30_000);
  }
  keepAwake(minutes: number | null) {
    return this.call("POST", "/keep-awake", { minutes });
  }
  sleepAck(sequence: number) {
    return this.call("POST", "/sleep-ack", { sequence });
  }
  overdueStop(failed = false) {
    return this.call("POST", "/overdue-stop", { failed }, 30_000);
  }
}
