// Work slower than an MCP client waits for a tool call (about a minute): the tool answers within
// its own wait and hands back a job id, and wait_for_job collects the result later.

type Outcome = { ok: true; value: unknown } | { ok: false; error: unknown };

interface Job {
  settled: Promise<void>;
  outcome?: Outcome;
  settledAt?: number;
}

export class Jobs {
  private readonly jobs = new Map<string, Job>();
  private next = 1;

  private readonly keepMs: number;

  /** keepMs: how long a finished job nobody collected stays collectable. */
  constructor(keepMs = 30 * 60_000) {
    this.keepMs = keepMs;
  }

  start(work: () => unknown): string {
    this.sweep();
    const id = `job-${this.next++}`;
    const job: Job = { settled: Promise.resolve() };
    job.settled = Promise.resolve()
      .then(work)
      .then(
        (value) => void (job.outcome = { ok: true, value }),
        (error) => void (job.outcome = { ok: false, error }),
      )
      .finally(() => (job.settledAt = Date.now()));
    this.jobs.set(id, job);
    return id;
  }

  /** The job's outcome once it finishes within ms (handed out once), or undefined while it runs. */
  async wait(id: string, ms: number): Promise<Outcome | undefined> {
    const job = this.jobs.get(id);
    if (!job) throw new Error(`no job ${id}: it finished and was collected, or it is over 30 minutes old`);
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([job.settled, new Promise((resolve) => (timer = setTimeout(resolve, ms)))]);
    clearTimeout(timer);
    if (!job.outcome) return undefined;
    this.jobs.delete(id);
    return job.outcome;
  }

  private sweep() {
    const now = Date.now();
    for (const [id, job] of this.jobs) if (job.settledAt !== undefined && now - job.settledAt > this.keepMs) this.jobs.delete(id);
  }
}
