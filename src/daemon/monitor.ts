import type { Machines } from "./machines.ts";
import type { MachineRow } from "./store.ts";
import type { WatchdogStatus } from "./watchdogclient.ts";
import { isSandboxRunning, isSandboxStopped, isProviderName, ProviderError, type Provider, type ProviderName, type ProviderSandbox } from "./provider.ts";
import { errorMessage, log } from "../shared/log.ts";

const WATCHDOG_POLL_MS = 5_000;
const PROVIDER_POLL_MS = 20_000;
const REAPER_MS = 60_000;
const SCHEDULER_MS = 30_000;
/** Wake this long before T3's next due work, for work that came due while the machine slept. */
const WAKE_AHEAD_MS = 2 * 60_000;
/** boat keeps a stopped disk at least 14 days; machines asleep this long get a short wake. */
const KEEPALIVE_MS = 12 * 24 * 60 * 60_000;
/** Overdue sleep: tender retries the stop of a machine whose own stop failed this often. */
const OVERDUE_RETRY_MS = 2 * 60_000;
/** Reaper gives up telling the user after this long, but keeps trying. */
const REAPER_WARN_MS = 15 * 60_000;
/** A trial machine's lifetime is pushed back when less than this is left. */
const TRIAL_EXTEND_MS = 30 * 60_000;

/**
 * Called when a machine drains: capture what clients need while it sleeps. Resolves true when the
 * capture is complete, which acks the drain so the watchdog stops at once.
 */
export type DrainHandler = (row: MachineRow, manifest: NonNullable<WatchdogStatus["manifest"]>) => Promise<boolean>;

/** Background loops: watchdog status, provider state, the reaper and scheduled wakes. */
export class Monitor {
  private readonly machines: Machines;
  private timers: NodeJS.Timeout[] = [];
  private readonly lastStatus = new Map<string, WatchdogStatus>();
  private readonly draining = new Map<string, number>();
  private readonly overdueAt = new Map<string, number>();
  onDrain: DrainHandler = async () => true;

  constructor(machines: Machines) {
    this.machines = machines;
  }

  status(id: string) {
    return this.lastStatus.get(id) ?? null;
  }

  start() {
    const every = (ms: number, fn: () => Promise<void>) => {
      let running = false;
      const run = async () => {
        if (running) return;
        running = true;
        try {
          await fn();
        } catch (error) {
          log("monitor.error", { error: errorMessage(error) });
        } finally {
          running = false;
        }
      };
      void run();
      this.timers.push(setInterval(run, ms));
    };
    every(WATCHDOG_POLL_MS, () => this.pollWatchdogs());
    every(PROVIDER_POLL_MS, () => this.pollProviders());
    every(REAPER_MS, () => this.reap());
    every(SCHEDULER_MS, () => this.schedule());
  }

  stop() {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }

  private async pollWatchdogs() {
    const rows = this.machines.list().filter((r) => r.state === "running" || r.state === "draining");
    await Promise.all(rows.map((row) => this.pollWatchdog(row)));
  }

  private async pollWatchdog(row: MachineRow) {
    const watchdog = this.machines.watchdog(row);
    if (!watchdog) return;
    let status: WatchdogStatus;
    try {
      status = await watchdog.status();
    } catch {
      this.lastStatus.delete(row.id);
      return;
    }
    this.lastStatus.set(row.id, status);
    this.machines.setNextDue(row, status.nextDueAt);
    if (status.phase === "active") {
      this.draining.delete(row.id);
      if (row.state === "draining") this.machines.markRunning(row);
      return;
    }
    if (status.phase === "stopping") {
      // instabox has no provider credential on the machine: its watchdog announces stopping and
      // tender pauses it here. Boat machines stop themselves with the boat CLI.
      if (row.provider === "instabox" && row.sandboxId && !this.machines.isWaking(row.id)) {
        try {
          if (this.machines.get(row.id).state !== "sleeping") await this.machines.watchdogStop(row.id);
        } catch (error) {
          log("machine.watchdog_stop_failed", { id: row.id, error: errorMessage(error) });
        }
      }
      return;
    }
    if (status.phase === "draining" && status.manifest && !status.acked && !status.sleepBroken) {
      const sequence = status.manifest.sequence;
      if (this.draining.get(row.id) === sequence) return;
      this.draining.set(row.id, sequence);
      log("machine.draining", { id: row.id, name: row.name, sequence });
      let confirmed = false;
      try {
        confirmed = await this.onDrain(row, status.manifest);
      } catch (error) {
        log("machine.capture_failed", { id: row.id, error: errorMessage(error) });
      }
      this.machines.setCapture(this.machines.get(row.id), sequence, confirmed);
      if (confirmed) await watchdog.sleepAck(sequence).catch((e) => log("machine.ack_failed", { id: row.id, error: errorMessage(e) }));
      return;
    }
    if (status.sleepBroken) {
      const last = this.overdueAt.get(row.id) ?? 0;
      if (Date.now() - last < OVERDUE_RETRY_MS || !row.sandboxId) return;
      this.overdueAt.set(row.id, Date.now());
      try {
        await watchdog.overdueStop();
      } catch {
        return; // Not now: someone used it, or a tick stopped it meanwhile.
      }
      log("machine.overdue_stop", { id: row.id, name: row.name });
      try {
        await this.machines.providerFor(row).sleep(row.sandboxId);
      } catch (error) {
        log("machine.overdue_stop_failed", { id: row.id, error: errorMessage(error) });
        await watchdog.overdueStop(true).catch(() => {});
      }
    }
  }

  private async pollProviders() {
    const rows = this.machines.list().filter((r) => r.sandboxId && r.state !== "creating" && r.state !== "deleting");
    if (rows.length === 0) return;
    const byProvider = new Map<ProviderName, MachineRow[]>();
    for (const row of rows) {
      const list = byProvider.get(row.provider) ?? [];
      list.push(row);
      byProvider.set(row.provider, list);
    }
    for (const [name, providerRows] of byProvider) {
      const provider = this.machines.providers.get(name);
      if (!provider) continue;
      let sandboxes: Map<string, ProviderSandbox>;
      let trial = false;
      try {
        sandboxes = new Map((await provider.list()).map((s) => [s.id, s]));
        trial = await provider.isTrial();
      } catch (error) {
        log("monitor.provider_list_failed", { provider: name, error: errorMessage(error) });
        continue;
      }
      for (const row of providerRows) {
        const sandbox = sandboxes.get(row.sandboxId!);
        if (!sandbox) continue;
        // A trial machine would stop at its lifetime's end: pushed back in its last 30 minutes.
        if (trial && isSandboxRunning(sandbox) && sandbox.archiveAfter && Date.parse(sandbox.archiveAfter) - Date.now() < TRIAL_EXTEND_MS) {
          await provider.extend(sandbox.id).catch((e) => log("machine.extend_failed", { id: row.id, error: errorMessage(e) }));
        }
        if (isSandboxStopped(sandbox)) {
          this.lastStatus.delete(row.id);
          this.draining.delete(row.id);
          this.machines.markStopped(row, sandbox);
        } else if (isSandboxRunning(sandbox) && row.state === "sleeping" && !this.machines.isWaking(row.id)) {
          // Resumed elsewhere (the provider's dashboard, the CLI): it serves again.
          this.machines.markRunning(row);
        }
      }
    }
  }

  /** Deletes queued sandboxes until each provider's own list confirms them gone. */
  private async reap() {
    const queue = this.machines.store.db.prepare("SELECT sandbox_id AS id, provider, reason, since, attempts FROM reaper").all() as {
      id: string;
      provider: string;
      reason: string;
      since: number;
      attempts: number;
    }[];
    if (queue.length === 0) return;
    const providerNames = new Set<ProviderName>();
    for (const item of queue) {
      const provider = isProviderName(item.provider) ? this.machines.providers.get(item.provider) : undefined;
      if (!provider) {
        log("reaper.unknown_provider", { sandboxId: item.id, provider: item.provider });
        continue;
      }
      providerNames.add(provider.name);
      try {
        await provider.delete(item.id);
      } catch (error) {
        this.machines.store.db
          .prepare("UPDATE reaper SET attempts = attempts + 1, last_error = ? WHERE sandbox_id = ?")
          .run(errorMessage(error), item.id);
        if (Date.now() - item.since > REAPER_WARN_MS) log("reaper.stuck", { sandboxId: item.id, reason: item.reason, error: errorMessage(error) });
      }
    }
    // Confirmed only by the provider's list and its answer for that sandbox, never by a delete's
    // answer alone: a list read from another account has none of tender's sandboxes.
    const present = new Map<ProviderName, Set<string>>();
    for (const name of providerNames) {
      const provider = this.machines.providers.get(name) as Provider;
      try {
        present.set(name, new Set((await provider.list()).filter((s) => s.rawState !== "cancelled" && s.rawState !== "deleted").map((s) => s.id)));
      } catch (error) {
        log("reaper.list_failed", { provider: name, error: errorMessage(error) });
      }
    }
    for (const item of queue) {
      const gone = present.get(item.provider as ProviderName);
      if (gone && !gone.has(item.id) && (await this.isGone(item.provider as ProviderName, item.id))) {
        this.machines.store.db.prepare("DELETE FROM reaper WHERE sandbox_id = ?").run(item.id);
        log("reaper.deleted", { sandboxId: item.id, reason: item.reason });
      }
    }
  }

  private async isGone(name: ProviderName, id: string): Promise<boolean> {
    try {
      const sandbox = await this.machines.providers.get(name)!.get(id);
      return sandbox.rawState === "cancelled" || sandbox.rawState === "deleted";
    } catch (error) {
      if (error instanceof ProviderError && (error.providerStatus === 404 || error.providerCode === "not_found")) return true;
      log("reaper.check_failed", { provider: name, sandboxId: id, error: errorMessage(error) });
      return false;
    }
  }

  /** Wakes sleeping machines ahead of T3's scheduled work, and before boat could drop their disk. */
  private async schedule() {
    const now = Date.now();
    for (const row of this.machines.list()) {
      if (row.state !== "sleeping" || this.machines.wakeRefusal(row)) continue;
      // Work that came due after the machine went to sleep; what came due while it ran had its chance.
      if (row.nextDueAt !== null && row.lastSleepAt !== null && row.nextDueAt > row.lastSleepAt && row.nextDueAt - WAKE_AHEAD_MS <= now) {
        void this.machines.wake(row.id, "scheduled work").catch(() => {});
        continue;
      }
      if (row.lastSleepAt !== null && now - row.lastSleepAt > KEEPALIVE_MS) {
        void this.machines.wake(row.id, "disk keep-alive").catch(() => {});
      }
    }
  }
}
