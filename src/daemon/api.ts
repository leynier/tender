import type { Machines } from "./machines.ts";
import type { Monitor } from "./monitor.ts";
import type { Router } from "./router.ts";
import type { ProxyManager } from "./proxy/manager.ts";
import type { Hub } from "./hub.ts";
import { HttpError, readJson } from "../shared/http.ts";
import { T3_VERSION } from "../policies/generated/rpc.ts";
import { TENDER_VERSION } from "../shared/version.ts";

export interface ApiDeps {
  machines: Machines;
  monitor: Monitor;
  pairing: (machineId: string) => { pairingUrl: string; appLink: string; httpsPairingUrl: string | null; expiresAt: string };
  proxies: ProxyManager;
  hub: Hub;
}

/** The JSON API the CLI and the MCP server use. Each route calls one service method. */
export function registerApi(router: Router, { machines, monitor, pairing, proxies, hub }: ApiDeps) {
  router.add("GET", "/version", () => ({ version: TENDER_VERSION, t3: T3_VERSION }));

  router.add("GET", "/machines", () => ({
    machines: machines.list().map((row) => machines.view(row, monitor.status(row.id))),
  }));

  router.add("GET", "/machines/:id", ({ params }) => {
    const row = machines.get(params.id!);
    return machines.view(row, monitor.status(row.id));
  });

  router.add("POST", "/machines", async ({ req }) => {
    const body = await readJson<{ name?: string; size?: string }>(req);
    if (!body.name) throw new HttpError(400, "name is required", "bad_name");
    const row = await machines.create(body.name, body.size);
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

  router.add("GET", "/machines/:id/wakes", ({ params }) => ({ wakes: machines.wakes(params.id!) }));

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
