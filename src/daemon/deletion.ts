// Deleting a machine without losing work. Its Git checkouts are read first: a machine with an agent
// at work, uncommitted changes or commits on no remote is kept. `force` copies that work to tender's
// data directory and deletes; `discard` deletes without looking.

import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Hub } from "./hub.ts";
import type { Machines } from "./machines.ts";
import type { MachineRow } from "./store.ts";
import { HttpError } from "../shared/http.ts";
import { errorMessage, log } from "../shared/log.ts";

/** Work a checkout has that no remote does. */
export interface UnsavedWork {
  path: string;
  /** Files changed or new, and not committed. */
  files: number;
  /** Commits on no remote, over every branch and worktree of the repository. */
  commits: number;
  stashes: number;
}

interface Inspection {
  work: UnsavedWork[];
  /** Checkouts Git could not read. */
  errors: string[];
  archive: { size: number; sha256: string } | null;
}

export interface Deleted {
  ok: true;
  /** The copy of its unsaved work in tender's data directory, or null when there was none. */
  saved: string | null;
  work: UnsavedWork[];
}

/** Below the shortest idle time machines have by default, so none falls asleep while it is read. */
const INSPECT_SECS = 170;
/** Boat returns at most 8 MiB of a command's output; base64 adds a third. */
export const CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;

/** Runs on the machine: `inspect` lists unsaved work, `save` also packs it into ~/.tender/rescue.tar.gz. */
export const INSPECT_SCRIPT = String.raw`
import hashlib, json, os, shutil, subprocess, sys, tarfile, tempfile
save = sys.argv[1] == "save"
home = os.path.expanduser("~")
SKIP = {"node_modules", ".cache", ".tmp"}
REFS = "refs/tender-rescue"

def git(cwd, *args, env=None, ok=(0,), stdout=subprocess.PIPE):
    full = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    full.update({"GIT_TERMINAL_PROMPT": "0", "GIT_OPTIONAL_LOCKS": "0", "LC_ALL": "C"}, **(env or {}))
    r = subprocess.run(["git", "-c", "safe.directory=*", "-c", "core.fsmonitor=false", "-c", "core.quotePath=true", *args], cwd=cwd, env=full, stdout=stdout, stderr=subprocess.PIPE)
    if r.returncode not in ok:
        raise RuntimeError("git " + args[0] + ": " + r.stderr.decode(errors="replace").strip()[-300:])
    return (r.stdout or b"").decode(errors="replace").strip()

def checkouts():
    for root in (home, "/workspace", "/workspaces"):
        for path, dirs, files in os.walk(root):
            depth = path[len(root):].count(os.sep)
            if ".git" in dirs or ".git" in files:
                yield path
            # Tools keep their own clones in hidden folders; T3 Code keeps its worktrees in ~/.t3.
            dirs[:] = [] if depth >= 7 else [d for d in dirs if d != ".git" and d not in SKIP and not (path == home and d.startswith(".") and d != ".t3")]

def head_of(path):
    return git(path, "rev-parse", "--verify", "-q", "HEAD", ok=(0, 1))

def from_superproject(path, head):
    top = git(path, "rev-parse", "--show-superproject-working-tree")
    return bool(top) and git(top, "rev-parse", "-q", "--verify", ":" + os.path.relpath(path, top), ok=(0, 1, 128)) == head

groups, errors = {}, []
for path in checkouts():
    try:
        common = os.path.realpath(git(path, "rev-parse", "--path-format=absolute", "--git-common-dir"))
        head = head_of(path)
        changed = git(path, "status", "--porcelain", "--ignore-submodules=dirty")
        group = groups.setdefault(common, {"paths": [], "heads": set()})
        group["paths"].append((path, len(changed.splitlines())))
        # A submodule's own commit was fetched by its hash, so no remote branch may hold it.
        if head and not from_superproject(path, head):
            group["heads"].add(head)
    except Exception as e:
        errors.append(path + ": " + str(e))

def patch(path, out):
    with tempfile.TemporaryDirectory() as tmp:
        index = os.path.join(tmp, "index")
        real = git(path, "rev-parse", "--path-format=absolute", "--git-path", "index")
        if os.path.exists(real):
            shutil.copy(real, index)
        env = {"GIT_INDEX_FILE": index}
        git(path, "add", "-A", env=env)
        base = head_of(path) or git(path, "hash-object", "-t", "tree", "/dev/null")
        with open(out, "wb") as f:
            git(path, "diff", "--cached", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", "--no-color", base, env=env, stdout=f)
    return base

def bundle(path, heads, stashes, out):
    refs = [(REFS + "/head-" + h[:12], h) for h in heads] + [(REFS + "/stash-" + str(i), s) for i, s in enumerate(stashes)]
    try:
        for name, sha in refs:
            git(path, "update-ref", name, sha)
        git(path, "bundle", "create", out, "--branches", "--glob=" + REFS + "/*", "--not", "--remotes")
    finally:
        for name, _ in refs:
            git(path, "update-ref", "-d", name)

work, manifest = [], []
stage = tempfile.mkdtemp(prefix="tender-rescue-")
try:
    for common, group in sorted(groups.items()):
        # The main checkout first: the repository's commits and stashes are listed under it.
        group["paths"].sort(key=lambda p: (os.path.isfile(os.path.join(p[0], ".git")), p[0]))
        main = group["paths"][0][0]
        try:
            heads = sorted(group["heads"])
            commits = int(git(main, "rev-list", "--count", "--branches", *heads, "--not", "--remotes") or 0)
            stashes = git(main, "stash", "list", "--format=%H").split()
            for i, (path, files) in enumerate(group["paths"]):
                own = {"path": os.path.relpath(path, home) if path.startswith(home + os.sep) else path, "files": files, "commits": commits if i == 0 else 0, "stashes": len(stashes) if i == 0 else 0}
                if not (own["files"] or own["commits"] or own["stashes"]):
                    continue
                work.append(own)
                if not save:
                    continue
                name = own["path"].strip("/").replace("/", "__")
                entry = dict(own, remote=git(path, "config", "--get", "remote.origin.url", ok=(0, 1)).split("@")[-1])
                if own["files"]:
                    entry["patch"] = name + ".patch"
                    entry["base"] = patch(path, os.path.join(stage, entry["patch"]))
                if own["commits"] or own["stashes"]:
                    entry["bundle"] = name + ".bundle"
                    bundle(path, heads, stashes, os.path.join(stage, entry["bundle"]))
                manifest.append(entry)
        except Exception as e:
            errors.append(main + ": " + str(e))
    archive = None
    if save and work and not errors:
        with open(os.path.join(stage, "manifest.json"), "w") as f:
            json.dump(manifest, f, indent=2)
        target = os.path.join(home, ".tender", "rescue.tar.gz")
        os.makedirs(os.path.dirname(target), exist_ok=True)
        with os.fdopen(os.open(target, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "wb") as f:
            with tarfile.open(fileobj=f, mode="w:gz") as tar:
                for item in sorted(os.listdir(stage)):
                    tar.add(os.path.join(stage, item), arcname=item)
        digest = hashlib.sha256()
        with open(target, "rb") as f:
            for block in iter(lambda: f.read(1 << 20), b""):
                digest.update(block)
        archive = {"size": os.path.getsize(target), "sha256": digest.hexdigest()}
finally:
    shutil.rmtree(stage, ignore_errors=True)
print(json.dumps({"work": work, "errors": errors, "archive": archive}))
`;

const inspectCommand = (mode: "inspect" | "save") => `python3 - ${mode} <<'TENDER_PY'\n${INSPECT_SCRIPT}\nTENDER_PY`;

const count = (n: number, one: string, many = `${one}s`) => (n === 0 ? null : `${n} ${n === 1 ? one : many}`);

/** `educup-os (3 changed files, 1 unpushed commit)`, for the first few checkouts. */
export function describeWork(work: UnsavedWork[], limit = 8): string {
  const shown = work
    .slice(0, limit)
    .map((w) => `${w.path} (${[count(w.files, "changed file"), count(w.commits, "unpushed commit"), count(w.stashes, "stash", "stashes")].filter(Boolean).join(", ")})`);
  return shown.join("; ") + (work.length > limit ? `; and ${work.length - limit} more` : "");
}

export interface DeleteOptions {
  /** Delete although an agent works or work is unsaved, once that work is copied to tender. */
  force?: boolean;
  /** Delete without checking or copying anything. */
  discard?: boolean;
}

export async function deleteMachine(deps: { machines: Machines; hub: Pick<Hub, "unlink"> }, idOrName: string, opts: DeleteOptions = {}): Promise<Deleted> {
  const { machines, hub } = deps;
  let row = machines.get(idOrName);
  let saved: string | null = null;
  let work: UnsavedWork[] = [];
  // One that never finished provisioning holds no work.
  if (!opts.discard && row.sandboxId && row.upstreamUrl) {
    try {
      // The plan's reserve does not count: this takes a minute, and deleting saves more.
      if (row.state !== "running") row = await machines.wake(row.id, "check for unsaved work before deleting", { essential: true });
    } catch (error) {
      throw new HttpError(409, `${row.name} was not deleted: it could not be woken to check for unsaved work (${errorMessage(error)}). discard deletes it without checking`, "unchecked");
    }
    if (!opts.force) await refuseIfWorking(machines, row);
    const found = await inspect(machines, row, opts.force ? "save" : "inspect");
    work = found.work;
    if (found.errors.length > 0) {
      throw new HttpError(409, `${row.name} was not deleted: some checkouts could not be checked (${found.errors.slice(0, 3).join("; ")}). discard deletes it without checking`, "unchecked");
    }
    if (work.length > 0 && !opts.force) {
      throw new HttpError(409, `${row.name} was not deleted: it has work that is on no remote: ${describeWork(work)}. Push it, or use force to keep a copy in tender and delete`, "unsaved_work");
    }
    if (found.archive) saved = await download(machines, row, found.archive);
    // An agent may have started while the checkouts were read.
    if (!opts.force) await refuseIfWorking(machines, row);
  }
  await hub.unlink(row);
  await machines.remove(row.id);
  log("machine.delete_checked", { id: row.id, name: row.name, force: opts.force === true, discard: opts.discard === true, unsaved: work.length, saved });
  return { ok: true, saved, work };
}

async function refuseIfWorking(machines: Machines, row: MachineRow) {
  let status;
  try {
    status = await machines.watchdog(row)!.status(true);
  } catch (error) {
    throw new HttpError(409, `${row.name} was not deleted: its agents could not be checked (${errorMessage(error)}). discard deletes it without checking`, "unchecked");
  }
  if (status.workingThreads + status.workingSubagents > 0 || status.agentsUnknown) {
    throw new HttpError(409, `${row.name} was not deleted: an agent is working on it. Wait for it, or use force to keep a copy of its changes in tender and delete`, "busy");
  }
}

/** Restarts the machine's idle countdown, so it does not sleep under the next command. */
const stayUp = (machines: Machines, row: MachineRow) => machines.watchdog(row)?.activity().catch(() => {});

async function inspect(machines: Machines, row: MachineRow, mode: "inspect" | "save"): Promise<Inspection> {
  await stayUp(machines, row);
  try {
    const result = await machines.providerFor(row).exec(row.sandboxId!, inspectCommand(mode), { timeoutSecs: INSPECT_SECS });
    if (result.timedOut || result.exitCode !== 0) throw new Error(result.timedOut ? "it took too long" : result.stderr.trim().slice(-400) || `exit ${result.exitCode}`);
    return JSON.parse(result.stdout.trim().split("\n").pop() ?? "") as Inspection;
  } catch (error) {
    throw new HttpError(409, `${row.name} was not deleted: its checkouts could not be ${mode === "save" ? "copied" : "checked"} (${errorMessage(error)}). discard deletes it without checking`, "unchecked");
  }
}

/** Copies the packed work into tender's data directory, checked against its size and hash. */
async function download(machines: Machines, row: MachineRow, archive: { size: number; sha256: string }): Promise<string> {
  const refuse = (why: string) => new HttpError(409, `${row.name} was not deleted: the copy of its work ${why}. discard deletes it without a copy`, "unchecked");
  if (archive.size > MAX_ARCHIVE_BYTES) throw refuse(`is ${Math.round(archive.size / 1024 / 1024)} MB, too large to keep`);
  const parts: Buffer[] = [];
  try {
    for (let offset = 0; offset < archive.size; offset += CHUNK_BYTES) {
      await stayUp(machines, row);
      const result = await machines.providerFor(row).exec(
        row.sandboxId!,
        `tail -c +${offset + 1} "$HOME/.tender/rescue.tar.gz" | head -c ${CHUNK_BYTES} | base64 -w0`,
        { timeoutSecs: 120 },
      );
      if (result.exitCode !== 0) throw new Error(result.stderr.trim().slice(-300) || `exit ${result.exitCode}`);
      parts.push(Buffer.from(result.stdout.trim(), "base64"));
    }
  } catch (error) {
    throw refuse(`could not be downloaded (${errorMessage(error)})`);
  }
  const data = Buffer.concat(parts);
  if (data.length !== archive.size || createHash("sha256").update(data).digest("hex") !== archive.sha256) throw refuse("arrived damaged");
  const dir = join(machines.config.dataDir, "rescue");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${row.name}-${new Date().toISOString().replace(/[:.]/g, "-")}.tar.gz`);
  writeFileSync(file, data, { mode: 0o600, flag: "wx" });
  return file;
}
