// boat keeps a stopped sandbox's disk for 14 days, and may delete it after that; saving it for
// longer needs a paid saved snapshot. A resume starts the 14 days again, so tender wakes each boat
// machine that has slept close to that long. The watchdog puts it back to sleep once it is idle,
// a few minutes later, and the wake also applies pending updates (T3, CLIs, links, model picker).

import type { MachineRow } from "./store.ts";
import { errorMessage, log } from "../shared/log.ts";

const DAY_MS = 24 * 60 * 60_000;
export const REFRESH_REASON = "refresh: boat keeps a stopped disk 14 days";

/** Boat machines asleep for at least `afterMs`, the longest asleep first. */
export function dueForRefresh(rows: MachineRow[], now: number, afterMs: number): MachineRow[] {
  const since = (row: MachineRow) => row.lastSleepAt ?? row.lastWakeAt ?? row.createdAt;
  return rows
    .filter((row) => row.provider === "boat" && row.state === "sleeping" && now - since(row) >= afterMs)
    .sort((a, b) => since(a) - since(b));
}

interface Wakeable {
  list(): MachineRow[];
  /** Why a machine cannot be woken now (boat is turned off), or null. */
  wakeRefusal(row: MachineRow, opts: { essential: boolean }): string | null;
  wake(idOrName: string, reason: string, opts: { essential: boolean }): Promise<MachineRow>;
}

export class DiskKeeper {
  private readonly machines: Wakeable;
  private readonly afterMs: number;
  private running = false;

  /** `afterDays` 0 turns the refresh off. */
  constructor(machines: Wakeable, afterDays: number) {
    this.machines = machines;
    this.afterMs = afterDays * DAY_MS;
  }

  get enabled() {
    return this.afterMs > 0;
  }

  /** Wakes the due machines one at a time, well inside boat's starts per minute. */
  async sweep(now = Date.now()): Promise<string[]> {
    if (!this.enabled || this.running) return [];
    this.running = true;
    const woken: string[] = [];
    try {
      for (const row of dueForRefresh(this.machines.list(), now, this.afterMs)) {
        if (this.machines.wakeRefusal(row, { essential: true })) continue;
        try {
          await this.machines.wake(row.id, REFRESH_REASON, { essential: true });
          woken.push(row.name);
          log("machine.disk_refreshed", { id: row.id, name: row.name, asleepDays: Math.floor((now - (row.lastSleepAt ?? now)) / DAY_MS) });
        } catch (error) {
          log("machine.disk_refresh_failed", { id: row.id, name: row.name, error: errorMessage(error) });
        }
      }
    } finally {
      this.running = false;
    }
    return woken;
  }
}
