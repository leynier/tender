import { createServer } from "node:http";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { loadConfig, readSecret } from "./config.ts";
import { Store } from "./store.ts";
import { Router } from "./router.ts";
import { Boat } from "./boat.ts";
import { Machines, loadAssets } from "./machines.ts";
import { Monitor } from "./monitor.ts";
import { registerApi } from "./api.ts";
import { ProxyManager } from "./proxy/manager.ts";
import { registerMcp } from "./mcp.ts";
import { Hub } from "./hub.ts";
import { HttpsFront } from "./proxy/front.ts";
import { bearer, safeEqual } from "../shared/http.ts";
import { log } from "../shared/log.ts";
import { T3_VERSION } from "../policies/generated/rpc.ts";
import { TENDER_VERSION } from "../shared/version.ts";

const config = loadConfig();
const apiToken = readSecret(config, "api-token", true);
const store = new Store(join(config.dataDir, "tender.sqlite"));
const boat = new Boat(readSecret(config, "boat-api-key", true), config.boatApiUrl);
// provision.sh and watchdog.mjs sit next to the bundled daemon; TENDER_ASSETS_DIR for development.
const assetsDir = process.env.TENDER_ASSETS_DIR ? pathToFileURL(`${process.env.TENDER_ASSETS_DIR.replace(/\/+$/, "")}/`) : new URL("./", import.meta.url);
const machines = new Machines(config, store, boat, loadAssets(assetsDir));
const monitor = new Monitor(machines);
const proxies = new ProxyManager(config, machines);
monitor.onDrain = proxies.onDrain;
const peerTokens = Object.fromEntries(config.linkPeers.map((p) => [p.name, readSecret(config, `peer-${p.name}-token`)]));
const hub = new Hub(config, machines, readSecret(config, "hub-token"), peerTokens);
machines.on("changed", (row) => hub.linkSoon(row));
// A peer that was off when a machine changed (a closed laptop) is linked once both are up.
const linkSweep = setInterval(() => {
  for (const row of machines.list()) hub.linkSoon(row);
}, 10 * 60_000);
const startedAt = Date.now();

// A machine left mid-wake or mid-create by a restart is settled by the monitor's next boat poll.
for (const row of machines.list()) {
  if (row.state === "waking") store.updateMachine(row.id, { state: "running" });
}

const router = new Router();
router.add(
  "GET",
  "/healthz",
  () => ({ ok: true, version: TENDER_VERSION, t3: T3_VERSION, machines: machines.list().length, antigravitySignInKept: machines.hasAntigravitySignIn(), uptimeSecs: Math.floor((Date.now() - startedAt) / 1000) }),
  { public: true },
);
const deps = { machines, monitor, pairing: (id: string) => proxies.pairing(id), proxies, hub };
registerApi(router, deps);
registerMcp(router, deps);

const authorized = (r: Parameters<Parameters<Router["handle"]>[2]>[0]) => {
  const token = bearer(r);
  return token !== undefined && safeEqual(token, apiToken);
};
const server = createServer((req, res) => void router.handle(req, res, authorized));
server.requestTimeout = 15 * 60_000;
server.listen(config.apiPort, config.listenHost, () => {
  log("api.listening", { host: config.listenHost, port: config.apiPort, version: TENDER_VERSION, t3: T3_VERSION });
});
await proxies.start();
monitor.start();
let front: HttpsFront | null = null;
if (config.httpsDomain) {
  front = new HttpsFront({
    domain: config.httpsDomain,
    certFile: config.certFile,
    keyFile: config.keyFile,
    port: config.httpsPort,
    host: config.listenHost,
    route: (name) => proxies.serverFor(name),
  });
  await front.start().catch((error) => {
    log("https.failed", { error: String(error) });
    front = null;
  });
}

const shutdown = (signal: string) => {
  log("shutdown", { signal });
  monitor.stop();
  clearInterval(linkSweep);
  front?.stop();
  proxies.stop();
  server.close();
  store.close();
  process.exit(0);
};
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("unhandledRejection", (error) => log("unhandled_rejection", { error: String(error) }));
// One bad timer must not drop every client and proxy: log it and keep serving.
process.on("uncaughtException", (error) => log("uncaught_exception", { error: String(error), stack: error.stack?.split("\n").slice(0, 5).join(" | ") }));
