import { describe, expect, it } from "bun:test";
import { Jobs } from "../src/daemon/jobs.ts";

const later = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => (resolve = res));
  return { promise, resolve };
};

describe("Jobs", () => {
  it("answers undefined while the work runs, then its outcome on every read", async () => {
    const jobs = new Jobs();
    const work = later<string>();
    const id = jobs.start(() => work.promise);
    expect(await jobs.wait(id, 5)).toBeUndefined();
    expect(jobs.get(id)?.outcome).toBeUndefined();
    work.resolve("done");
    expect(await jobs.wait(id, 1000)).toEqual({ ok: true, value: "done" });
    expect(jobs.get(id)?.outcome).toEqual({ ok: true, value: "done" });
  });

  it("returns as soon as fast work finishes, and keeps its error", async () => {
    const jobs = new Jobs();
    const id = jobs.start(() => {
      throw new Error("bad name");
    });
    const outcome = await jobs.wait(id, 10_000);
    expect(outcome?.ok).toBe(false);
    expect(outcome && !outcome.ok && (outcome.error as Error).message).toBe("bad name");
  });

  it("forgets finished jobs older than keepMs, never running ones", async () => {
    const jobs = new Jobs(0);
    const running = jobs.start(() => new Promise(() => {}));
    const done = jobs.start(() => "x");
    await jobs.wait(done, 100);
    await new Promise((r) => setTimeout(r, 5));
    jobs.start(() => "y");
    expect(jobs.get(done)).toBeUndefined();
    expect(jobs.get(running)).toBeDefined();
    await expect(jobs.wait(done, 5)).rejects.toThrow(/no job/);
  });
});
