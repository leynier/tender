import { EventEmitter } from "node:events";
import { join } from "node:path";
import WebSocket from "ws";
import type { Machines } from "../machines.ts";
import type { MachineRow } from "../store.ts";
import { Cache, type Capture } from "./cache.ts";
import { ThreadStore, type ThreadFlags } from "./threads.ts";
import { joinFrame } from "./frames.ts";
import { errorMessage, log } from "../../shared/log.ts";

type Json = any;
export type Power = "running" | "stopped" | "waking" | "unknown" | "missing";

const ACTIVITY_EVERY_MS = 30_000;
const SETTLE_MAX_MS = 10 * 60_000;

/** One machine as its proxy sees it: cache, stored chats, power and wakes. */
export class MachineRuntime extends EventEmitter<{ power: [Power] }> {
  readonly id: string;
  readonly cache: Cache;
  readonly threads: ThreadStore;
  readonly dir: string;
  private readonly machines: Machines;
  private lastActivityPost = 0;
  private powerNow: Power;

  constructor(machines: Machines, row: MachineRow, dataDir: string) {
    super();
    this.setMaxListeners(100);
    this.id = row.id;
    this.machines = machines;
    this.dir = join(dataDir, "machines", row.id);
    this.cache = new Cache(this.dir);
    this.threads = new ThreadStore(this.dir);
    this.powerNow = powerOf(row);
  }

  row(): MachineRow | undefined {
    return this.machines.store.machine(this.id);
  }

  power(): Power {
    return this.powerNow;
  }

  /** Called by the manager on every machine change. */
  update(row: MachineRow | undefined) {
    const next = row ? powerOf(row) : "missing";
    if (next !== this.powerNow) {
      this.powerNow = next;
      this.emit("power", next);
    }
  }

  /** Waits out a wake or a stop in flight, then says how the machine is. */
  async settledPower(): Promise<Power> {
    const deadline = Date.now() + SETTLE_MAX_MS;
    while (this.powerNow === "waking" && Date.now() < deadline) {
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 2000);
        this.once("power", () => {
          clearTimeout(t);
          resolve();
        });
      });
    }
    return this.powerNow;
  }

  upstream(): { url: string; token: string } | null {
    const row = this.row();
    return row?.upstreamUrl && row.upstreamToken ? { url: row.upstreamUrl, token: row.upstreamToken } : null;
  }

  async wakeForRequest(why: string): Promise<void> {
    await this.machines.wake(this.id, why);
  }

  /** Why a request cannot wake this machine now (its provider is turned off), or null. */
  wakeRefusal(): string | null {
    const row = this.row();
    return row ? this.machines.wakeRefusal(row) : null;
  }

  /** The machine did not answer: records it asleep if its provider says it stopped. Never wakes it. */
  async confirmPower(): Promise<Power> {
    await this.machines.confirmPower(this.id);
    return this.settledPower();
  }

  /** A person's request reached the machine: it stays up, and recorded reads may be stale now. */
  userAction() {
    this.cache.bumpEpoch();
    const now = Date.now();
    if (now - this.lastActivityPost < ACTIVITY_EVERY_MS) return;
    this.lastActivityPost = now;
    const row = this.row();
    const watchdog = row ? this.machines.watchdog(row) : null;
    void watchdog?.activity().catch(() => {});
  }

  /** The capture is the truth only if the machine slept the way tender saw it, nothing run since. */
  freshCapture(): Capture | null {
    const row = this.row();
    const capture = this.cache.data.capture;
    if (!row || !capture || row.state !== "sleeping" || !row.captureConfirmed) return null;
    if (row.captureSequence !== capture.sequence) return null;
    if (row.lastWakeAt !== null && row.lastWakeAt > capture.at) return null;
    return capture;
  }

  storedThread(capture: Capture, thread: string, flags: ThreadFlags): Buffer | null {
    const sequence = capture.threads[thread];
    if (sequence === undefined) return null;
    return this.threads.read(thread, sequence, flags);
  }

  /**
   * Sends the thread commands accepted while the machine slept, once, before any socket goes live.
   * The server dedupes them by `commandId`, so a retry after a failure is safe.
   */
  async flushDeferredCommands(): Promise<boolean> {
    const commands = this.cache.data.deferredCommands;
    if (commands.length === 0) return true;
    const upstream = this.upstream();
    if (!upstream) return false;
    try {
      await sendCommands(upstream, commands);
      this.cache.data.deferredCommands = [];
      this.cache.save();
      log("proxy.deferred_sent", { id: this.id, count: commands.length });
      return true;
    } catch (error) {
      log("proxy.deferred_failed", { id: this.id, error: errorMessage(error) });
      return false;
    }
  }
}

function powerOf(row: MachineRow): Power {
  switch (row.state) {
    case "running":
    case "draining":
      return "running";
    case "sleeping":
      return "stopped";
    case "waking":
    case "creating":
      return "waking";
    default:
      return "unknown";
  }
}

/** Opens a short upstream socket and dispatches commands, waiting for each Exit. */
function sendCommands(upstream: { url: string; token: string }, commands: Json[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${upstream.url.replace(/^http/, "ws")}/ws?orchestrationProtocol=2`, {
      headers: { authorization: `Bearer ${upstream.token}` },
    });
    const pending = new Set<string>();
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error("timed out delivering deferred commands"));
    }, 30_000);
    const done = (error?: Error) => {
      clearTimeout(timer);
      ws.close();
      if (error) reject(error);
      else resolve();
    };
    ws.on("open", () => {
      commands.forEach((payload, i) => {
        const id = `tender-deferred-${Date.now()}-${i}`;
        pending.add(id);
        ws.send(JSON.stringify({ _tag: "Request", id, tag: "orchestration.dispatchCommand", payload, headers: [] }));
      });
    });
    const parts: string[] = [];
    ws.on("message", (data) => {
      const text = joinFrame(parts, data.toString());
      if (text === null) return;
      for (const msg of parseMessages(text)) {
        if (msg?._tag === "Exit" && pending.delete(String(msg.requestId))) {
          // A refused command (validation) is reported but does not block the others.
          if (msg.exit?._tag !== "Success") log("proxy.deferred_refused", { cause: JSON.stringify(msg.exit?.cause ?? null).slice(0, 300) });
          if (pending.size === 0) done();
        }
      }
    });
    ws.on("error", (e) => done(e));
    ws.on("close", () => {
      if (pending.size > 0) done(new Error("upstream closed before answering"));
    });
  });
}

/** Effect RPC accepts one message or an array of them per frame. */
export function parseMessages(text: string): Json[] {
  const value = JSON.parse(text);
  return Array.isArray(value) ? value : [value];
}
