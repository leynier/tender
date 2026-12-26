import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { deleteMachine, describeWork } from "../src/daemon/deletion.ts";
import type { Machines } from "../src/daemon/machines.ts";

let dir: string;
let home: string;
const env = (extra: Record<string, string> = {}) => ({
  PATH: process.env.PATH!, HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", ...extra,
});
const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", ["-c", "init.defaultBranch=main", "-c", "protocol.file.allow=always", ...args], { cwd, env: env(), encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

/** A machine whose commands run here, with `home` as its home folder. */
function setup(opts: { working?: number; state?: string; wakeError?: string; corrupt?: boolean } = {}) {
  const calls: string[] = [];
  const row = { id: "m1", name: "dev", sandboxId: "sb", upstreamUrl: "u", state: opts.state ?? "running" };
  const machines = {
    config: { dataDir: join(dir, "data") },
    get: () => row,
    wake: async (_id: string, _reason: string, wakeOpts: unknown) => {
      calls.push(`wake ${JSON.stringify(wakeOpts)}`);
      if (opts.wakeError) throw new Error(opts.wakeError);
      return { ...row, state: "running" };
    },
    watchdog: () => ({
      status: async () => ({ workingThreads: opts.working ?? 0, workingSubagents: 0, agentsUnknown: false }),
      activity: async () => ({}),
    }),
    providerFor: () => ({
      exec: async (_id: string, script: string) => {
        const r = spawnSync("bash", ["-s"], { input: script, env: env(), encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
        const stdout = opts.corrupt && script.includes("base64") ? Buffer.from("other").toString("base64") : r.stdout;
        return { success: r.status === 0, exitCode: r.status, stdout, stderr: r.stderr, timedOut: false };
      },
    }),
    remove: async () => void calls.push("remove"),
  } as unknown as Machines;
  const hub = { unlink: async () => void calls.push("unlink") };
  return { calls, del: (o = {}) => deleteMachine({ machines, hub }, "dev", o) };
}

/** A clone of a one-commit repository, in the machine's home. */
function clone(name: string) {
  const origin = join(dir, `${name}-origin`);
  mkdirSync(origin);
  git(origin, "init", "-q");
  writeFileSync(join(origin, "a.txt"), "one\n");
  writeFileSync(join(origin, ".gitignore"), ".env\n");
  git(origin, "add", ".");
  git(origin, "commit", "-qm", "first");
  git(home, "clone", "-q", origin, name);
  return { origin, path: join(home, name) };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tender-delete-"));
  home = join(dir, "home");
  mkdirSync(home);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("deleteMachine", () => {
  it("deletes a machine whose work is all pushed, waking it past the plan to look", async () => {
    const { path } = clone("app");
    writeFileSync(join(path, ".env"), "SECRET=1\n"); // Ignored files do not count.
    const m = setup({ state: "sleeping" });
    expect(await m.del()).toEqual({ ok: true, saved: null, work: [] });
    expect(m.calls).toEqual(['wake {"essential":true}', "unlink", "remove"]);
  });

  it("keeps a machine with an agent at work, or one it cannot check", async () => {
    const busy = setup({ working: 1 });
    await expect(busy.del()).rejects.toMatchObject({ code: "busy" });
    const off = setup({ state: "sleeping", wakeError: "boat is turned off" });
    await expect(off.del({ force: true })).rejects.toMatchObject({ code: "unchecked" });
    mkdirSync(join(home, "broken"));
    writeFileSync(join(home, "broken", ".git"), "gitdir: /nowhere\n");
    const broken = setup();
    await expect(broken.del()).rejects.toMatchObject({ code: "unchecked" });
    expect([...busy.calls, ...broken.calls]).toEqual([]);
    expect(await broken.del({ discard: true })).toMatchObject({ ok: true, saved: null });
  });

  it("names unsaved work and keeps the machine; force copies it so it can be restored", async () => {
    const { origin, path } = clone("app");
    writeFileSync(join(path, "a.txt"), "stashed\n");
    git(path, "stash", "-q");
    git(path, "checkout", "-qb", "feature");
    writeFileSync(join(path, "b.txt"), "committed\n");
    git(path, "add", ".");
    git(path, "commit", "-qm", "local");
    // T3 Code's worktrees live in a hidden folder; this one is detached with a commit of its own.
    const tree = join(home, ".t3", "worktrees", "app", "t1");
    git(path, "worktree", "add", "-q", "--detach", tree, "origin/main");
    writeFileSync(join(tree, "c.txt"), "detached\n");
    git(tree, "add", ".");
    git(tree, "commit", "-qm", "detached");
    const detached = git(tree, "rev-parse", "HEAD");
    writeFileSync(join(tree, "new.bin"), Buffer.from([0, 1, 2, 255]));
    writeFileSync(join(tree, "a.txt"), "edited\n");

    const m = setup();
    await expect(m.del()).rejects.toThrow("2 unpushed commits, 1 stash");
    await expect(m.del()).rejects.toMatchObject({ code: "unsaved_work" });
    expect(m.calls).toEqual([]);

    const out = await m.del({ force: true });
    expect(out.work).toHaveLength(2);
    expect(m.calls).toEqual(["unlink", "remove"]);
    expect(statSync(out.saved!).mode & 0o777).toBe(0o600);
    expect(git(path, "for-each-ref", "refs/tender-rescue")).toBe(""); // Leaves the checkout as it was.
    expect(git(tree, "status", "--porcelain").split("\n")).toHaveLength(2);

    const back = join(dir, "back");
    mkdirSync(back);
    spawnSync("tar", ["-xzf", out.saved!, "-C", back]);
    const manifest = JSON.parse(readFileSync(join(back, "manifest.json"), "utf8")) as { bundle?: string; patch?: string; base?: string }[];
    const fresh = join(dir, "fresh");
    git(dir, "clone", "-q", origin, fresh);
    git(fresh, "fetch", "-q", join(back, manifest.find((e) => e.bundle)!.bundle!), "refs/*:refs/rescued/*");
    expect(git(fresh, "show", "refs/rescued/heads/feature:b.txt")).toBe("committed");
    expect(git(fresh, "show", "refs/rescued/tender-rescue/stash-0:a.txt")).toBe("stashed");
    const edited = manifest.find((e) => e.patch)!;
    expect(edited.base).toBe(detached);
    git(fresh, "checkout", "-q", edited.base!);
    git(fresh, "apply", join(back, edited.patch!));
    expect([...readFileSync(join(fresh, "new.bin"))]).toEqual([0, 1, 2, 255]);
    expect(readFileSync(join(fresh, "a.txt"), "utf8")).toBe("edited\n");
  });

  it("keeps the machine when the copy arrives damaged", async () => {
    const { path } = clone("app");
    writeFileSync(join(path, "a.txt"), "edited\n");
    const m = setup({ corrupt: true });
    await expect(m.del({ force: true })).rejects.toThrow("arrived damaged");
    expect(m.calls).toEqual([]);
    expect(() => readdirSync(join(dir, "data", "rescue"))).toThrow();
  });

  it("does not take a submodule at its recorded commit for unpushed work", async () => {
    const lib = clone("lib");
    const app = clone("app");
    git(app.path, "submodule", "--quiet", "add", lib.origin, "vendor/lib");
    git(app.path, "commit", "-qm", "add lib");
    git(app.path, "push", "-q", "origin", "HEAD:refs/heads/next");
    git(app.path, "fetch", "-q");
    git(join(app.path, "vendor/lib"), "checkout", "-q", "--detach");
    git(join(app.path, "vendor/lib"), "branch", "-qD", "main");
    git(join(app.path, "vendor/lib"), "remote", "remove", "origin"); // As after a fetch by hash: no remote branch has it.
    expect(await setup().del()).toMatchObject({ work: [] });
  });

  it("keeps a repository with no remote and one with no commit yet", async () => {
    for (const name of ["scratch", "empty"]) {
      mkdirSync(join(home, name));
      git(join(home, name), "init", "-q");
      writeFileSync(join(home, name, "x"), "x");
    }
    git(join(home, "scratch"), "add", ".");
    git(join(home, "scratch"), "commit", "-qm", "x");
    await expect(setup().del()).rejects.toThrow("empty (1 changed file); scratch (1 unpushed commit)");
    expect((await setup().del({ force: true })).saved).not.toBeNull();
  });
});

describe("describeWork", () => {
  it("lists the first checkouts and counts the rest", () => {
    const work = Array.from({ length: 3 }, (_, i) => ({ path: `r${i}`, files: 1, commits: 0, stashes: 0 }));
    expect(describeWork(work, 2)).toBe("r0 (1 changed file); r1 (1 changed file); and 1 more");
  });
});
