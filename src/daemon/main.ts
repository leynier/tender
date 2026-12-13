import { createServer } from "node:http";
import { join } from "node:path";
import { loadConfig, readSecret } from "./config.ts";
import { Store } from "./store.ts";
import { Router } from "./router.ts";
import { bearer, safeEqual } from "../shared/http.ts";
import { log } from "../shared/log.ts";
import { T3_VERSION } from "../policies/generated/rpc.ts";
import { TENDER_VERSION } from "../shared/version.ts";

const config = loadConfig();
const apiToken = readSecret(config, "api-token", true);
const store = new Store(join(config.dataDir, "tender.sqlite"));
const startedAt = Date.now();

const router = new Router();
router.add("GET", "/healthz", () => ({ ok: true, version: TENDER_VERSION, t3: T3_VERSION, uptimeSecs: Math.floor((Date.now() - startedAt) / 1000) }), {
  public: true,
});

const server = createServer((req, res) => {
  void router.handle(req, res, (r) => {
    const token = bearer(r);
    return token !== undefined && safeEqual(token, apiToken);
  });
});
server.listen(config.apiPort, config.listenHost, () => {
  log("api.listening", { host: config.listenHost, port: config.apiPort, version: TENDER_VERSION, t3: T3_VERSION });
});

const shutdown = (signal: string) => {
  log("shutdown", { signal });
  server.close();
  store.close();
  process.exit(0);
};
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
