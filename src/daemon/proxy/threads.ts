// Chats captured at sleep, one file each: named by thread id, thread sequence and snapshot
// encoding. The files are the store; there is no index. Ported from t3boat's proxy/threads.rs.

import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { STALE_AFTER_MS } from "./cache.ts";

type Json = any;

export interface ThreadFlags {
  deferWork: boolean;
  compactTurnItems: boolean;
  dedupeBodies: boolean;
  compactIds: boolean;
}

/** The encoding a socket asks for; `null` when it does not take bounded snapshots. */
export function flagsFromPayload(p: Json): ThreadFlags | null {
  const on = (k: string) => p?.[k] === true;
  if (!on("acceptBoundedSnapshot")) return null;
  return {
    deferWork: on("acceptDeferredWork"),
    compactTurnItems: on("acceptCompactTurnItems"),
    dedupeBodies: on("acceptDedupedBodies"),
    compactIds: on("acceptCompactIds"),
  };
}

export function flagsFromQuery(q: URLSearchParams): ThreadFlags {
  const on = (k: string) => q.get(k) === "1" || q.get(k) === "true";
  return { deferWork: on("deferWork"), compactTurnItems: on("compactTurnItems"), dedupeBodies: on("dedupeBodies"), compactIds: on("compactIds") };
}

const bits = (f: ThreadFlags) => [f.deferWork, f.compactTurnItems, f.dedupeBodies, f.compactIds].map((b) => (b ? 1 : 0));
export const flagsKey = (f: ThreadFlags) => bits(f).join("");
export function flagsQuery(f: ThreadFlags) {
  const [defer, items, bodies, ids] = bits(f);
  return `deferWork=${defer}&compactTurnItems=${items}&dedupeBodies=${bodies}&compactIds=${ids}`;
}

export class ThreadStore {
  private readonly dir: string;
  constructor(machineDir: string) {
    this.dir = join(machineDir, "threads");
    mkdirSync(this.dir, { recursive: true });
  }

  /** Thread ids are hex-encoded so no id can leave the store. */
  file(thread: string, sequence: number, flags: ThreadFlags) {
    return join(this.dir, `${Buffer.from(thread).toString("hex")}.${sequence}.${flagsKey(flags)}.json`);
  }

  read(thread: string, sequence: number, flags: ThreadFlags): Buffer | null {
    try {
      return readFileSync(this.file(thread, sequence, flags));
    } catch {
      return null;
    }
  }

  write(thread: string, sequence: number, flags: ThreadFlags, body: Buffer) {
    writeFileSync(this.file(thread, sequence, flags), body);
  }

  has(path: string) {
    try {
      readFileSync(path, { flag: "r" }).length;
      return true;
    } catch {
      return false;
    }
  }

  /** Deletes every stored chat not in `keep`. */
  sweep(keep: Set<string>) {
    for (const name of readdirSync(this.dir)) {
      const path = join(this.dir, name);
      if (!keep.has(path)) rmSync(path, { force: true });
    }
  }
}

/** A long-settled chat leaves the store: 3 days after it settled. */
export function expired(row: Json, now: number): boolean {
  if (row?.settledOverride !== "settled" || typeof row?.settledAt !== "string") return false;
  const at = Date.parse(row.settledAt);
  return Number.isFinite(at) && now - at > STALE_AFTER_MS;
}

/** The chats of the shell worth storing, newest first, each at its high-water sequence. */
export function plan(shell: Json, sequences: Record<string, number>, now: number): { thread: string; sequence: number }[] {
  const rows: Json[] = (Array.isArray(shell?.threads) ? shell.threads : []).filter((row: Json) => !expired(row, now));
  rows.sort((a, b) => String(b?.updatedAt ?? "").localeCompare(String(a?.updatedAt ?? "")));
  const out: { thread: string; sequence: number }[] = [];
  for (const row of rows) {
    const thread = row?.id;
    if (typeof thread !== "string") continue;
    const sequence = sequences[thread];
    if (sequence === undefined) continue;
    out.push({ thread, sequence });
  }
  return out;
}
