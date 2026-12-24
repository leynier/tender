// What the proxy knows about a machine's T3 server, kept so it can answer while the machine sleeps.
// Persisted per machine, so a restart of tender does not force a wake.
// Ported from t3boat's proxy/cache.rs (MIT, Pau Kraft).

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isConnectionStream, recordedStream } from "../../policies/classify.ts";
import { errorMessage, log } from "../../shared/log.ts";
import type { ThreadFlags } from "./threads.ts";

type Json = any;

const MAX_STREAM_ITEMS = 500;
const MAX_UNARY = 300;
/** Recordings and stored chats nobody asked for in this long are dropped. */
export const STALE_AFTER_MS = 3 * 24 * 60 * 60_000;

/** The final orchestration state, captured while the watchdog drains the machine for sleep. */
export interface Capture {
  /** When captured (ms). */
  at: number;
  /** The shell cursor of a client that missed nothing. */
  sequence: number;
  /** Per-thread high-water marks: the thread cursor of a client that missed nothing. */
  threads: Record<string, number>;
  /** The HTTP shell snapshot, unfiltered, so it serves every client whatever it left out. */
  shell: Json;
  /** The thread encoding chats were stored in. */
  flags: ThreadFlags | null;
}

interface Replay {
  value: Json[];
  asked: number;
}
interface Answer {
  epoch: number;
  value: Json;
  asked: number;
}

interface CacheData {
  descriptor: Json | null;
  authSession: Json | null;
  capture: Capture | null;
  epoch: number;
  streams: Record<string, Replay>;
  unary: Record<string, Answer>;
  threadEncoding: ThreadFlags | null;
  deferredCommands: Json[];
  voiceStatus: Json | null;
}

const empty = (): CacheData => ({
  descriptor: null,
  authSession: null,
  capture: null,
  epoch: 0,
  streams: {},
  unary: {},
  threadEncoding: null,
  deferredCommands: [],
  voiceStatus: null,
});

export const requestKey = (tag: string, payload: unknown) => `${tag} ${JSON.stringify(payload ?? null)}`;
/** The server config as T3 sends it to an app that asks for nothing special: right for any app. */
export const BASE_CONFIG_KEY = requestKey("subscribeServerConfig", {});
const keyTag = (key: string) => key.split(" ", 1)[0] ?? "";

export class Cache {
  data: CacheData;
  private readonly path: string;
  private saveTimer: NodeJS.Timeout | null = null;
  private disposed = false;

  constructor(dir: string) {
    mkdirSync(dir, { recursive: true });
    this.path = join(dir, "cache.json");
    try {
      this.data = { ...empty(), ...JSON.parse(readFileSync(this.path, "utf8")) };
    } catch {
      this.data = empty();
    }
  }

  /** Debounced: frequent stream updates write at most once a second. */
  save() {
    if (this.saveTimer || this.disposed) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flush();
    }, 1000);
  }

  flush() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (this.disposed) return;
    const tmp = `${this.path}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(this.data));
      renameSync(tmp, this.path);
    } catch (error) {
      // A full disk or a removed machine must not take the daemon down; the next save retries.
      log("cache.save_failed", { path: this.path, error: errorMessage(error) });
    }
  }

  /** The machine is gone: nothing more is written. */
  dispose() {
    this.disposed = true;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
  }

  bumpEpoch() {
    this.data.epoch++;
    this.save();
  }

  /** `first`: the stream's first chunk, which starts a new recording. */
  recordStreamItems(tag: string, key: string, values: Json[], first: boolean) {
    const mode = recordedStream(tag);
    if (!mode) return;
    const now = Date.now();
    if (first) this.data.streams[key] = { value: [], asked: now };
    const entry = this.data.streams[key];
    if (!entry) return; // Dropped as too chatty: no snapshot to add deltas to.
    entry.asked = now;
    switch (mode) {
      case "latest": {
        const last = values.at(-1);
        if (last !== undefined) entry.value = [last];
        break;
      }
      case "final": {
        // A row collapsed mid-run leaves nothing: part of an output must not replay as all of it.
        const last = values.at(-1);
        if (last && last.running === false) entry.value = [last];
        break;
      }
      case "config":
        for (const v of values) recordConfigEvent(entry.value, v);
        break;
      case "all":
        entry.value.push(...values);
        if (entry.value.length > MAX_STREAM_ITEMS) delete this.data.streams[key];
        break;
    }
    this.save();
  }

  recordUnary(key: string, epoch: number, value: Json) {
    const keys = Object.keys(this.data.unary);
    if (keys.length >= MAX_UNARY && !(key in this.data.unary)) {
      let oldest: string | null = null;
      for (const k of keys) if (oldest === null || this.data.unary[k]!.asked < this.data.unary[oldest]!.asked) oldest = k;
      if (oldest) delete this.data.unary[oldest];
    }
    this.data.unary[key] = { epoch, value, asked: Date.now() };
    this.save();
  }

  stream(key: string): Json[] | null {
    const replay = this.data.streams[key];
    if (!replay || replay.value.length === 0) return null;
    replay.asked = Date.now();
    return structuredClone(replay.value);
  }

  /** A recorded answer that still describes the machine; `anyEpoch` where stale beats waking. */
  unary(key: string, anyEpoch: boolean): Json | undefined {
    const answer = this.data.unary[key];
    if (!answer || (!anyEpoch && answer.epoch !== this.data.epoch)) return undefined;
    answer.asked = Date.now();
    return structuredClone(answer.value);
  }

  /** Drops what no client asked for in STALE_AFTER. Connection streams stay: connecting never wakes. */
  prune() {
    const cutoff = Date.now() - STALE_AFTER_MS;
    for (const [key, r] of Object.entries(this.data.streams)) {
      if (r.asked < cutoff && !isConnectionStream(keyTag(key))) delete this.data.streams[key];
    }
    for (const [key, r] of Object.entries(this.data.unary)) if (r.asked < cutoff) delete this.data.unary[key];
    this.save();
  }

  /** Folds fresh provider statuses (a `server.refreshProviders` result) into the recorded configs. */
  foldProviders(providers: Json) {
    if (!Array.isArray(providers)) return;
    const event = { type: "providerStatuses", payload: { providers } };
    for (const [key, r] of Object.entries(this.data.streams)) if (key.startsWith("subscribeServerConfig ")) recordConfigEvent(r.value, event);
  }

  /** A new T3 version: recorded streams and chats are in the old server's encoding. */
  resetForNewServer() {
    this.data.streams = Object.fromEntries(Object.entries(this.data.streams).filter(([k]) => isConnectionStream(keyTag(k))));
    this.data.unary = {};
    this.data.capture = null;
    this.save();
  }
}

/** Folds a config event into the recording: providers into the snapshot, other events replace theirs. */
export function recordConfigEvent(items: Json[], event: Json) {
  const snapshot = items.find((i) => i?.type === "snapshot");
  const providers = snapshot?.config?.providers;
  const type = event?.type;
  if (type === "snapshot") {
    items.splice(0, items.length, event);
  } else if (type === "providerStatuses") {
    if (providers !== undefined) snapshot.config.providers = event.payload?.providers;
  } else if (type === "providerStatusDeltas") {
    if (providers !== undefined) snapshot.config.providers = applyProviderDeltas(providers, event.payload?.providers);
  } else {
    const i = items.findIndex((x) => x?.type === type);
    if (i >= 0) items[i] = event;
    else items.push(event);
  }
}

/** T3's `applyServerProviderDeltas`: each delta is a whole provider, minus lists equal to the held one's. */
function applyProviderDeltas(held: Json, deltas: Json): Json[] {
  const list: Json[] = Array.isArray(held) ? held : [];
  return (Array.isArray(deltas) ? deltas : []).map((delta: Json) => ({
    ...(list.find((p) => p?.instanceId === delta?.instanceId) ?? {}),
    ...delta,
  }));
}

/** T3 Code learns LAN and tailnet routes from `directEndpoints` and would bypass the proxy. */
export function sanitizeServerConfig(config: Json) {
  if (config && typeof config === "object") delete config.directEndpoints;
}

/** A replayed config snapshot carries the current time: the client uses it as clock reference. */
export function refreshServerTime(item: Json) {
  if (item?.config && typeof item.config === "object" && "serverTime" in item.config) item.config.serverTime = new Date().toISOString();
}
