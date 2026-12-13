import { rmSync } from "node:fs";
import type { Config } from "../config.ts";
import type { Machines } from "../machines.ts";
import type { MachineRow } from "../store.ts";
import { ProxyAuth } from "./auth.ts";
import { captureForSleep } from "./capture.ts";
import { MachineRuntime } from "./runtime.ts";
import { MachineProxy } from "./server.ts";
import { errorMessage, log } from "../../shared/log.ts";
import type { WatchdogStatus } from "../watchdogClient.ts";

/** Starts one proxy per machine, follows machine changes, and owns pairing. */
export class ProxyManager {
  readonly auth: ProxyAuth;
  private readonly machines: Machines;
  private readonly config: Config;
  private readonly runtimes = new Map<string, MachineRuntime>();
  private readonly proxies = new Map<string, MachineProxy>();

  constructor(config: Config, machines: Machines) {
    this.config = config;
    this.machines = machines;
    this.auth = new ProxyAuth(machines.store);
    machines.on("changed", (row) => void this.ensure(row));
    machines.on("removed", (id) => this.remove(id));
  }

  async start() {
    for (const row of this.machines.list()) await this.ensure(row);
  }

  runtime(id: string) {
    return this.runtimes.get(id);
  }

  /** The proxy server of the machine named `name`, for the HTTPS front. */
  serverFor(name: string) {
    const row = this.machines.store.machine(name);
    return row ? this.proxies.get(row.id)?.server : undefined;
  }

  clients(id: string) {
    return this.proxies.get(id)?.clientCount() ?? 0;
  }

  private async ensure(row: MachineRow) {
    let runtime = this.runtimes.get(row.id);
    if (!runtime) {
      runtime = new MachineRuntime(this.machines, row, this.config.dataDir);
      this.runtimes.set(row.id, runtime);
    }
    runtime.update(row);
    if (!this.proxies.has(row.id)) {
      const proxy = new MachineProxy(runtime, this.auth, row.port);
      this.proxies.set(row.id, proxy);
      try {
        await proxy.listen(this.config.listenHost);
        log("proxy.listening", { id: row.id, name: row.name, port: row.port });
      } catch (error) {
        this.proxies.delete(row.id);
        log("proxy.listen_failed", { id: row.id, port: row.port, error: errorMessage(error) });
      }
    }
    if (row.state === "running") {
      const proxy = this.proxies.get(row.id);
      void proxy?.refreshAuthSession();
      void proxy?.refreshDescriptor();
    }
  }

  private remove(id: string) {
    this.proxies.get(id)?.close();
    this.proxies.delete(id);
    const runtime = this.runtimes.get(id);
    runtime?.update(undefined);
    this.runtimes.delete(id);
    // A deleted machine's capture and recordings go with it.
    if (runtime) {
      runtime.cache.dispose();
      rmSync(runtime.dir, { recursive: true, force: true });
    }
  }

  /** A one-time pairing URL for T3 Code (15 minutes), and its app link. */
  pairing(machineId: string) {
    const row = this.machines.get(machineId);
    const { code, expiresAt } = this.auth.createPairingCode(row.id);
    const pairingUrl = `http://${this.config.publicHost}:${row.port}/pair#token=${code}`;
    // The same code pairs over HTTPS too, for T3 Code's hosted web app.
    const httpsPairingUrl = this.config.httpsDomain ? `https://${row.name}.${this.config.httpsDomain}/pair#token=${code}` : null;
    return {
      pairingUrl,
      appLink: `t3code://pair?pairingUrl=${encodeURIComponent(pairingUrl)}`,
      httpsPairingUrl,
      expiresAt: new Date(expiresAt).toISOString(),
    };
  }

  /** The monitor's drain hook: capture, then ack. */
  onDrain = async (row: MachineRow, manifest: NonNullable<WatchdogStatus["manifest"]>) => {
    const runtime = this.runtimes.get(row.id);
    if (!runtime) return false;
    const proxy = this.proxies.get(row.id);
    await Promise.all([proxy?.refreshDescriptor(), proxy?.refreshAuthSession()]);
    return captureForSleep(runtime, row, manifest);
  };

  stop() {
    for (const p of this.proxies.values()) p.close();
    for (const r of this.runtimes.values()) r.cache.flush();
  }
}
