import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { readSecret, type Config } from "./config.ts";
import { machineRevision, packMachineConfig } from "./machineconfig.ts";
import type { MachineRow, MachineState, Store } from "./store.ts";
import { WatchdogClient, WatchdogError, type WatchdogStatus } from "./watchdogclient.ts";
import { HttpError, randomToken } from "../shared/http.ts";
import { errorMessage, log } from "../shared/log.ts";
import { needsT3 } from "../shared/version.ts";
import { T3_VERSION } from "../policies/generated/rpc.ts";
import {
  MACHINE_SIZES,
  ProviderError,
  isMachineSize,
  isProviderName,
  isSandboxRunning,
  isSandboxStopped,
  type MachineSize,
  type Provider,
  type ProviderName,
  type ProviderSandbox,
} from "./provider.ts";

export const T3_PORT = 3773;
export const WATCHDOG_PORT = 3774;
const NAME_PATTERN = /^[a-z][a-z0-9-]{0,29}$/;
/** Names whose HTTPS address tender serves itself: `panel.<domain>` is the web panel. */
export const RESERVED_NAMES = new Set(["panel"]);
const WAIT_RUNNING_MS = 5 * 60_000;
const WAIT_T3_MS = 2 * 60_000;

/** The scripts tender installs on machines; a change re-provisions running machines in place. */
export interface MachineAssets {
  provisionScript: string;
  watchdogBundle: string;
}

export function loadAssets(dir: URL): MachineAssets {
  return {
    provisionScript: readFileSync(new URL("provision.sh", dir), "utf8"),
    watchdogBundle: readFileSync(new URL("watchdog.mjs", dir), "utf8"),
  };
}

export const assetsRevision = (assets: MachineAssets) =>
  createHash("sha256").update(assets.provisionScript).update("\0").update(assets.watchdogBundle).digest("hex").slice(0, 16);

/** A machine as the API shows it: never tokens or secrets. */
export interface MachineView {
  id: string;
  name: string;
  provider: ProviderName;
  state: MachineState;
  size: string;
  port: number;
  sandboxId: string | null;
  environmentId: string | null;
  t3Version: string | null;
  createdAt: string;
  lastWakeAt: string | null;
  lastSleepAt: string | null;
  nextDueAt: string | null;
  lastError: string | null;
  /** Why it last woke (`tender wakes` has the whole log). */
  lastWakeReason: string | null;
  dailyBudget: number | null;
  /** False while its provider is turned off: nothing wakes it. */
  providerEnabled: boolean;
  /** Why nothing can wake it now (its provider is off or its plan is used up), or null. */
  blocked: string | null;
  proxyUrl: string;
  /** The T3 servers it is linked into, with each link's expiry. */
  links: { target: string; url: string; expiresAt: string }[];
  watchdog?: WatchdogStatus | null;
}

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

/** Serializes operations per machine: a wake never races a sleep or a resize of the same machine. */
class KeyedMutex {
  private readonly tails = new Map<string, Promise<unknown>>();
  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => {});
    this.tails.set(key, tail);
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return next;
  }
}

/** Keeps machines from starting once a provider's plan is nearly used up (see costs.ts). */
export interface PlanGuard {
  /** Why the plan allows no new machine time, or null. */
  refusal(name: ProviderName): string | null;
  /** Whether the user accepted extra billing for this plan period. */
  overage(name: ProviderName): boolean;
  setOverage(name: ProviderName, allowed: boolean): void;
}

export interface MachineEvents {
  /** A machine's state or addresses changed; proxies re-read it. */
  changed: [MachineRow];
  removed: [string];
}

export class Machines extends EventEmitter<MachineEvents> {
  private readonly mutex = new KeyedMutex();
  private readonly waking = new Map<string, Promise<MachineRow>>();
  readonly config: Config;
  readonly store: Store;
  readonly providers: Map<ProviderName, Provider>;
  readonly defaultProvider: ProviderName;
  private readonly assets: MachineAssets;
  planGuard: PlanGuard = { refusal: () => null, overage: () => false, setOverage: () => {} };

  constructor(config: Config, store: Store, providers: Map<ProviderName, Provider>, defaultProvider: ProviderName, assets: MachineAssets) {
    super();
    this.config = config;
    this.store = store;
    this.providers = providers;
    this.defaultProvider = defaultProvider;
    this.assets = assets;
  }

  /** Scripts plus the current host machine-config pack. Read on each provision so a regenerated directory applies on the next wake. */
  private get revision() {
    const packed = packMachineConfig(this.config.machineConfigDir);
    return machineRevision(assetsRevision(this.assets), packed?.hash ?? "");
  }

  providerFor(row: MachineRow): Provider {
    const provider = this.providers.get(row.provider);
    if (!provider) throw new HttpError(409, `provider ${row.provider} is not configured`, "provider_not_configured");
    return provider;
  }

  view(row: MachineRow, watchdog?: WatchdogStatus | null): MachineView {
    return {
      id: row.id,
      name: row.name,
      provider: row.provider,
      state: row.state,
      size: row.size,
      port: row.port,
      sandboxId: row.sandboxId,
      environmentId: row.environmentId,
      t3Version: row.t3Version,
      createdAt: new Date(row.createdAt).toISOString(),
      lastWakeAt: iso(row.lastWakeAt),
      lastSleepAt: iso(row.lastSleepAt),
      nextDueAt: iso(row.nextDueAt),
      lastError: row.lastError,
      lastWakeReason:
        (this.store.db.prepare("SELECT reason FROM wakes WHERE machine_id = ? ORDER BY at DESC LIMIT 1").get(row.id) as { reason: string } | undefined)?.reason ?? null,
      dailyBudget: row.dailyBudget,
      providerEnabled: this.providerEnabled(row.provider),
      blocked: this.wakeRefusal(row),
      proxyUrl: `http://${this.config.publicHost}:${row.port}`,
      links: (
        this.store.db.prepare("SELECT target, url, expires_at AS expiresAt FROM links WHERE machine_id = ? ORDER BY target").all(row.id) as {
          target: string;
          url: string;
          expiresAt: number;
        }[]
      ).map((l) => ({ ...l, expiresAt: new Date(l.expiresAt).toISOString() })),
      ...(watchdog === undefined ? {} : { watchdog }),
    };
  }

  get(idOrName: string): MachineRow {
    const row = this.store.machine(idOrName);
    if (!row) throw new HttpError(404, `no machine named ${idOrName}`, "machine_not_found");
    return row;
  }

  list(): MachineRow[] {
    return this.store.machines();
  }

  watchdog(row: MachineRow): WatchdogClient | null {
    return row.watchdogUrl && row.watchdogSecret ? new WatchdogClient(row.watchdogUrl, row.watchdogSecret) : null;
  }

  private update(id: string, patch: Partial<Omit<MachineRow, "id">>): MachineRow {
    this.store.updateMachine(id, patch);
    const row = this.get(id);
    this.emit("changed", row);
    return row;
  }

  private allocatePort(): number {
    const used = this.store.usedPorts();
    for (let port = this.config.proxyPorts.first; port <= this.config.proxyPorts.last; port++) {
      if (!used.has(port)) return port;
    }
    throw new HttpError(409, "every proxy port is in use; widen TENDER_PROXY_PORTS", "no_ports");
  }

  providerEnabled(name: ProviderName): boolean {
    return !this.disabledProviders().includes(name);
  }

  /** Each configured provider, with whether it is on and how many of its machines are awake. */
  providerViews(): ProviderView[] {
    const rows = this.list();
    return [...this.providers.keys()].map((name) => {
      const own = rows.filter((r) => r.provider === name);
      return {
        name,
        enabled: this.providerEnabled(name),
        planRefusal: this.planGuard.refusal(name),
        overage: this.planGuard.overage(name),
        machines: own.length,
        awake: own.filter((r) => r.state !== "sleeping").length,
      };
    });
  }

  private disabledProviders(): string[] {
    return JSON.parse(this.store.get(DISABLED_PROVIDERS_KEY) ?? "[]") as string[];
  }

  /** The provider for a machine when none is named: the default one, or another while that cannot start any. */
  enabledDefaultProvider(): ProviderName {
    if (!this.providerRefusal(this.defaultProvider)) return this.defaultProvider;
    const names = [...this.providers.keys()];
    const other = names.find((name) => !this.providerRefusal(name));
    if (other) return other;
    if (names.every((name) => !this.providerEnabled(name))) throw new HttpError(409, "every provider is turned off in tender", "provider_off");
    throw new HttpError(409, names.map((name) => this.providerRefusal(name)).join("; "), "plan_used");
  }

  /**
   * Why nothing may start a machine of this provider, or null. `essential` starts (keeping a disk,
   * checking a machine before its deletion) are short and pass a used-up plan, never the switch.
   */
  providerRefusal(name: ProviderName, opts: { essential?: boolean } = {}): string | null {
    if (!this.providerEnabled(name)) return `${name} is turned off in tender; turn it on in the panel or with: tender provider ${name} on`;
    return opts.essential ? null : this.planGuard.refusal(name);
  }

  private assertCanStart(name: ProviderName, opts: { essential?: boolean } = {}) {
    const refusal = this.providerRefusal(name, opts);
    if (refusal) throw new HttpError(409, refusal, this.providerEnabled(name) ? "plan_used" : "provider_off");
  }

  /** Why `row` cannot be woken now, or null. */
  wakeRefusal(row: MachineRow, opts: { essential?: boolean } = {}): string | null {
    return this.providerRefusal(row.provider, opts);
  }

  /**
   * Turns a provider on or off. Off, nothing creates or wakes its machines, and the awake ones go to
   * sleep: idle ones now, one with an agent at work when it finishes, or all at once with `force`.
   * `overage` turns it on past its plan, for this plan period; turning it off ends that.
   */
  async setProviderEnabled(name: string, enabled: boolean, opts: { force?: boolean; overage?: boolean } = {}): Promise<ProviderSwitch> {
    if (!isProviderName(name) || !this.providers.has(name)) {
      throw new HttpError(400, `provider must be one of ${[...this.providers.keys()].join(", ")}`, "bad_provider");
    }
    if (!enabled) this.planGuard.setOverage(name, false);
    else if (opts.overage) this.planGuard.setOverage(name, true);
    const disabled = this.disabledProviders().filter((p) => p !== name);
    this.store.set(DISABLED_PROVIDERS_KEY, JSON.stringify(enabled ? disabled : [...disabled, name]));
    log("provider.switched", { provider: name, enabled, force: opts.force === true, overage: opts.overage === true });
    const result: ProviderSwitch = { provider: name, enabled, planRefusal: this.planGuard.refusal(name), sleeping: [], working: [], failed: [] };
    const rows = this.list().filter((r) => r.provider === name);
    if (!enabled) {
      await Promise.all(
        rows
          .filter((r) => r.state !== "sleeping" && r.state !== "creating" && r.state !== "deleting")
          .map(async (row) => {
            try {
              // A keep-awake hold would keep it running for as long as it lasts.
              if (!opts.force) await this.watchdog(row)?.keepAwake(0);
              await this.sleep(row.id, { force: opts.force === true });
              result.sleeping.push(row.name);
            } catch (error) {
              if (error instanceof HttpError && error.code === "busy") result.working.push(row.name);
              else result.failed.push({ machine: row.name, error: errorMessage(error) });
            }
          }),
      );
    }
    for (const row of rows) this.emit("changed", this.get(row.id));
    return result;
  }

  /** Creates a sandbox, provisions T3 and the watchdog, and exposes both. About a minute. */
  async create(name: string, size: string = this.config.defaultSize, providerName: string = this.enabledDefaultProvider()): Promise<MachineRow> {
    if (!NAME_PATTERN.test(name)) throw new HttpError(400, "name: lowercase letters, digits and dashes, starting with a letter, up to 30", "bad_name");
    if (RESERVED_NAMES.has(name)) throw new HttpError(400, `${name} is taken by tender itself (its web panel)`, "bad_name");
    if (!isMachineSize(size)) throw new HttpError(400, `size must be one of ${MACHINE_SIZES.join(", ")}`, "bad_size");
    if (!isProviderName(providerName) || !this.providers.has(providerName)) {
      throw new HttpError(400, `provider must be one of ${[...this.providers.keys()].join(", ")}`, "bad_provider");
    }
    const provider = this.providers.get(providerName)!;
    this.assertCanStart(providerName);
    if (this.store.machine(name)) throw new HttpError(409, `a machine named ${name} exists`, "name_taken");
    const id = `m${randomBytes(5).toString("hex")}`;
    const row: MachineRow = {
      id,
      name,
      provider: provider.name,
      sandboxId: null,
      size,
      state: "creating",
      port: this.allocatePort(),
      upstreamUrl: null,
      upstreamToken: null,
      watchdogUrl: null,
      watchdogSecret: randomToken(),
      environmentId: null,
      t3Version: null,
      provisionRevision: null,
      createdAt: Date.now(),
      lastWakeAt: null,
      lastSleepAt: null,
      nextDueAt: null,
      lastError: null,
      dailyBudget: null,
      captureSequence: null,
      captureConfirmed: 0,
    };
    this.store.insertMachine(row);
    this.emit("changed", row);
    log("machine.create", { id, name, size, provider: provider.name });
    return this.mutex.run(id, async () => {
      let sandboxId: string | null = null;
      try {
        const sandbox = await provider.create({
          name: `tender-${name}`,
          size: size as MachineSize,
          labels: { app: "tender", machine: id },
          idempotencyKey: `tender-${id}`,
        });
        sandboxId = sandbox.id;
        this.update(id, { sandboxId });
        await this.waitRunning(provider, sandboxId);
        const provisioned = await this.provision(this.get(id), provider, { mintUpstream: true, t3Version: T3_VERSION });
        const [upstreamUrl, watchdogUrl] = await Promise.all([
          provider.host(sandboxId, T3_PORT, "t3"),
          provider.host(sandboxId, WATCHDOG_PORT, "watchdog"),
        ]);
        await this.waitT3(upstreamUrl);
        const done = this.update(id, {
          state: "running",
          upstreamUrl,
          watchdogUrl,
          upstreamToken: provisioned.upstreamToken ?? null,
          environmentId: provisioned.environmentId,
          t3Version: provisioned.t3Version,
          provisionRevision: this.revision,
          lastWakeAt: Date.now(),
          lastError: null,
        });
        log("machine.created", { id, name, sandboxId, environmentId: provisioned.environmentId });
        return done;
      } catch (error) {
        sandboxId ??= (error as { sandboxId?: string }).sandboxId ?? null;
        log("machine.create_failed", { id, name, sandboxId, error: errorMessage(error) });
        // A sandbox left behind bills without limit: the reaper deletes it until the provider confirms.
        if (sandboxId) this.queueReap(provider.name, sandboxId, `create of ${name} failed`);
        this.store.deleteMachine(id);
        this.emit("removed", id);
        throw error;
      }
    });
  }

  queueReap(provider: ProviderName, sandboxId: string, reason: string) {
    this.store.db
      .prepare("INSERT INTO reaper (sandbox_id, provider, reason, since) VALUES (?, ?, ?, ?) ON CONFLICT(sandbox_id) DO NOTHING")
      .run(sandboxId, provider, reason, Date.now());
  }

  private async waitRunning(provider: Provider, sandboxId: string): Promise<ProviderSandbox> {
    const deadline = Date.now() + WAIT_RUNNING_MS;
    let delay = 1000;
    while (Date.now() < deadline) {
      const sandbox = await provider.get(sandboxId);
      if (isSandboxRunning(sandbox)) return sandbox;
      if (sandbox.state === "error") throw new HttpError(502, `${provider.name} sandbox ${sandbox.rawState}`, "sandbox_failed");
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(delay * 1.5, 5000);
    }
    throw new HttpError(504, `${provider.name} sandbox did not start in time`, "sandbox_timeout");
  }

  /** Waits until T3 answers its descriptor through the public URL; returns the version it runs. */
  private async waitT3(upstreamUrl: string): Promise<string | null> {
    const deadline = Date.now() + WAIT_T3_MS;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`${upstreamUrl}/.well-known/t3/environment`, { signal: AbortSignal.timeout(5000) });
        if (res.ok) {
          const version = ((await res.json()) as { serverVersion?: unknown }).serverVersion;
          return typeof version === "string" ? version : null;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 1000));
    }
    throw new HttpError(504, "T3 did not answer on the machine", "t3_timeout");
  }

  /**
   * Extra environment for T3 on every machine: TENDER_MACHINE_ENV (non-secret, `;`-separated),
   * the `machine-env` secret (KEY=VALUE lines) and the GitHub token Copilot reads.
   */
  private machineEnv(): string {
    const lines: string[] = [];
    for (const part of process.env.TENDER_MACHINE_ENV?.split(";") ?? []) if (part.trim()) lines.push(part.trim());
    for (const line of readSecret(this.config, "machine-env")?.split("\n") ?? []) if (/^[A-Z_][A-Z0-9_]*=/.test(line.trim())) lines.push(line.trim());
    const copilot = readSecret(this.config, "copilot-token");
    if (copilot) lines.push(`COPILOT_GITHUB_TOKEN=${copilot}`);
    return lines.join("\n");
  }

  /** Runs provision.sh on the machine. `t3Version: "-"` updates scripts only, leaving T3 running. */
  private async provision(row: MachineRow, provider: Provider, opts: { mintUpstream: boolean; t3Version: string }) {
    if (!row.sandboxId) throw new Error("machine has no sandbox");
    const ccsToken = readSecret(this.config, "ccs-token");
    const netbirdKey = readSecret(this.config, "netbird-setup-key");
    const vars: Record<string, string> = {
      T3_VERSION: opts.t3Version,
      MACHINE_NAME: row.name,
      SANDBOX_ID: row.sandboxId,
      STOP_PROVIDER: provider.name,
      WATCHDOG_SECRET: row.watchdogSecret ?? "",
      SLEEP_AFTER: String(this.config.sleepAfterSecs),
      MINT_UPSTREAM: opts.mintUpstream ? "1" : "0",
      CCS_URL: this.config.ccsUrl && ccsToken ? this.config.ccsUrl : "",
      CCS_TOKEN: this.config.ccsUrl && ccsToken ? ccsToken : "",
      NETBIRD_URL: this.config.netbirdManagementUrl && netbirdKey ? this.config.netbirdManagementUrl : "",
      NETBIRD_KEY: this.config.netbirdManagementUrl && netbirdKey ? netbirdKey : "",
      MACHINE_ENV: this.machineEnv(),
      ENABLE_COPILOT: readSecret(this.config, "copilot-token") ? "1" : "0",
      ANTIGRAVITY_TOKEN_B64: Buffer.from(this.store.get(ANTIGRAVITY_KEY) ?? "").toString("base64"),
      OPENCODE_AUTH_B64: Buffer.from(readSecret(this.config, "opencode-auth") ?? "").toString("base64"),
      WATCHDOG_B64: Buffer.from(this.assets.watchdogBundle).toString("base64"),
      GIT_NAME: this.config.gitName,
      GIT_EMAIL: this.config.gitEmail,
      MACHINE_CONFIG_B64: "",
      MACHINE_CONFIG_HASH: "",
    };
    const packed = packMachineConfig(this.config.machineConfigDir);
    if (packed) {
      vars.MACHINE_CONFIG_B64 = packed.b64;
      vars.MACHINE_CONFIG_HASH = packed.hash;
    }
    // Secrets travel in the script body, not in the command's recorded environment.
    const script = `${provisionAssignments(vars)}\n${this.assets.provisionScript}`;
    let lastError: unknown;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const result = await provider.exec(row.sandboxId, script, { timeoutSecs: 600 });
        if (!result.success || result.exitCode !== 0) {
          throw new HttpError(502, `provisioning failed (exit ${result.exitCode}): ${failureText(result.stderr || result.stdout)}`, "provision_failed");
        }
        const line = result.stdout.trim().split("\n").pop() ?? "";
        const parsed = JSON.parse(line) as { environmentId: string; t3Version: string; upstreamToken?: string };
        if (!parsed.environmentId) throw new Error("provisioning returned no environment id");
        return parsed;
      } catch (error) {
        lastError = error;
        log("machine.provision_retry", { id: row.id, attempt, error: errorMessage(error) });
        if (error instanceof ProviderError && !error.retryable) break;
      }
    }
    throw lastError;
  }

  /**
   * Resumes a stopped machine and waits until T3 answers. Concurrent callers share one wake.
   * `reason` lands in the wake log (the RPC or route that caused it).
   */
  wake(idOrName: string, reason: string, opts: { essential?: boolean } = {}): Promise<MachineRow> {
    const row = this.get(idOrName);
    const pending = this.waking.get(row.id);
    if (pending) return pending;
    // A machine still running (an agent finishing its work) can be used; one asleep stays asleep.
    try {
      if (row.state !== "running") this.assertCanStart(row.provider, opts);
    } catch (error) {
      return Promise.reject(error);
    }
    const started = Date.now();
    const wakeId = Number(
      this.store.db.prepare("INSERT INTO wakes (machine_id, at, reason) VALUES (?, ?, ?)").run(row.id, started, reason).lastInsertRowid,
    );
    const finish = (ok: boolean, error?: string) =>
      this.store.db
        .prepare("UPDATE wakes SET ok = ?, duration_ms = ?, error = ? WHERE id = ?")
        .run(ok ? 1 : 0, Date.now() - started, error ?? null, wakeId);
    const promise = this.mutex
      .run(row.id, () => this.doWake(row.id, undefined, opts))
      .then(
        (r) => {
          finish(true);
          log("machine.woke", { id: row.id, name: row.name, reason, ms: Date.now() - started });
          return r;
        },
        (error) => {
          finish(false, errorMessage(error));
          log("machine.wake_failed", { id: row.id, name: row.name, reason, error: errorMessage(error) });
          this.update(row.id, { lastError: `wake failed: ${errorMessage(error)}` });
          throw error;
        },
      )
      .finally(() => this.waking.delete(row.id));
    this.waking.set(row.id, promise);
    return promise;
  }

  isWaking(id: string) {
    return this.waking.has(id);
  }

  private async doWake(id: string, size?: MachineSize, opts: { essential?: boolean } = {}): Promise<MachineRow> {
    let row = this.get(id);
    if (!row.sandboxId || !row.upstreamUrl) throw new HttpError(409, "machine is not provisioned", "not_provisioned");
    const provider = this.providerFor(row);
    let sandbox = await provider.get(row.sandboxId);
    if (isSandboxRunning(sandbox) && !size && row.state === "running") return row;
    // A stop in flight finishes first; providers refuse a resume meanwhile.
    sandbox = await this.waitStopped(provider, sandbox);
    const sandboxId = row.sandboxId;
    // Turned off while this wake waited its turn.
    if (!isSandboxRunning(sandbox)) this.assertCanStart(row.provider, opts);
    row = this.update(id, { state: "waking" });
    if (!isSandboxRunning(sandbox)) {
      await provider.resume(sandboxId, size ? { size } : {});
      await this.waitRunning(provider, sandboxId);
    }
    const liveT3 = await this.waitT3(row.upstreamUrl!);
    const watchdog = this.watchdog(row);
    if (watchdog) await watchdog.activity(true).catch((e) => log("machine.watchdog_unreachable", { id, error: errorMessage(e) }));
    row = this.update(id, {
      state: "running",
      lastWakeAt: Date.now(),
      lastError: null,
      captureConfirmed: 0,
      // The app can change a machine's T3 without tender.
      ...(liveT3 ? { t3Version: liveT3 } : {}),
      ...(size ? { size } : {}),
    });
    // A new T3 version or new scripts: re-provision now (T3 restarts only for a new version).
    if (needsT3(row.t3Version, T3_VERSION) || row.provisionRevision !== this.revision) {
      await this.reprovision(row).catch((e) => log("machine.reprovision_failed", { id, error: errorMessage(e) }));
      row = this.get(id);
    }
    return row;
  }

  /** Waits while a sandbox is stopping, up to 3 minutes. */
  private async waitStopped(provider: Provider, sandbox: ProviderSandbox): Promise<ProviderSandbox> {
    const deadline = Date.now() + 3 * 60_000;
    while (sandbox.state === "stopping" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 2000));
      sandbox = await provider.get(sandbox.id);
    }
    return sandbox;
  }

  /**
   * A machine tender has as awake does not answer: asks its provider, and records it asleep if it
   * stopped. A sleep in flight ends first. It never starts the machine.
   */
  async confirmPower(id: string): Promise<void> {
    await this.mutex.run(id, async () => {
      const row = this.store.machine(id);
      if (!row?.sandboxId || (row.state !== "running" && row.state !== "draining")) return;
      const provider = this.providerFor(row);
      const sandbox = await this.waitStopped(provider, await provider.get(row.sandboxId));
      this.recordStopped(this.get(id), sandbox);
    });
  }

  /** Re-applies provisioning on a running machine, upgrading T3 to the pinned version. */
  async reprovision(row: MachineRow): Promise<MachineRow> {
    const upgrade = needsT3(row.t3Version, T3_VERSION);
    const provisioned = await this.provision(row, this.providerFor(row), { mintUpstream: false, t3Version: T3_VERSION });
    if (upgrade) await this.waitT3(row.upstreamUrl!);
    log("machine.reprovisioned", { id: row.id, t3: provisioned.t3Version, upgrade });
    return this.update(row.id, { t3Version: provisioned.t3Version, provisionRevision: this.revision, environmentId: provisioned.environmentId });
  }

  /** "Sleep now": asks the watchdog to drain; it refuses while an agent works unless forced. */
  async sleep(idOrName: string, opts: { force?: boolean } = {}): Promise<{ status: WatchdogStatus | null; forced: boolean }> {
    const row = this.get(idOrName);
    return this.mutex.run(row.id, async () => {
      if (!row.sandboxId) throw new HttpError(409, "machine is not provisioned", "not_provisioned");
      if (opts.force) {
        // Another caller may have put it to sleep while this one waited.
        if (this.get(row.id).state === "sleeping") return { status: null, forced: true };
        await this.providerFor(row).sleep(row.sandboxId);
        this.update(row.id, { state: "sleeping", lastSleepAt: Date.now(), captureConfirmed: 0 });
        return { status: null, forced: true };
      }
      const watchdog = this.watchdog(row);
      if (!watchdog) throw new HttpError(409, "machine has no watchdog", "no_watchdog");
      try {
        const status = await watchdog.drain();
        this.update(row.id, { state: "draining" });
        return { status, forced: false };
      } catch (error) {
        if (error instanceof WatchdogError && error.status === 409) {
          throw new HttpError(409, `not now: ${error.message}`, "busy");
        }
        throw error;
      }
    });
  }

  /**
   * A machine's watchdog asked tender to put it to sleep (instabox machines have no provider
   * credential of their own). The drain's capture ack stays: the proxy needs it while it sleeps.
   */
  async watchdogStop(idOrName: string): Promise<{ ok: true; state: MachineState }> {
    const row = this.get(idOrName);
    return this.mutex.run(row.id, async () => {
      if (!row.sandboxId) throw new HttpError(409, "machine is not provisioned", "not_provisioned");
      // A status read may be stale: if a wake already happened, the watchdog is active again.
      // Unreachable is fine: it may already be paused (and sleep() is idempotent then).
      const status = await this.watchdog(row)?.status().catch(() => null);
      if (status && status.phase !== "stopping") return { ok: true as const, state: this.get(row.id).state };
      await this.providerFor(row).sleep(row.sandboxId);
      if (this.get(row.id).state !== "sleeping") this.update(row.id, { state: "sleeping", lastSleepAt: Date.now() });
      log("machine.slept", { id: row.id, name: row.name, reason: "watchdog" });
      return { ok: true as const, state: this.get(row.id).state };
    });
  }

  /** Refuses a new keep-awake hold with the reason (a budget), or null to allow it. */
  keepAwakeGuard: (row: MachineRow) => string | null = () => null;

  async keepAwake(idOrName: string, minutes: number | null): Promise<WatchdogStatus> {
    let row = this.get(idOrName);
    if (minutes !== 0) this.assertCanStart(row.provider);
    const refused = minutes === 0 ? null : this.keepAwakeGuard(row);
    if (refused) throw new HttpError(409, `${refused}; raise the budget to keep it awake`, "over_budget");
    if (row.state !== "running") row = await this.wake(row.id, "keep-awake");
    const watchdog = this.watchdog(row);
    if (!watchdog) throw new HttpError(409, "machine has no watchdog", "no_watchdog");
    return watchdog.keepAwake(minutes);
  }

  /** Moves a machine to another size: it stops, then wakes on the new size. */
  async resize(idOrName: string, size: string): Promise<MachineRow> {
    if (!isMachineSize(size)) throw new HttpError(400, `size must be one of ${MACHINE_SIZES.join(", ")}`, "bad_size");
    const row = this.get(idOrName);
    if (row.size === size) return row;
    // A resize ends with a wake.
    this.assertCanStart(row.provider);
    return this.mutex.run(row.id, async () => {
      if (!row.sandboxId) throw new HttpError(409, "machine is not provisioned", "not_provisioned");
      const provider = this.providerFor(row);
      const sandbox = await provider.get(row.sandboxId);
      if (isSandboxRunning(sandbox)) {
        const watchdog = this.watchdog(row);
        const status = watchdog ? await watchdog.status(true).catch(() => null) : null;
        if (status && (status.workingThreads > 0 || status.workingSubagents > 0)) {
          throw new HttpError(409, "an agent is working; resize when it is idle", "busy");
        }
        await provider.stop(row.sandboxId);
      }
      return this.doWake(row.id, size);
    });
  }

  /** Deletes the machine now; the reaper removes the sandbox until the provider confirms it is gone. */
  async remove(idOrName: string): Promise<void> {
    const row = this.get(idOrName);
    await this.mutex.run(row.id, async () => {
      if (row.sandboxId) this.queueReap(row.provider, row.sandboxId, `machine ${row.name} deleted`);
      this.store.deleteMachine(row.id);
      this.emit("removed", row.id);
      log("machine.deleted", { id: row.id, name: row.name, provider: row.provider, sandboxId: row.sandboxId });
    });
  }

  /** Marks a machine asleep once the provider reports its sandbox stopped or paused. */
  markStopped(row: MachineRow, sandbox: ProviderSandbox) {
    if (this.waking.has(row.id)) return;
    this.recordStopped(row, sandbox);
  }

  private recordStopped(row: MachineRow, sandbox: ProviderSandbox) {
    if (row.state === "sleeping" || row.state === "creating" || row.state === "waking") return;
    if (!isSandboxStopped(sandbox)) return;
    const stoppedAt = sandbox.stoppedAt ? Date.parse(sandbox.stoppedAt) : Date.now();
    this.update(row.id, { state: "sleeping", lastSleepAt: Number.isFinite(stoppedAt) ? stoppedAt : Date.now() });
    log("machine.slept", { id: row.id, name: row.name });
  }

  markRunning(row: MachineRow) {
    if (row.state === "sleeping" || row.state === "draining" || row.state === "error") this.update(row.id, { state: "running" });
  }

  setNextDue(row: MachineRow, nextDueAt: number | null) {
    if (row.nextDueAt !== nextDueAt) this.update(row.id, { nextDueAt });
  }

  setCapture(row: MachineRow, sequence: number, confirmed: boolean) {
    this.update(row.id, { captureSequence: sequence, captureConfirmed: confirmed ? 1 : 0 });
  }

  /**
   * Antigravity signs in with the user's own Google account, per machine: without `code` it starts
   * the sign-in and returns Google's link; with the code Google shows, it completes it.
   */
  async antigravitySignIn(idOrName: string, code?: string): Promise<Record<string, unknown>> {
    let row = this.get(idOrName);
    const provider = this.providerFor(row);
    if (!provider.antigravityStatus || !provider.antigravityStart || !provider.antigravityComplete) {
      throw new HttpError(409, `antigravity sign-in is automated only on boat machines; ${provider.name} machines get the kept sign-in from provisioning`, "not_supported");
    }
    if (row.state !== "running") row = await this.wake(row.id, "antigravity sign-in");
    if (!row.sandboxId) throw new HttpError(409, "machine is not provisioned", "not_provisioned");
    if (code) {
      const done = await provider.antigravityComplete(row.sandboxId, code.trim());
      return done.signedIn === true ? { ...done, sharedWithNewMachines: await this.keepAntigravitySignIn(row) } : done;
    }
    const status = await provider.antigravityStatus(row.sandboxId);
    if (status.signedIn) return { signedIn: true, sharedWithNewMachines: await this.keepAntigravitySignIn(row) };
    // The sign-in takes a person: keep the machine up for it (boat drops it after 10 minutes).
    await this.watchdog(row)?.keepAwake(15).catch(() => {});
    return provider.antigravityStart(row.sandboxId);
  }

  /**
   * Keeps a signed-in machine's Antigravity credential, which provisioning writes on every new
   * machine: one Google sign-in serves them all. The CLI refreshes it from its refresh token.
   */
  private async keepAntigravitySignIn(row: MachineRow): Promise<boolean> {
    try {
      const result = await this.providerFor(row).exec(
        row.sandboxId!,
        `python3 - <<'PY'
import json, os
files = [os.path.expanduser(p) for p in (${JSON.stringify(ANTIGRAVITY_PROFILE_TOKEN)}, ${JSON.stringify(ANTIGRAVITY_TOKEN_FILE)})]
def expiry(path):
    try:
        return json.load(open(path)).get("token", {}).get("expiry") or ""
    except Exception:
        return ""
present = [p for p in files if os.path.isfile(p) and os.path.getsize(p)]
present.sort(key=expiry)
if not present:
    raise SystemExit(1)
print(open(present[-1], encoding="utf-8").read().strip())
PY`,
        { timeoutSecs: 30 },
      );
      const parsed = JSON.parse(result.stdout);
      if (result.exitCode !== 0 || typeof parsed?.token?.refresh_token !== "string") throw new Error("no refresh token in the credential file");
      this.store.set(ANTIGRAVITY_KEY, result.stdout.trim());
      log("antigravity.kept", { from: row.name });
      return true;
    } catch (error) {
      log("antigravity.keep_failed", { from: row.name, error: errorMessage(error) });
      return false;
    }
  }

  /** Stops writing the kept Antigravity sign-in on new machines; machines that have it keep it. */
  forgetAntigravitySignIn(): { forgotten: boolean } {
    const had = this.store.get(ANTIGRAVITY_KEY) !== undefined;
    this.store.delete(ANTIGRAVITY_KEY);
    if (had) log("antigravity.forgotten", {});
    return { forgotten: had };
  }

  hasAntigravitySignIn() {
    return this.store.get(ANTIGRAVITY_KEY) !== undefined;
  }

  wakes(idOrName: string, limit = 50) {
    const row = this.get(idOrName);
    return (
      this.store.db
        .prepare("SELECT at, reason, ok, duration_ms AS durationMs, error FROM wakes WHERE machine_id = ? ORDER BY at DESC LIMIT ?")
        .all(row.id, limit) as { at: number; reason: string; ok: number | null; durationMs: number | null; error: string | null }[]
    ).map((w) => ({
      at: new Date(w.at).toISOString(),
      reason: w.reason,
      ok: w.ok === null ? null : w.ok === 1,
      durationMs: w.durationMs,
      error: w.error,
    }));
  }
}

export interface ProviderView {
  name: ProviderName;
  enabled: boolean;
  /** Why its plan allows no new machine time, or null. */
  planRefusal: string | null;
  /** Extra billing past the plan is accepted for this plan period. */
  overage: boolean;
  machines: number;
  awake: number;
}

/** What turning a provider on or off did to its machines. */
export interface ProviderSwitch {
  provider: ProviderName;
  enabled: boolean;
  /** On, but its plan is used up: nothing starts until extra billing is accepted. */
  planRefusal: string | null;
  /** Going to sleep now. */
  sleeping: string[];
  /** An agent is working there: it sleeps when the agent finishes. */
  working: string[];
  failed: { machine: string; error: string }[];
}

/** JSON list of the providers turned off. */
const DISABLED_PROVIDERS_KEY = "disabled-providers";
/** Where the Antigravity CLI keeps its Google sign-in on a machine without a keyring. */
const ANTIGRAVITY_TOKEN_FILE = "~/.gemini/antigravity-cli/antigravity-oauth-token";
/** T3 Code's Antigravity instance profile: sha256("antigravity") under userdata. */
const ANTIGRAVITY_PROFILE_TOKEN =
  "~/.t3/userdata/providers/antigravity/ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32/antigravity-acp/antigravity-oauth-token";
const ANTIGRAVITY_KEY = "antigravity-oauth-token";
const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
/**
 * Linux rejects a single environment string over 128 KiB. The machine-config tar is larger than
 * that, so it stays a shell variable: exporting it makes the next `mkdir` fail with E2BIG.
 */
export const provisionAssignments = (vars: Record<string, string>) =>
  Object.entries(vars)
    .map(([key, value]) =>
      key === "MACHINE_CONFIG_B64" ? `${key}=${shellQuote(value)}` : `export ${key}=${shellQuote(value)}`,
    )
    .join("\n");
/** The first line that names an error (a stack trace pushes it out of the tail), then the last lines. */
export const failureText = (text: string) => {
  const lines = text.trim().split("\n");
  const last = lines.slice(-8);
  const cause = lines.slice(0, -8).find((line) => /error/i.test(line));
  return [...(cause ? [cause.trim().slice(0, 600)] : []), ...last].join("\n").slice(0, 2000);
};
