// MCP Events (io.modelcontextprotocol/events, poll and push): what happens to machines, so a client
// reacts when a machine is ready or asleep instead of asking over and over. Occurrences live in
// memory: cursors carry the daemon's boot epoch, and a cursor from an earlier run reads as a gap.

import type { EventEmitter } from "node:events";
import type { MachineRow } from "./store.ts";

/** A JSON-RPC error with the code and data MCP defines for it. */
export class RpcError extends Error {
  readonly code: number;
  readonly data?: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

export const INVALID_PARAMS = -32602;
export const NOT_FOUND = -32023;
export const UNSUPPORTED = -32026;

export interface Occurrence {
  eventId: string;
  name: string;
  timestamp: string;
  data: MachineStateData;
}

export interface MachineStateData {
  machine: string;
  machineId: string;
  state: string;
  previousState: string | null;
  environmentId: string | null;
}

export const MACHINE_STATE_CHANGED = "machine.state_changed";

const STATES = ["creating", "running", "draining", "sleeping", "waking", "error", "deleted"];

const DESCRIPTORS = [
  {
    name: MACHINE_STATE_CHANGED,
    title: "Machine state changed",
    description:
      "Fires when a tender machine changes state: running once it is created or woken (ready for work), sleeping once it is asleep, deleted when it is gone. Filter by machine and by the states you care about.",
    delivery: ["push", "poll"],
    inputSchema: {
      type: "object",
      properties: {
        machine: { type: "string", description: "Only this machine (name or id)" },
        states: { type: "array", items: { type: "string", enum: STATES }, description: "Only these new states" },
      },
      additionalProperties: false,
    },
    payloadSchema: {
      type: "object",
      properties: {
        machine: { type: "string" },
        machineId: { type: "string" },
        state: { type: "string", enum: STATES },
        previousState: { type: ["string", "null"] },
        environmentId: { type: ["string", "null"], description: "The machine's T3 environment, for delegate_task" },
      },
      required: ["machine", "machineId", "state", "previousState", "environmentId"],
    },
  },
];

type Filter = (event: Occurrence) => boolean;

export interface PollRequest {
  name: string;
  arguments?: unknown;
  cursor?: string | null;
  maxAgeMs?: number;
  maxEvents?: number;
}

export const NEXT_POLL_MS = 5_000;

export class EventFeed {
  private readonly events: Occurrence[] = [];
  private readonly listeners = new Set<(event: Occurrence) => void>();
  private readonly epoch = Date.now().toString(36);
  private readonly max: number;
  private seq = 0;
  /** Sequence number of the oldest event dropped from the buffer (0: none dropped). */
  private dropped = 0;

  constructor(max = 500) {
    this.max = max;
  }

  descriptors() {
    return DESCRIPTORS;
  }

  emit(name: string, data: MachineStateData, at = Date.now()) {
    const event: Occurrence = { eventId: `${this.epoch}-${++this.seq}`, name, timestamp: new Date(at).toISOString(), data };
    this.events.push(event);
    if (this.events.length > this.max) this.dropped = seqOf(this.events.shift()!);
    for (const listener of this.listeners) listener(event);
  }

  /** Validates a subscription and returns its filter: NotFound for an unknown event, InvalidParams for bad arguments. */
  filter(name: string, args: unknown): Filter {
    if (!DESCRIPTORS.some((d) => d.name === name)) throw new RpcError(NOT_FOUND, `no event named ${name}`, { kind: "event" });
    const a = (args ?? {}) as { machine?: unknown; states?: unknown };
    if (typeof a !== "object" || Array.isArray(a)) throw new RpcError(INVALID_PARAMS, "arguments must be an object");
    const extra = Object.keys(a).filter((k) => k !== "machine" && k !== "states");
    if (extra.length) throw new RpcError(INVALID_PARAMS, `unknown arguments: ${extra.join(", ")}`);
    if (a.machine !== undefined && typeof a.machine !== "string") throw new RpcError(INVALID_PARAMS, "machine must be a string");
    if (a.states !== undefined && (!Array.isArray(a.states) || a.states.some((s) => !STATES.includes(s as string)))) {
      throw new RpcError(INVALID_PARAMS, `states must be a list of ${STATES.join(", ")}`);
    }
    const machine = a.machine as string | undefined;
    const states = a.states as string[] | undefined;
    return (event) =>
      event.name === name &&
      (machine === undefined || event.data.machine === machine || event.data.machineId === machine) &&
      (states === undefined || states.includes(event.data.state));
  }

  /** The position after every event so far. */
  cursor(): string {
    return `${this.epoch}.${this.seq}`;
  }

  /** The position just after `event`. */
  cursorAfter(event: Occurrence): string {
    return `${this.epoch}.${seqOf(event)}`;
  }

  /**
   * Events after `cursor` (null: none, start from now), not older than maxAgeMs. truncated means
   * events were skipped: the cursor is from an earlier run, fell out of the buffer, or maxAgeMs cut in.
   */
  since(cursor: string | null | undefined, maxAgeMs?: number): { events: Occurrence[]; truncated: boolean } {
    if (cursor === null || cursor === undefined) return { events: [], truncated: false };
    const [epoch, raw] = cursor.split(".");
    const after = Number(raw);
    if (epoch !== this.epoch || !Number.isInteger(after) || after > this.seq) return { events: [], truncated: true };
    let truncated = after < this.dropped;
    let events = this.events.filter((e) => seqOf(e) > after);
    if (maxAgeMs !== undefined) {
      const floor = Date.now() - maxAgeMs;
      const kept = events.filter((e) => Date.parse(e.timestamp) >= floor);
      truncated ||= kept.length < events.length;
      events = kept;
    }
    return { events, truncated };
  }

  poll(req: PollRequest) {
    const filter = this.filter(req.name, req.arguments);
    const max = Math.max(1, Math.min(500, req.maxEvents ?? 100));
    const { events, truncated } = this.since(req.cursor, req.maxAgeMs);
    const matching = events.filter(filter);
    const batch = matching.slice(0, max);
    const hasMore = matching.length > max;
    // The cursor moves past every event read, matching or not, up to the last one returned.
    const cursor = hasMore ? this.cursorAfter(batch.at(-1)!) : this.cursor();
    return { resultType: "complete", events: batch, cursor, truncated, hasMore, nextPollMs: NEXT_POLL_MS };
  }

  subscribe(listener: (event: Occurrence) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

const seqOf = (event: Occurrence) => Number(event.eventId.split("-").pop());

/** Feeds machine state changes into `feed`: one event each time a machine's state differs from the last one seen. */
export function watchMachines(
  feed: EventFeed,
  machines: Pick<EventEmitter<{ changed: [MachineRow]; removed: [string] }>, "on"> & { list(): MachineRow[] },
) {
  const known = new Map<string, { name: string; state: string; environmentId: string | null }>();
  for (const row of machines.list()) known.set(row.id, { name: row.name, state: row.state, environmentId: row.environmentId });
  machines.on("changed", (row) => {
    const before = known.get(row.id);
    known.set(row.id, { name: row.name, state: row.state, environmentId: row.environmentId });
    if (before?.state === row.state) return;
    feed.emit(MACHINE_STATE_CHANGED, {
      machine: row.name,
      machineId: row.id,
      state: row.state,
      previousState: before?.state ?? null,
      environmentId: row.environmentId,
    });
  });
  machines.on("removed", (id) => {
    const before = known.get(id);
    known.delete(id);
    if (!before) return;
    feed.emit(MACHINE_STATE_CHANGED, { machine: before.name, machineId: id, state: "deleted", previousState: before.state, environmentId: before.environmentId });
  });
}
