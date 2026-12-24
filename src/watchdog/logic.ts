// Pure parts of the watchdog, kept apart so tests can drive them with plain inputs.

export const WATCHDOG_PORT = 3774;
export const TICK_MS = 5_000;
/** tender's ack can take a poll, a capture of up to 12 s and the post. */
export const DRAIN_GRACE_MS = 45_000;
/** A tick this late means the VM was frozen: a warm resume after a stop. */
export const RESUMED_GAP_MS = 30_000;
/** Still running this long after asking boat to stop: the stop failed or a fast resume undid it. */
export const STOP_SETTLE_MS = 90_000;
/** T3 not answering counts as working, but only this long, so a broken server cannot bill on. */
export const UNKNOWN_BUSY_MS = 30 * 60_000;
export interface CpuSample {
  /** /proc/stat ticks, all cores: work done, time other machines on the host took from it, and all time. */
  busy: number;
  stolen: number;
  total: number;
  /** CPU time of each of the cloud's own services, in microseconds, and when it was read. */
  services: Record<string, number>;
  atMs: number;
}

/**
 * The cloud's own units in a boat machine's system slice: disk loading, file watching, and a scope
 * for each disk snapshot (`ascii-capture-<id>.scope`), minutes after a wake.
 */
export const isCloudService = (unit: string) => /^(ascii|ariana)-.*\.(service|scope)$/.test(unit);

/** The ticks of /proc/stat's first line. */
export function cpuTicks(stat: string): { busy: number; stolen: number; total: number } {
  // user nice system idle iowait irq softirq steal; guest time is already inside user.
  const fields = stat.split("\n")[0]!.trim().split(/\s+/).slice(1, 9).map(Number);
  const total = fields.reduce((a, b) => a + b, 0);
  const stolen = fields[7] ?? 0;
  return { busy: total - fields[3]! - (fields[4] ?? 0) - stolen, stolen, total };
}

/**
 * Cores in use between two samples, without what the cloud's own services used. A service's time
 * includes what was stolen from it while it ran, so stolen time leaves each one's share in proportion.
 */
export function coresUsed(before: CpuSample, after: CpuSample, cpus: number): number {
  const total = after.total - before.total;
  const elapsedMs = after.atMs - before.atMs;
  if (total <= 0 || elapsedMs <= 0) return 0;
  let cloudUs = 0;
  for (const [unit, usage] of Object.entries(after.services)) {
    // A unit missing before started in between: all its time is from this window.
    cloudUs += Math.max(0, usage - (before.services[unit] ?? 0));
  }
  const busy = after.busy - before.busy;
  const wanted = busy + after.stolen - before.stolen;
  if (wanted <= 0) return 0;
  const ownWanted = Math.max(0, (wanted / total) * cpus - cloudUs / 1000 / elapsedMs);
  return ownWanted * (busy / wanted);
}

/** Counted in cores and smoothed, so a single-threaded build counts on any size. */
export const CPU_BUSY_CORES = 0.5;
/** CPU load holds the machine at most this long after its last use; longer jobs take a keep-awake. */
export const CPU_HOLD_MS = 30 * 60_000;
export const MAX_KEEP_AWAKE_MINUTES = 24 * 60;
/** Work due this soon makes the machine wait for it instead of sleeping and waking again. */
export const DUE_SOON_MS = 5 * 60_000;
/** Overdue this long, due work is not coming (or its time stayed behind in T3's rows). */
export const OVERDUE_MS = 2 * 60_000;

/** Orchestration events only a person causes, from any client. */
export const PERSON_EVENTS = [
  "thread.created",
  "thread.visit-recorded",
  "thread.visited",
  "thread.marked-unread",
  "thread.archived",
  "thread.unarchived",
  "thread.deleted",
  "thread.pinned",
  "thread.unpinned",
  "thread.pin-reordered",
  "thread.snoozed",
  "thread.unsnoozed",
  "thread.tags-updated",
  "thread.runtime-mode-updated",
  "thread.interaction-mode-updated",
  "thread.model-selection-updated",
];

export interface Working {
  threads: number;
  subagents: number;
  waiting: number;
}

export interface PendingRequest {
  id?: string;
  kind?: string;
  blocking?: boolean;
  userOnly?: boolean;
}

export interface BackgroundTask {
  taskId: string;
  kind: string;
  childThreadId?: string | null;
  awaited?: boolean;
}

export interface ShellThread {
  id: string;
  status?: string;
  activeRunId?: string | null;
  activityRunStatus?: string | null;
  activeProviderThreadId?: string | null;
  pendingRuntimeRequest?: PendingRequest | null;
  pendingBackgroundTasks?: BackgroundTask[];
  creationSource?: string;
  delegatedFrom?: unknown;
  lineage?: { relationshipToParent?: string } | null;
}

export type WaitingThread = ShellThread;

const LIVE_STATUSES = new Set(["queued", "preparing", "starting", "running", "waiting"]);
const SELF_SETTLED = ["auth_refresh", "dynamic_tool_call"];

/**
 * The run stopped at a prompt only a person answers: an approval, or a question it can't go on
 * past. It does not hold the machine: nobody should pay while it waits.
 */
export function waitsOnPerson(thread: ShellThread): boolean {
  const request = thread.pendingRuntimeRequest;
  if (request == null || request.blocking === false) return false;
  if (request.kind && SELF_SETTLED.includes(request.kind)) return false;
  if (request.userOnly) return false;
  const delegated = thread.lineage?.relationshipToParent === "subagent" || thread.delegatedFrom != null;
  return !(delegated && request.kind === "user_input");
}

/** A pending request alone is no run: one left after a restart has none. */
export const isRunning = (t: ShellThread) => t.activeRunId != null || t.activityRunStatus != null || LIVE_STATUSES.has(t.status ?? "");

/**
 * Agent runs in flight and background work, but not runs waiting on a person with nothing else
 * running: those count apart. `besidePrompt` reads, for the waiting threads, which still work.
 */
export function classifyThreads(
  threads: ShellThread[],
  besidePrompt: (waiting: ShellThread[], ownWork: (task: { kind: string; childThreadId?: string | null }) => boolean) => Set<string>,
): Working {
  // A subagent T3 runs as its own thread here counts by its own state.
  const here = new Set(threads.filter((t) => t.creationSource !== "provider").map((t) => t.id));
  const ownWork = (task: { kind: string; childThreadId?: string | null }) => !(task.kind === "subagent" && task.childThreadId != null && here.has(task.childThreadId));
  // A watched pull request holds the machine only while its checks run.
  const holds = (task: BackgroundTask) => ownWork(task) && !(task.taskId.startsWith("pull-request-watch:") && task.awaited !== true);
  const waiting = threads.filter((t) => isRunning(t) && waitsOnPerson(t));
  const waitingIds = new Set(waiting.map((t) => t.id));
  const beside = besidePrompt(waiting, ownWork);
  const live = threads.filter(
    (t) => (t.pendingBackgroundTasks ?? []).some(holds) || (isRunning(t) && (!waitingIds.has(t.id) || beside.has(t.id))),
  );
  const subagents = live.filter((t) => t.lineage?.relationshipToParent === "subagent").length;
  return { threads: live.length - subagents, subagents, waiting: waiting.length };
}
