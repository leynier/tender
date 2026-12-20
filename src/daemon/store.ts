import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { ProviderName } from "./provider.ts";

/** Lifecycle of a machine as tender sees it. The provider's own state is read separately. */
export type MachineState =
  | "creating"
  | "running"
  | "draining"
  | "sleeping"
  | "waking"
  | "error"
  | "deleting";

export interface MachineRow {
  id: string;
  name: string;
  provider: ProviderName;
  sandboxId: string | null;
  size: string;
  state: MachineState;
  port: number;
  upstreamUrl: string | null;
  upstreamToken: string | null;
  watchdogUrl: string | null;
  watchdogSecret: string | null;
  environmentId: string | null;
  t3Version: string | null;
  provisionRevision: string | null;
  createdAt: number;
  lastWakeAt: number | null;
  lastSleepAt: number | null;
  nextDueAt: number | null;
  lastError: string | null;
  /** Dollars a day past which the machine's keep-awake holds are dropped; null: no budget. */
  dailyBudget: number | null;
  /** Capture the proxy trusts: the manifest sequence acked before the stop. */
  captureSequence: number | null;
  captureConfirmed: number;
}

const MIGRATIONS: string[] = [
  `CREATE TABLE machines (
     id TEXT PRIMARY KEY,
     name TEXT NOT NULL UNIQUE,
     sandbox_id TEXT,
     size TEXT NOT NULL,
     state TEXT NOT NULL,
     port INTEGER NOT NULL UNIQUE,
     upstream_url TEXT,
     upstream_token TEXT,
     watchdog_url TEXT,
     watchdog_secret TEXT,
     environment_id TEXT,
     t3_version TEXT,
     provision_revision TEXT,
     created_at INTEGER NOT NULL,
     last_wake_at INTEGER,
     last_sleep_at INTEGER,
     next_due_at INTEGER,
     last_error TEXT,
     link_expires_at INTEGER,
     capture_sequence INTEGER,
     capture_confirmed INTEGER NOT NULL DEFAULT 0
   )`,
  `CREATE TABLE client_tokens (
     token_hash TEXT PRIMARY KEY,
     machine_id TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
     label TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     last_used_at INTEGER
   )`,
  `CREATE TABLE pairing_codes (
     code_hash TEXT PRIMARY KEY,
     machine_id TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
     expires_at INTEGER NOT NULL
   )`,
  `CREATE TABLE wakes (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     machine_id TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
     at INTEGER NOT NULL,
     reason TEXT NOT NULL,
     ok INTEGER,
     duration_ms INTEGER
   )`,
  `CREATE INDEX wakes_machine ON wakes(machine_id, at)`,
  `CREATE TABLE reaper (
     sandbox_id TEXT PRIMARY KEY,
     reason TEXT NOT NULL,
     since INTEGER NOT NULL,
     attempts INTEGER NOT NULL DEFAULT 0,
     last_error TEXT
   )`,
  `CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  // One row per T3 server a machine is linked into (the hub and each peer PC).
  `CREATE TABLE links (
     machine_id TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
     target TEXT NOT NULL,
     url TEXT NOT NULL,
     expires_at INTEGER NOT NULL,
     PRIMARY KEY (machine_id, target)
   );
   ALTER TABLE machines DROP COLUMN link_expires_at;`,
  // Tokens the machine issued to linking T3 servers, seen on their way through the proxy.
  `CREATE TABLE link_tokens (
     token_hash TEXT PRIMARY KEY,
     machine_id TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
     created_at INTEGER NOT NULL
   )`,
  // boat's meter per machine and UTC day, refreshed by the cost poll.
  `CREATE TABLE costs (
     machine_id TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
     day TEXT NOT NULL,
     seconds INTEGER NOT NULL,
     dollars REAL NOT NULL,
     PRIMARY KEY (machine_id, day)
   );
   ALTER TABLE machines ADD COLUMN daily_budget REAL;`,
  // Hub projects tender cloned onto a machine, so placement can send work where the code is.
  `CREATE TABLE machine_projects (
     machine_id TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
     hub_project TEXT NOT NULL,
     project_id TEXT NOT NULL,
     name TEXT NOT NULL,
     repository TEXT,
     added_at INTEGER NOT NULL,
     PRIMARY KEY (machine_id, hub_project)
   )`,
  // Which cloud runs each machine, and which provider deletes each queued reaper sandbox.
  `ALTER TABLE machines ADD COLUMN provider TEXT NOT NULL DEFAULT 'boat';
   ALTER TABLE reaper ADD COLUMN provider TEXT NOT NULL DEFAULT 'boat';`,
  // Why a wake failed, shown in the panel's wake log.
  `ALTER TABLE wakes ADD COLUMN error TEXT`,
];

const COLUMNS: Record<keyof MachineRow, string> = {
  id: "id",
  name: "name",
  provider: "provider",
  sandboxId: "sandbox_id",
  size: "size",
  state: "state",
  port: "port",
  upstreamUrl: "upstream_url",
  upstreamToken: "upstream_token",
  watchdogUrl: "watchdog_url",
  watchdogSecret: "watchdog_secret",
  environmentId: "environment_id",
  t3Version: "t3_version",
  provisionRevision: "provision_revision",
  createdAt: "created_at",
  lastWakeAt: "last_wake_at",
  lastSleepAt: "last_sleep_at",
  nextDueAt: "next_due_at",
  lastError: "last_error",
  dailyBudget: "daily_budget",
  captureSequence: "capture_sequence",
  captureConfirmed: "capture_confirmed",
};

const SELECT_MACHINE = `SELECT ${Object.entries(COLUMNS)
  .map(([key, column]) => `${column} AS ${key}`)
  .join(", ")} FROM machines`;

export class Store {
  readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    this.migrate();
  }

  private migrate() {
    this.db.exec("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)");
    const row = this.db.prepare("SELECT version FROM schema_version").get() as { version: number } | undefined;
    let version = row?.version ?? 0;
    if (!row) this.db.prepare("INSERT INTO schema_version (version) VALUES (0)").run();
    for (; version < MIGRATIONS.length; version++) {
      this.db.exec("BEGIN");
      try {
        this.db.exec(MIGRATIONS[version]!);
        this.db.prepare("UPDATE schema_version SET version = ?").run(version + 1);
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    }
  }

  machines(): MachineRow[] {
    return this.db.prepare(`${SELECT_MACHINE} ORDER BY created_at`).all() as unknown as MachineRow[];
  }

  machine(idOrName: string): MachineRow | undefined {
    return this.db.prepare(`${SELECT_MACHINE} WHERE id = ? OR name = ?`).get(idOrName, idOrName) as unknown as
      | MachineRow
      | undefined;
  }

  insertMachine(row: MachineRow) {
    const keys = Object.keys(COLUMNS) as (keyof MachineRow)[];
    this.db
      .prepare(`INSERT INTO machines (${keys.map((k) => COLUMNS[k]).join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`)
      .run(...keys.map((k) => row[k] as SQLInputValue));
  }

  updateMachine(id: string, patch: Partial<Omit<MachineRow, "id">>) {
    const entries = Object.entries(patch) as [keyof MachineRow, SQLInputValue][];
    if (entries.length === 0) return;
    this.db
      .prepare(`UPDATE machines SET ${entries.map(([k]) => `${COLUMNS[k]} = ?`).join(", ")} WHERE id = ?`)
      .run(...entries.map(([, v]) => v), id);
  }

  deleteMachine(id: string) {
    this.db.prepare("DELETE FROM machines WHERE id = ?").run(id);
  }

  usedPorts(): Set<number> {
    return new Set((this.db.prepare("SELECT port FROM machines").all() as { port: number }[]).map((r) => r.port));
  }

  get(key: string): string | undefined {
    return (this.db.prepare("SELECT value FROM kv WHERE key = ?").get(key) as { value: string } | undefined)?.value;
  }

  set(key: string, value: string) {
    this.db.prepare("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  delete(key: string) {
    this.db.prepare("DELETE FROM kv WHERE key = ?").run(key);
  }

  close() {
    this.db.close();
  }
}
