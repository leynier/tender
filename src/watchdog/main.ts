// tender watchdog. Runs on the boat sandbox next to the T3 server and stops the sandbox once no
// agent works and nobody used it for `sleepAfterSecs`. It lives on the machine, so machines finish
// their work and then sleep even when tender is down.
//
// To sleep it "drains": it publishes a manifest of the final orchestration state so tender's proxy
// can keep answering T3 Code truthfully while the machine sleeps. tender captures that state and
// acks; the watchdog stops on its next tick, after its usual checks. Without an ack within the
// grace period (tender down, its capture failed) it stops anyway and the capture stays unconfirmed.
//
// Ported from t3boat's watchdog.mjs (MIT, Pau Kraft), without saved snapshots or Boat's Claude
// credential routing: tender's machines reach Claude and Codex through ccs-remote.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync, writeFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { availableParallelism, homedir } from "node:os";
import { join } from "node:path";
import {
  CPU_BUSY_CORES,
  CPU_HOLD_MS,
  DRAIN_GRACE_MS,
  DUE_SOON_MS,
  MAX_KEEP_AWAKE_MINUTES,
  OVERDUE_MS,
  PERSON_EVENTS,
  RESUMED_GAP_MS,
  STOP_SETTLE_MS,
  TICK_MS,
  UNKNOWN_BUSY_MS,
  WATCHDOG_PORT,
  classifyThreads,
  type ShellThread,
  type Working,
  type WaitingThread,
} from "./logic.ts";
import { applyCodexProvider } from "./codex.ts";

const HOME = homedir();
const DIR = join(HOME, ".tender");
const CONFIG_PATH = join(DIR, "watchdog.json");
// On disk, so it survives watchdog restarts (upgrades); a stop ends it (see BOOT_ID).
const KEEP_AWAKE_PATH = join(DIR, "keep-awake-until");
const DB_PATH = join(HOME, ".t3", "userdata", "statev2.sqlite");
const T3_ORIGIN = "http://127.0.0.1:3773";

interface Config {
  secret: string;
  t3Token: string;
  sleepAfterSecs: number;
  sandbox: string;
  /** How this machine sleeps: `boat` runs the boat CLI; `instabox` calls tender's sleep route. */
  provider?: "boat" | "instabox";
  /** Tender's API base reachable from an InstaBox machine (its NetBird address). */
  controlUrl?: string | null;
  /** This machine's id in tender, for the sleep callback. */
  machineId?: string | null;
  /** ccs-remote for Codex, without /v1; null leaves Codex alone. */
  codexBaseUrl?: string | null;
}
const config = JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as Config;
const log = (...args: unknown[]) => console.log(new Date().toISOString(), ...args);
const CODEX_CONFIG = join(HOME, ".codex", "config.toml");
const CODEX_EVERY_MS = 60_000;
let codexCheckedAt = 0;
/** boat rewrites its own block of Codex's config (on resume, for example): tender's comes back. */
function ensureCodex() {
  codexCheckedAt = Date.now();
  if (config.codexBaseUrl === undefined) return;
  try {
    if (applyCodexProvider(CODEX_CONFIG, config.codexBaseUrl ?? null)) log("Codex provider config applied");
  } catch (e) {
    log("Codex config not applied", (e as Error).message);
  }
}
if (process.argv.includes("--apply-codex")) {
  ensureCodex();
  process.exit(0);
}

/**
 * draining: the manifest is published, waiting for tender's ack or the grace period, or after a
 * failed stop for tender's stop or its own retry.
 */
let phase: "active" | "draining" | "stopping" = "active";
/** Last time anything held the machine up, CPU load included: the idle countdown starts here. */
let lastActivityAt = Date.now();
/** Last time an agent, the user or a keep-awake held it up: CPU load holds it only so long after. */
let lastUsedAt = Date.now();
let working: Working = { threads: 0, subagents: 0, waiting: 0 };
let unknownSince = 0;
// T3 boots after this watchdog: until it first answers it is starting, not failing.
let t3Answered = false;
const unknownBusy = () => unknownSince > 0 && Date.now() - unknownSince < UNKNOWN_BUSY_MS;
const agentsWorking = () => working.threads + working.subagents > 0;
const agentsBusy = () => agentsWorking() || unknownBusy();

async function refreshWorking() {
  try {
    working = await checkWorking();
    unknownSince = 0;
    t3Answered = true;
  } catch (e) {
    working = { threads: 0, subagents: 0, waiting: 0 };
    if (t3Answered) unknownSince ||= Date.now();
    log((e as Error).message);
  }
}

const CPU_COUNT = availableParallelism();
let cpuLoad = 0;
/** "Sleep now" was asked for: CPU load no longer holds the machine up, agents still do. */
let sleepRequested = false;
let cpuPrev = readCpu();
const cpuBusy = () => !sleepRequested && cpuLoad > CPU_BUSY_CORES && Date.now() - lastUsedAt < CPU_HOLD_MS;
const isBusy = () => agentsBusy() || cpuBusy();

function readCpu() {
  const fields = readFileSync("/proc/stat", "utf8").split("\n")[0]!.trim().split(/\s+/).slice(1).map(Number);
  const idle = fields[3]! + (fields[4] ?? 0);
  const total = fields.reduce((a, b) => a + b, 0);
  return { busy: total - idle, total };
}

function sampleCpu() {
  const now = readCpu();
  const total = now.total - cpuPrev.total;
  const usage = total > 0 ? ((now.busy - cpuPrev.busy) / total) * CPU_COUNT : 0;
  cpuPrev = now;
  cpuLoad = cpuLoad * 0.8 + usage * 0.2;
}

interface Manifest {
  sequence: number;
  threads: Record<string, number>;
}
let manifest: Manifest | null = null;
let drainStartedAt = 0;
/** tender acked this drain's capture: the next tick that finds the machine idle stops it. */
let acked = false;
let lastTickAt = Date.now();
let stopRequestedAt = 0;
/** This watchdog's own last stop: within sleepAfterSecs of it tender gets the first try. */
let selfStopAt = 0;
let stopFailed = false;
/** The latest tick found it idle right after a failed stop: tender stops it. */
let sleepBroken = false;
// A stop ends any hold: after a cold resume (new boot) the stored one is void.
const BOOT_ID = readFileSafe("/proc/sys/kernel/random/boot_id").trim();
const [storedUntil, storedBoot] = readFileSafe(KEEP_AWAKE_PATH).split(" ");
let keepAwakeUntil = storedBoot === BOOT_ID ? Number(storedUntil) || 0 : 0;
const keptAwake = () => Date.now() < keepAwakeUntil;

function readFileSafe(path: string) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

/** null: until stopped; 0: off. */
function setKeepAwake(minutes: number | null) {
  keepAwakeUntil = minutes === null ? Infinity : minutes > 0 ? Date.now() + minutes * 60_000 : 0;
  writeFileSync(KEEP_AWAKE_PATH, `${keepAwakeUntil} ${BOOT_ID}`);
}

/** When T3 next starts work on its own, ms since epoch; null for never. tender wakes the machine for it. */
let nextDueAt: number | null = null;
const dueSoon = () => nextDueAt !== null && nextDueAt - Date.now() < DUE_SOON_MS;
let eventCursor: number | null = null;

/** Reads T3's database: sets `nextDueAt`, and says whether a person acted since the last tick. */
function readT3State(): boolean {
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  try {
    const times = (sql: string) => {
      try {
        return (db.prepare(sql).all() as { t: string | number | null }[]).map((r) => (typeof r.t === "string" ? Date.parse(r.t) : Number(r.t)));
      } catch {
        return [];
      }
    };
    const recovering = `FROM orchestration_v2_projection_threads
      WHERE deleted_at IS NULL AND json_extract(payload_json, '$.limitRecovery.autoResume') = 1`;
    const due = [
      ...times(`SELECT next_run_at AS t FROM scheduled_tasks
        WHERE enabled = 1 AND next_run_at IS NOT NULL AND last_run_status <> 'running'`),
      ...times(`SELECT MIN(due_at) AS t FROM scheduled_task_webhook_pending WHERE state = 'pending'`),
      ...times(`SELECT json_extract(payload_json, '$.limitRecovery.resetAt') AS t ${recovering}`),
      ...times(`SELECT json_extract(payload_json, '$.snoozedUntil') AS t ${recovering}`),
    ].filter((t) => Number.isFinite(t) && Date.now() - t < OVERDUE_MS);
    nextDueAt = due.length > 0 ? Math.min(...due) : null;

    if (eventCursor === null) {
      eventCursor = (db.prepare("SELECT MAX(sequence) AS s FROM orchestration_events").get() as { s: number | null } | undefined)?.s ?? 0;
      return false;
    }
    const events = db
      .prepare(
        `SELECT MAX(sequence) AS last, SUM(event_type IN (${PERSON_EVENTS.map(() => "?").join(",")})) AS person
         FROM orchestration_events WHERE sequence > ?`,
      )
      .get(...PERSON_EVENTS, eventCursor) as { last: number | null; person: number | null } | undefined;
    eventCursor = events?.last ?? eventCursor;
    return (events?.person ?? 0) > 0;
  } finally {
    db.close();
  }
}

const SELF_SETTLED = ["auth_refresh", "dynamic_tool_call"];

/**
 * The threads among `waiting` whose run works on beside the prompt: anything T3 counts as
 * background work, less the tools a pending prompt holds up. Unreadable: all of them work.
 */
function workingBesidePrompt(waiting: WaitingThread[], ownWork: (task: { kind: string; childThreadId: string | null }) => boolean): Set<string> {
  if (waiting.length === 0) return new Set();
  try {
    const db = new DatabaseSync(DB_PATH, { readOnly: true });
    try {
      const rows = db
        .prepare(
          `WITH waiting(thread_id, provider_thread_id, run_id, request_id) AS (
             SELECT json_extract(value, '$.id'), json_extract(value, '$.activeProviderThreadId'),
               json_extract(value, '$.activeRunId'), json_extract(value, '$.requestId')
             FROM json_each(?)
           )
           SELECT waiting.thread_id AS threadId, item.type AS kind,
             json_extract(item.payload_json, '$.childThreadId') AS childThreadId
           FROM waiting
           JOIN orchestration_v2_projection_turn_items AS item ON item.thread_id = waiting.thread_id
           LEFT JOIN orchestration_v2_projection_runs AS run ON run.run_id = item.run_id
           WHERE item.type IN ('command_execution', 'dynamic_tool', 'subagent')
             AND item.status IN ('pending', 'running', 'waiting')
             AND run.status IS NOT 'rolled_back'
             AND json_extract(item.payload_json, '$.input.persistent') IS NOT 1
             AND (item.type = 'subagent' OR NOT EXISTS (
               SELECT 1 FROM orchestration_v2_projection_runtime_requests AS request
               JOIN orchestration_v2_projection_nodes AS gate ON gate.node_id = request.node_id
               WHERE request.thread_id = waiting.thread_id AND request.status = 'pending'
                 AND request.kind NOT IN (${SELF_SETTLED.map((k) => `'${k}'`).join(", ")})
                 AND (gate.parent_node_id = item.node_id
                   OR request.provider_turn_id = item.provider_turn_id
                     AND json_extract(request.payload_json, '$.nativeRequestRef.nativeId')
                       = json_extract(item.payload_json, '$.nativeItemRef.nativeId'))
             ))
           UNION ALL
           SELECT waiting.thread_id, json_extract(task.value, '$.kind'),
             json_extract(task.value, '$.childThreadId')
           FROM waiting
           JOIN orchestration_v2_projection_provider_threads AS roster
             ON roster.thread_id = waiting.thread_id
             AND roster.provider_thread_id = COALESCE(waiting.provider_thread_id, roster.provider_thread_id)
           JOIN json_each(roster.payload_json, '$.pendingBackgroundTasks') AS task
           UNION ALL
           SELECT waiting.thread_id, 'run', NULL
           FROM waiting
           LEFT JOIN orchestration_v2_projection_runtime_requests AS request
             ON request.runtime_request_id = waiting.request_id
           LEFT JOIN orchestration_v2_projection_nodes AS gate ON gate.node_id = request.node_id
           WHERE gate.run_id IS NOT waiting.run_id`,
        )
        .all(
          JSON.stringify(
            waiting.map((t) => ({
              id: t.id,
              activeProviderThreadId: t.activeProviderThreadId,
              activeRunId: t.activeRunId,
              requestId: t.pendingRuntimeRequest?.id,
            })),
          ),
        ) as { threadId: string; kind: string; childThreadId: string | null }[];
      return new Set(rows.filter(ownWork).map((r) => r.threadId));
    } finally {
      db.close();
    }
  } catch (e) {
    log("background work unavailable", (e as Error).message);
    return new Set(waiting.map((t) => t.id));
  }
}

async function checkWorking(): Promise<Working> {
  const res = await fetch(`${T3_ORIGIN}/api/orchestration/shell`, {
    headers: { authorization: `Bearer ${config.t3Token}`, "x-t3-orchestration-protocol": "2" },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`shell snapshot: HTTP ${res.status}`);
  const threads = ((await res.json()) as { threads?: ShellThread[] }).threads ?? [];
  return classifyThreads(threads, workingBesidePrompt);
}

/** The orchestration high-water marks T3 itself compares resume cursors against. */
function readManifest(): Manifest {
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  try {
    const global = db
      .prepare(
        `SELECT MAX(sequence) AS s FROM orchestration_events
         WHERE aggregate_kind = 'project' OR (application_event_version = 2 AND aggregate_kind = 'thread')`,
      )
      .get() as { s: number | null } | undefined;
    const rows = db
      .prepare(
        `SELECT stream_id AS id, MAX(sequence) AS s FROM orchestration_events
         WHERE application_event_version = 2 AND aggregate_kind = 'thread' GROUP BY stream_id`,
      )
      .all() as { id: string; s: number }[];
    return { sequence: global?.s ?? 0, threads: Object.fromEntries(rows.map((r) => [r.id, r.s])) };
  } finally {
    db.close();
  }
}

/** Publishes the manifest. Only right after a fresh check found no agent working. */
function drain() {
  try {
    manifest = readManifest();
  } catch (e) {
    log("manifest unavailable", (e as Error).message);
    manifest = null;
  }
  phase = "draining";
  drainStartedAt = Date.now();
  acked = false;
  log("draining", manifest?.sequence);
}

/** Someone uses the machine: it stays up, and CPU load may hold it up again. */
function touch(reason: string) {
  lastUsedAt = Date.now();
  stopFailed = false;
  hold(reason);
}

/** Keeps the machine up and restarts the idle countdown, calling off a sleep in progress. */
function hold(reason: string) {
  sleepRequested = false;
  lastActivityAt = Date.now();
  if (phase !== "active") log(`back to active: ${reason}`);
  phase = "active";
  manifest = null;
  acked = false;
  sleepBroken = false;
}

/** Runs the in-sandbox boat CLI, in a login shell for its PATH and token. */
function boat(args: string[], timeout: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("bash", ["-lc", 'boat "$@" --json', "boat", ...args], { timeout }, (err, stdout, stderr) =>
      err ? reject(new Error(stderr.trim() || stdout.trim() || err.message)) : resolve(stdout),
    );
  });
}

function markStopping(how: string) {
  phase = "stopping";
  stopRequestedAt = Date.now();
  sleepBroken = false;
  log(how);
}

function stopSelf() {
  markStopping(acked ? "stopping sandbox" : "stopping sandbox without tender's ack");
  selfStopAt = stopRequestedAt;
  const started = stopRequestedAt;
  if (config.provider === "instabox" && config.controlUrl && config.machineId) {
    const url = `${config.controlUrl.replace(/\/+$/, "")}/internal/machines/${encodeURIComponent(config.machineId)}/sleep`;
    fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${config.secret}`, "content-type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(STOP_SETTLE_MS),
    })
      .then((res) => {
        if (!res.ok) throw new Error(`tender answered ${res.status}`);
      })
      .catch((e) => {
        log("tender stop failed", (e as Error).message);
        if (phase === "stopping" && stopRequestedAt === started) stopFailedNow();
      });
    return;
  }
  boat(["stop", config.sandbox], STOP_SETTLE_MS).catch((e) => {
    log("boat stop failed", (e as Error).message);
    if (phase === "stopping" && stopRequestedAt === started) stopFailedNow();
  });
}

/** Not use: it drains on with its manifest, and the next idle tick reports its sleep broken. */
function stopFailedNow() {
  stopFailed = true;
  phase = "draining";
}

async function tick() {
  const now = Date.now();
  const drainBefore = drainStartedAt;
  const resumed = now - lastTickAt > RESUMED_GAP_MS;
  if (resumed) {
    setKeepAwake(0);
    touch("resumed");
  }
  lastTickAt = now;
  if (resumed || now - codexCheckedAt >= CODEX_EVERY_MS) ensureCodex();
  if (phase === "stopping") {
    if (now - stopRequestedAt > STOP_SETTLE_MS) stopFailedNow();
    return;
  }

  sampleCpu();
  await refreshWorking();
  if ((phase as string) === "stopping") return;
  let personActed = false;
  try {
    personActed = readT3State();
  } catch (e) {
    log("T3 state unavailable", (e as Error).message);
  }
  if (agentsWorking()) return touch("agent working");
  if (personActed) return touch("used in T3");
  if (keptAwake()) return touch("kept awake");
  if (cpuBusy()) return hold("cpu busy");
  if (dueSoon()) return hold("work due");
  if (unknownBusy()) return;

  const idleMs = now - lastActivityAt;
  if (phase === "active" && idleMs >= config.sleepAfterSecs * 1000) drain();
  else if (phase === "draining" && drainStartedAt === drainBefore && (acked || now - drainStartedAt >= DRAIN_GRACE_MS)) finishDrain();
}

function newEvents() {
  let current: Manifest | null = null;
  try {
    current = readManifest();
  } catch {}
  return manifest !== null && current !== null && current.sequence !== manifest.sequence;
}

function finishDrain() {
  if (newEvents()) return touch("new events");
  sleepBroken = stopFailed && Date.now() - selfStopAt < config.sleepAfterSecs * 1000;
  if (sleepBroken) return;
  stopSelf();
}

function status() {
  return {
    phase,
    busy: isBusy(),
    cpuBusy: !agentsBusy() && cpuBusy(),
    agentsUnknown: unknownBusy(),
    workingThreads: working.threads,
    workingSubagents: working.subagents,
    waitingThreads: working.waiting,
    keepAwakeForever: keepAwakeUntil === Infinity,
    keepAwakeSecs: Number.isFinite(keepAwakeUntil) ? Math.max(0, Math.ceil((keepAwakeUntil - Date.now()) / 1000)) : 0,
    idleSecs: Math.floor((Date.now() - lastActivityAt) / 1000),
    sleepBroken,
    acked,
    sleepAfterSecs: config.sleepAfterSecs,
    nextDueAt,
    workDue: dueSoon(),
    // While draining or stopping, the sequence the machine stops at: tender trusts its capture
    // only when they match.
    manifest: phase === "active" ? null : manifest,
  };
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
      if (body.length > 64_000) req.destroy();
    });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
  const reply = (code: number, value?: unknown) => {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(value === undefined ? "" : JSON.stringify(value));
  };
  if (req.headers.authorization !== `Bearer ${config.secret}`) return reply(401, { error: "unauthorized" });
  try {
    if (req.method === "GET" && req.url === "/status") return reply(200, status());
    if (req.method === "GET" && req.url === "/status?fresh") {
      await refreshWorking();
      return reply(200, status());
    }
    if (req.method === "POST" && req.url === "/activity") {
      // { resumed }: tender just resumed the sandbox, so the stop asked for here is over.
      const { resumed } = JSON.parse((await readBody(req)) || "{}") as { resumed?: boolean };
      if (resumed) {
        setKeepAwake(0);
        touch("resumed");
        return reply(200, status());
      }
      if (phase === "stopping") return reply(409, { error: "stopping", ...status() });
      touch("user activity");
      return reply(200, status());
    }
    if (req.method === "POST" && req.url === "/drain") {
      // "Sleep now". Never mid-turn; it does end a keep-awake.
      await refreshWorking();
      if (agentsBusy()) {
        const error = agentsWorking() ? "an agent is working" : "could not check agents";
        return reply(409, { error, ...status() });
      }
      setKeepAwake(0);
      if (phase === "active") drain();
      sleepRequested = true;
      return reply(200, status());
    }
    if (req.method === "POST" && req.url === "/keep-awake") {
      const { minutes } = JSON.parse((await readBody(req)) || "{}") as { minutes?: number | null };
      if (phase === "stopping") return reply(409, { error: "stopping", ...status() });
      const valid = minutes === null || (Number.isInteger(minutes) && minutes! >= 0 && minutes! <= MAX_KEEP_AWAKE_MINUTES);
      if (!valid) return reply(400, { error: `minutes must be null (until stopped) or 0 to ${MAX_KEEP_AWAKE_MINUTES}` });
      setKeepAwake(minutes ?? null);
      if (minutes !== 0) touch("keep awake");
      return reply(200, status());
    }
    if (req.method === "POST" && req.url === "/sleep-ack") {
      // tender captured this state: no need to wait out the grace period.
      const { sequence } = JSON.parse((await readBody(req)) || "{}") as { sequence?: number };
      if (phase === "draining" && manifest && sequence === manifest.sequence) acked = true;
      return reply(200, status());
    }
    if (req.method === "POST" && req.url === "/overdue-stop") {
      // tender stops a machine whose own stop failed, but only on this fresh check.
      const { failed } = JSON.parse((await readBody(req)) || "{}") as { failed?: boolean };
      if (failed) {
        if (phase === "stopping" && stopRequestedAt !== selfStopAt) stopFailedNow();
        return reply(200, status());
      }
      const notNow = () => reply(409, { error: "not now", ...status() });
      if (!sleepBroken) return notNow();
      await refreshWorking();
      if (!sleepBroken) return notNow();
      let personActed = false;
      try {
        personActed = readT3State();
      } catch {}
      if (personActed) touch("used in T3");
      if (!sleepBroken || isBusy() || dueSoon() || newEvents()) return notNow();
      markStopping("stopping sandbox from tender");
      return reply(200, status());
    }
    reply(404, { error: "not found" });
  } catch (e) {
    reply(400, { error: (e as Error).message });
  }
});

server.listen(WATCHDOG_PORT, "0.0.0.0", () => log(`watchdog on ${WATCHDOG_PORT}, sleep after ${config.sleepAfterSecs}s`));
async function loop() {
  await tick().catch((e) => log("tick failed", (e as Error).message));
  setTimeout(loop, TICK_MS);
}
void loop();
