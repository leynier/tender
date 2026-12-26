import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { loadConfig, readSecret } from "./config.ts";
import { Store } from "./store.ts";
import { Router } from "./router.ts";
import { Boat } from "./boat.ts";
import { BoatProvider } from "./boatprovider.ts";
import { Instabox } from "./instabox.ts";
import { isProviderName, type Provider, type ProviderName } from "./provider.ts";
import { Machines, loadAssets } from "./machines.ts";
import { Monitor } from "./monitor.ts";
import { registerApi } from "./api.ts";
import { ProxyManager } from "./proxy/manager.ts";
import { registerMcp } from "./mcp.ts";
import { Hub } from "./hub.ts";
import { HttpsFront } from "./proxy/front.ts";
import { Costs } from "./costs.ts";
import { Panel, panelHandler } from "./panel.ts";
import { Placement } from "./placement.ts";
import { Events } from "./events.ts";
import { bearer, safeEqual } from "../shared/http.ts";
import { log } from "../shared/log.ts";
import { T3_VERSION } from "../policies/generated/rpc.ts";
import { TENDER_VERSION } from "../shared/version.ts";
import { EventFeed, watchMachines } from "./feed.ts";
import { DiskKeeper } from "./diskkeeper.ts";

const config = loadConfig();
const apiToken = readSecret(config, "api-token", true);
const store = new Store(join(config.dataDir, "tender.sqlite"));
const providers = new Map<ProviderName, Provider>();
const boatKey = readSecret(config, "boat-api-key");
if (boatKey) providers.set("boat", new BoatProvider(new Boat(boatKey, config.boatApiUrl, config.boatOrg)));
const instaboxKey = readSecret(config, "instabox-api-key");
if (instaboxKey) providers.set("instabox", new Instabox(instaboxKey, config.instaboxApiUrl, config.instaboxTemplate));
if (providers.size === 0) throw new Error("no cloud provider configured: put boat-api-key or instabox-api-key in the secrets directory");
const configuredDefault = config.defaultProvider || (providers.has("boat") ? "boat" : "instabox");
const defaultProvider =
  isProviderName(configuredDefault) && providers.has(configuredDefault)
    ? configuredDefault
    : providers.size === 1
      ? [...providers.keys()][0]!
      : undefined;
if (!defaultProvider) {
  throw new Error(`TENDER_DEFAULT_PROVIDER=${configuredDefault} is not configured (configured: ${[...providers.keys()].join(", ")})`);
}
// provision.sh and watchdog.mjs sit next to the bundled daemon; TENDER_ASSETS_DIR for development.
// A Bun AOT executable has a virtual import.meta.url, so use its real executable path instead.
const standaloneExecutable =
  (typeof Bun !== "undefined" && (Bun as { isStandaloneExecutable?: boolean }).isStandaloneExecutable === true) ||
  import.meta.url.startsWith("file:///$bunfs/");
const assetsDir = process.env.TENDER_ASSETS_DIR
  ? pathToFileURL(`${process.env.TENDER_ASSETS_DIR.replace(/\/+$/, "")}/`)
  : standaloneExecutable
    ? pathToFileURL(`${dirname(process.execPath)}/`)
    : new URL("./", import.meta.url);
const machines = new Machines(config, store, providers, defaultProvider, loadAssets(assetsDir));
const monitor = new Monitor(machines);
const proxies = new ProxyManager(config, machines);
monitor.onDrain = proxies.onDrain;
const peerTokens = Object.fromEntries(config.linkPeers.map((p) => [p.name, readSecret(config, `peer-${p.name}-token`)]));
const hub = new Hub(config, machines, readSecret(config, "hub-token"), peerTokens);
machines.on("changed", (row) => {
  hub.linkSoon(row);
  hub.syncModelPrefsSoon(row);
});
// A peer that was off when a machine changed (a closed laptop) is linked once both are up.
// Running machines also pick up a later change to the hub's model picker.
const linkSweep = setInterval(() => {
  for (const row of machines.list()) {
    hub.linkSoon(row);
    hub.syncModelPrefsSoon(row);
  }
}, 10 * 60_000);
const costs = new Costs(machines, config.dailyBudget, config.planReservePercent);
machines.planGuard = costs;
machines.keepAwakeGuard = (row) => costs.overBudget(row);
// Each provider's meter, every 5 minutes: daily totals, budgets, and a forgotten keep-awake the same day.
const costSweep = setInterval(() => void costs.refresh().catch((error) => log("costs.refresh_failed", { error: String(error) })), 5 * 60_000);
void costs.refresh().catch((error) => log("costs.refresh_failed", { error: String(error) }));
// boat machines asleep close to 14 days are woken once so boat keeps their disks.
const diskKeeper = new DiskKeeper(machines, config.boatRefreshDays);
const diskSweep = setInterval(() => void diskKeeper.sweep(), 60 * 60_000);
const firstDiskSweep = setTimeout(() => void diskKeeper.sweep(), 2 * 60_000);
const placement = new Placement(machines, monitor, hub, costs, config.maxMachines);
const events = new Events(machines, monitor, costs);
const feed = new EventFeed();
watchMachines(feed, machines);
const startedAt = Date.now();

// A machine left mid-wake or mid-create by a restart is settled by the monitor's next provider poll.
for (const row of machines.list()) {
  if (row.state === "waking") store.updateMachine(row.id, { state: "running" });
}

const router = new Router();
router.add(
  "GET",
  "/healthz",
  () => ({
    ok: true,
    version: TENDER_VERSION,
    t3: T3_VERSION,
    machines: machines.list().length,
    providers: [...machines.providers.keys()],
    providersOff: [...machines.providers.keys()].filter((name) => !machines.providerEnabled(name)),
    defaultProvider: machines.defaultProvider,
    antigravitySignInKept: machines.hasAntigravitySignIn(),
    uptimeSecs: Math.floor((Date.now() - startedAt) / 1000),
  }),
  { public: true },
);
// The web panel: at /panel/ here (it asks for the API token), and at / on its own port.
const panel = new Panel(new URL("panel/", assetsDir));
router.add("GET", "/", ({ res }) => void (res.writeHead(302, { location: "/panel/" }), res.end()), { public: true });
router.add("GET", "/panel", ({ res }) => void (res.writeHead(302, { location: "/panel/" }), res.end()), { public: true });
const panelUrls = {
  /** The panel's own port, no token: what to open from a computer on the private network. */
  panelUrl: process.env.TENDER_PANEL_URL || null,
  /** The panel behind the API token (HTTPS when it is on). */
  tokenPanelUrl: config.httpsDomain
    ? `https://panel.${config.httpsDomain}${config.httpsPublicPort === 443 ? "" : `:${config.httpsPublicPort}`}/panel/`
    : `http://${config.publicHost}:${config.apiPort}/panel/`,
};
const deps = { machines, monitor, pairing: (id: string) => proxies.pairing(id), proxies, hub, costs, panelUrls, placement, events, feed };
registerApi(router, deps);
registerMcp(router, deps);

const authorized = (r: Parameters<Parameters<Router["handle"]>[2]>[0]) => {
  // A browser's EventSource cannot send headers: the live stream takes the token in its query.
  const token = bearer(r) ?? (r.url?.startsWith("/events?") ? (new URL(r.url, "http://tender").searchParams.get("token") ?? undefined) : undefined);
  return token !== undefined && safeEqual(token, apiToken);
};
const server = createServer((req, res) => {
  const path = (req.url ?? "/").split("?")[0]!;
  // The panel's files; its API calls go to /api/..., the same routes the CLI uses.
  if (req.method === "GET" && path.startsWith("/panel/") && panel.serve(path.slice("/panel/".length), res)) return;
  if (path.startsWith("/api/")) req.url = req.url!.slice(4);
  void router.handle(req, res, authorized);
});
server.requestTimeout = 15 * 60_000;
server.listen(config.apiPort, config.listenHost, () => {
  log("api.listening", { host: config.listenHost, port: config.apiPort, version: TENDER_VERSION, t3: T3_VERSION });
});
// The panel's own port: no token, like ccs-remote's dashboard. Compose publishes it only on the
// private network address (TENDER_PANEL_PORT).
const panelServer = createServer(panelHandler(panel, (req, res) => void router.handle(req, res, () => true)));
panelServer.requestTimeout = 15 * 60_000;
panelServer.listen(config.panelPort, config.listenHost, () => log("panel.listening", { port: config.panelPort, url: panelUrls.panelUrl }));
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
    // panel.<domain> is the API (and its web panel); every other name is a machine.
    route: (name) => (name === "panel" ? server : proxies.serverFor(name)),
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
  clearInterval(costSweep);
  clearInterval(diskSweep);
  clearTimeout(firstDiskSweep);
  front?.stop();
  panelServer.close();
  events.close();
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
