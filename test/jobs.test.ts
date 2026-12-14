import { describe, expect, it } from "vitest";
import { Jobs } from "../src/daemon/jobs.ts";

const later = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
};

describe("Jobs", () => {
  it("answers pending while the work runs, then hands the result out once", async () => {
    const jobs = new Jobs();
    const work = later<string>();
    const id = jobs.start(() => work.promise);
    expect(await jobs.wait(id, 5)).toBeUndefined();
    work.resolve("done");
    expect(await jobs.wait(id, 1000)).toEqual({ ok: true, value: "done" });
    await expect(jobs.wait(id, 5)).rejects.toThrow(/no job/);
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

  it("drops finished jobs nobody collected once they are older than keepMs", async () => {
    const jobs = new Jobs(0);
    const old = jobs.start(() => "x");
    await new Promise((r) => setTimeout(r, 5));
    jobs.start(() => "y");
    await expect(jobs.wait(old, 5)).rejects.toThrow(/no job/);
  });
});
