// The capture taken as a machine drains for sleep: one unfiltered shell snapshot, and the chats,
// most recent first, in the encoding T3 Code last asked for. 12 s for all of it: the watchdog
// stops without an ack after its grace period. A chat that did not make it wakes the machine
// when opened.

import type { MachineRuntime } from "./runtime.ts";
import type { MachineRow } from "../store.ts";
import { flagsQuery, plan, type ThreadFlags } from "./threads.ts";
import { errorMessage, log } from "../../shared/log.ts";
import { t3Call, t3SubscribeUntil } from "../../shared/t3rpc.ts";
import { BASE_CONFIG_KEY, sanitizeServerConfig } from "./cache.ts";

const CAPTURE_BUDGET_MS = 12_000;
const PARALLEL = 4;
/** The encoding current desktop clients ask for when none was seen yet. */
const DEFAULT_FLAGS: ThreadFlags = { deferWork: true, compactTurnItems: true, dedupeBodies: true, compactIds: true };

export async function captureForSleep(m: MachineRuntime, row: MachineRow, manifest: { sequence: number; threads: Record<string, number> }): Promise<boolean> {
  const upstream = m.upstream();
  if (!upstream) return false;
  const deadline = Date.now() + CAPTURE_BUDGET_MS;
  const headers = { authorization: `Bearer ${upstream.token}`, "x-t3-orchestration-protocol": "2" };
  const timeLeft = () => Math.max(500, deadline - Date.now());
  let shell: unknown;
  const baseConfig = refreshBaseConfig(m, upstream, timeLeft());
  try {
    const res = await fetch(`${upstream.url}/api/orchestration/shell`, { headers, signal: AbortSignal.timeout(timeLeft()) });
    if (!res.ok) throw new Error(`shell: HTTP ${res.status}`);
    shell = await res.json();
  } catch (error) {
    log("capture.shell_failed", { id: row.id, error: errorMessage(error) });
    return false;
  }
  const flags = m.cache.data.threadEncoding ?? DEFAULT_FLAGS;
  const wanted = plan(shell, manifest.threads, Date.now());
  const keep = new Set<string>();
  let stored = 0;
  let fetched = 0;
  const queue = [...wanted];
  const worker = async () => {
    for (let item = queue.shift(); item; item = queue.shift()) {
      const file = m.threads.file(item.thread, item.sequence, flags);
      keep.add(file);
      if (m.threads.read(item.thread, item.sequence, flags)) {
        stored++;
        continue;
      }
      if (Date.now() >= deadline) continue;
      try {
        const res = await fetch(`${upstream.url}/api/orchestration/threads/${encodeURIComponent(item.thread)}/bounded?${flagsQuery(flags)}`, {
          headers,
          signal: AbortSignal.timeout(timeLeft()),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        m.threads.write(item.thread, item.sequence, flags, Buffer.from(await res.arrayBuffer()));
        fetched++;
        stored++;
      } catch (error) {
        keep.delete(file);
        log("capture.thread_failed", { id: row.id, thread: item.thread, error: errorMessage(error) });
      }
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, worker));
  m.threads.sweep(keep);
  await refreshProjectConfigs(m, upstream, timeLeft);
  await baseConfig;
  m.cache.data.capture = { at: Date.now(), sequence: manifest.sequence, threads: manifest.threads, shell, flags };
  m.cache.prune();
  m.cache.flush();
  log("capture.done", { id: row.id, sequence: manifest.sequence, chats: stored, fetched, wanted: wanted.length, ms: CAPTURE_BUDGET_MS - (deadline - Date.now()) });
  return true;
}

/** Records the plain server config, so an app of any version connects to the sleeping machine. */
async function refreshBaseConfig(m: MachineRuntime, upstream: { url: string; token: string }, timeoutMs: number) {
  try {
    const snapshot = await t3SubscribeUntil(upstream.url, upstream.token, "subscribeServerConfig", {}, timeoutMs, (item) => (item?.type === "snapshot" ? item : undefined));
    if (!snapshot) throw new Error("no snapshot in time");
    sanitizeServerConfig(snapshot.config);
    m.cache.recordStreamItems("subscribeServerConfig", BASE_CONFIG_KEY, [snapshot], true);
  } catch (error) {
    log("capture.config_failed", { id: m.id, error: errorMessage(error) });
  }
}

/**
 * T3 Code reads each project's t3.json on every chat open, and its editor saves over the file
 * whatever it was shown, so a stale one must never be served: the recorded reads are read again
 * at sleep, in the current epoch.
 */
async function refreshProjectConfigs(m: MachineRuntime, upstream: { url: string; token: string }, timeLeft: () => number) {
  const keys = Object.keys(m.cache.data.unary).filter((key) => key.startsWith("projects.readFile ") && key.includes('"relativePath":"t3.json"'));
  for (const key of keys) {
    if (timeLeft() <= 500) break;
    try {
      const payload = JSON.parse(key.slice("projects.readFile ".length));
      const value = await t3Call(upstream.url, upstream.token, "projects.readFile", payload, timeLeft());
      const answer = m.cache.data.unary[key];
      if (answer) {
        answer.epoch = m.cache.data.epoch;
        answer.value = value;
      }
    } catch (error) {
      delete m.cache.data.unary[key];
      log("capture.project_config_failed", { id: m.id, error: errorMessage(error) });
    }
  }
}
