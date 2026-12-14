// Work slower than an MCP client waits for a tool call (about a minute). The tool answers within
// its own wait and hands back a job: an MCP task (tasks/get) for clients with the tasks extension,
// or a job id that wait_for_job collects for the others.

export type Outcome = { ok: true; value: unknown } | { ok: false; error: unknown };

export interface JobState {
  createdAt: number;
  updatedAt: number;
  outcome?: Outcome;
}

interface Job extends JobState {
  settled: Promise<void>;
}

/** How long a finished job stays readable: a client may come back to it after a restart. */
export const JOB_KEEP_MS = 60 * 60_000;

export class Jobs {
  private readonly jobs = new Map<string, Job>();
  private readonly keepMs: number;
  private next = 1;

  constructor(keepMs = JOB_KEEP_MS) {
    this.keepMs = keepMs;
  }

  start(work: () => unknown): string {
    this.sweep();
    const id = `job-${Date.now().toString(36)}-${this.next++}`;
    const now = Date.now();
    const job: Job = { createdAt: now, updatedAt: now, settled: Promise.resolve() };
    job.settled = Promise.resolve()
      .then(work)
      .then(
        (value) => void (job.outcome = { ok: true, value }),
        (error) => void (job.outcome = { ok: false, error }),
      )
      .finally(() => (job.updatedAt = Date.now()));
    this.jobs.set(id, job);
    return id;
  }

  /** The job's state now, or undefined when the id is unknown or expired. */
  get(id: string): JobState | undefined {
    const job = this.jobs.get(id);
    return job && { createdAt: job.createdAt, updatedAt: job.updatedAt, outcome: job.outcome };
  }

  /** The job's outcome once it finishes within ms, or undefined while it runs. */
  async wait(id: string, ms: number): Promise<Outcome | undefined> {
    const job = this.jobs.get(id);
    if (!job) throw new Error(`no job ${id}: it is unknown, or it finished over an hour ago`);
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([job.settled, new Promise((resolve) => (timer = setTimeout(resolve, ms)))]);
    clearTimeout(timer);
    return job.outcome;
  }

  private sweep() {
    const now = Date.now();
    for (const [id, job] of this.jobs) if (job.outcome && now - job.updatedAt > this.keepMs) this.jobs.delete(id);
  }
}
