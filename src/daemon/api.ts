import type { EventFeed } from "./feed.ts";
import type { Machines } from "./machines.ts";
import type { Monitor } from "./monitor.ts";
import type { Router } from "./router.ts";
import type { ProxyManager } from "./proxy/manager.ts";
import type { Hub } from "./hub.ts";
import type { Costs } from "./costs.ts";
import type { Placement } from "./placement.ts";
import type { Events } from "./events.ts";
import { HttpError, readJson, safeEqual } from "../shared/http.ts";
import { T3_VERSION } from "../policies/generated/rpc.ts";
import { TENDER_VERSION } from "../shared/version.ts";

export interface ApiDeps {
  machines: Machines;
  monitor: Monitor;
  pairing: (machineId: string) => { pairingUrl: string; appLink: string; httpsPairingUrl: string | null; expiresAt: string };
  proxies: ProxyManager;
  hub: Hub;
  costs: Costs;
  /** Where the web panel is served: its own port (no token) and behind the API token. */
  panelUrls: { panelUrl: string | null; tokenPanelUrl: string };
  placement: Placement;
  events: Events;
  /** MCP Events: machine state changes. */
  feed: EventFeed;
}

/** The JSON API the CLI and the MCP server use. Each route calls one service method. */
export function registerApi(router: Router, { machines, monitor, pairing, proxies, hub, costs, panelUrls, placement, events }: ApiDeps) {
  router.add("GET", "/version", () => ({
    version: TENDER_VERSION,
    t3: T3_VERSION,
    providers: [...machines.providers.keys()],
    defaultProvider: machines.defaultProvider,
    ...panelUrls,
  }));

  router.add("GET", "/machines", () => ({
    machines: machines.list().map((row) => machines.view(row, monitor.status(row.id))),
  }));

  router.add("GET", "/machines/:id", ({ params }) => {
    const row = machines.get(params.id!);
    return machines.view(row, monitor.status(row.id));
  });

  router.add("POST", "/machines", async ({ req }) => {
    const body = await readJson<{ name?: string; size?: string; provider?: string }>(req);
    if (!body.name) throw new HttpError(400, "name is required", "bad_name");
    const row = await machines.create(body.name, body.size, body.provider);
    return { machine: machines.view(row), pairing: pairing(row.id) };
  });

  router.add("POST", "/machines/:id/pairing", ({ params }) => pairing(machines.get(params.id!).id));

  router.add("POST", "/machines/:id/wake", async ({ params }) => machines.view(await machines.wake(params.id!, "api: wake")));

  router.add("POST", "/machines/:id/sleep", async ({ params, req }) => {
    const body = await readJson<{ force?: boolean }>(req);
    return machines.sleep(params.id!, { force: body.force === true });
  });

  router.add("POST", "/machines/:id/keep-awake", async ({ params, req }) => {
    const body = await readJson<{ minutes?: number | null; hours?: number }>(req);
    const minutes = body.hours !== undefined ? Math.round(body.hours * 60) : body.minutes === undefined ? null : body.minutes;
    return machines.keepAwake(params.id!, minutes);
  });

  router.add("POST", "/machines/:id/resize", async ({ params, req }) => {
    const body = await readJson<{ size?: string }>(req);
    if (!body.size) throw new HttpError(400, "size is required", "bad_size");
    return machines.view(await machines.resize(params.id!, body.size));
  });

  router.add("POST", "/machines/:id/reprovision", async ({ params }) => {
    const row = machines.get(params.id!);
    if (row.state !== "running") throw new HttpError(409, "wake the machine first", "not_running");
    return machines.view(await machines.reprovision(row));
  });

  router.add("GET", "/machines/:id/wakes", async ({ params, url }) => ({
    wakes: url.searchParams.has("costs") ? await costs.wakes(params.id!) : machines.wakes(params.id!),
  }));

  router.add("GET", "/events", ({ req, res }) => events.serve(req, res));

  router.add("POST", "/acquire", async ({ req }) => {
    const body = await readJson<{ project?: string; size?: string; reason?: string; provider?: string }>(req);
    return placement.acquire(body);
  });

  // A machine's watchdog asks tender to sleep it, authenticated with the machine's watchdog secret.
  // InstaBox machines have no provider credential of their own, so this is how their watchdog sleeps.
  router.add(
    "POST",
    "/internal/machines/:id/sleep",
    async ({ req, params }) => {
      const row = machines.get(params.id!);
      const auth = req.headers.authorization ?? "";
      const secret = row.watchdogSecret ?? "";
      if (!secret || !auth.startsWith("Bearer ") || !safeEqual(auth.slice(7), secret)) {
        throw new HttpError(401, "unauthorized", "unauthorized");
      }
      return machines.watchdogStop(row.id);
    },
    { public: true },
  );

  router.add("GET", "/costs", async ({ url }) => (url.searchParams.has("fresh") ? costs.refresh() : costs.get()));

  router.add("GET", "/machines/:id/costs", ({ params }) => ({ days: costs.history(params.id!) }));

  router.add("POST", "/machines/:id/budget", async ({ params, req }) => {
    const body = await readJson<{ dollars?: number | null }>(req);
    return machines.view(costs.setBudget(params.id!, body.dollars ?? null));
  });

  router.add("GET", "/machines/:id/clients", ({ params }) => {
    const row = machines.get(params.id!);
    return { connected: proxies.clients(row.id), clients: proxies.auth.clients(row.id) };
  });

  router.add("DELETE", "/machines/:id/clients/:client", ({ params }) => {
    const row = machines.get(params.id!);
    const revoked = proxies.auth.revoke(row.id, params.client!);
    if (revoked === 0) throw new HttpError(404, "no such client", "client_not_found");
    return { revoked };
  });

  router.add("DELETE", "/signin/antigravity", () => machines.forgetAntigravitySignIn());

  router.add("POST", "/machines/:id/signin/antigravity", async ({ params, req }) => {
    const body = await readJson<{ code?: string }>(req);
    return machines.antigravitySignIn(params.id!, body.code);
  });

  router.add("GET", "/hub/projects", async () => ({ projects: await hub.projects() }));

  router.add("POST", "/machines/:id/projects", async ({ params, req }) => {
    const body = await readJson<{ project?: string }>(req);
    if (!body.project) throw new HttpError(400, "project is required", "bad_project");
    return hub.addProject(params.id!, body.project);
  });

  router.add("POST", "/machines/:id/link", async ({ params }) => {
    const row = machines.get(params.id!);
    if (row.state !== "running") throw new HttpError(409, "wake the machine first", "not_running");
    const links = await hub.ensureLinked(row, true);
    return { ...machines.view(machines.get(row.id)), links };
  });

  router.add("DELETE", "/machines/:id", async ({ params }) => {
    const row = machines.get(params.id!);
    await hub.unlink(row);
    await machines.remove(row.id);
    return { ok: true };
  });
}
