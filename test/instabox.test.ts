import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { Instabox } from "../src/daemon/instabox.ts";
import { ProviderError } from "../src/daemon/provider.ts";

type Json = any;

interface Recorded {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: Json;
}

const readBody = (req: IncomingMessage) =>
  new Promise<string>((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });

/** A small stand-in for the instabox.sh API: one machine, one operation at a time. */
async function mockInstabox() {
  const requests: Recorded[] = [];
  const servers: Server[] = [];
  const machine: Json = {
    id: "m_test",
    name: "tender-dev",
    state: "running",
    spec: { vcpus: 4, memMiB: 8192, persistentDiskGiB: 20 },
    runtime: { ready: true },
    autoSuspendedAt: null,
    updatedAt: "2026-12-18T00:00:00Z",
    metadata: { app: "tender", machine: "m1" },
  };
  const operations = new Map<string, Json>();
  let nextOp = 1;
  const operation = (type: string, state = "succeeded", error: Json = null): Json => {
    const id = `op_${nextOp++}`;
    const op = { id, machineId: machine.id, type, state, error, createdAt: "2026-12-18T00:00:00Z", updatedAt: "2026-12-18T00:00:00Z" };
    operations.set(id, op);
    return op;
  };
  const reply = (res: ServerResponse, status: number, body?: unknown) => {
    if (body === undefined) return void (res.writeHead(status), res.end());
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://instabox");
    const text = await readBody(req);
    const body = text ? JSON.parse(text) : undefined;
    requests.push({ method: req.method!, path: url.pathname + url.search, headers: req.headers, body });
    const p = url.pathname;
    if (req.method === "POST" && p === "/v1/machines") {
      machine.name = body.name;
      machine.state = "running";
      machine.spec = { vcpus: body.vcpus, memMiB: body.memMiB, persistentDiskGiB: 20 };
      machine.metadata = body.metadata ?? {};
      return reply(res, 202, operation("create"));
    }
    if (req.method === "GET" && p === "/v1/machines") {
      return reply(res, 200, { machines: machine.state === "deleted" ? [] : [machine], nextCursor: null });
    }
    if (req.method === "GET" && p === "/v1/machines/m_test") {
      if (machine.state === "deleted") return reply(res, 404, { error: { code: "not_found", message: "no such sandbox", retryable: false } });
      return reply(res, 200, machine);
    }
    if (req.method === "DELETE" && p === "/v1/machines/m_test") {
      machine.state = "deleted";
      return reply(res, 202, operation("delete"));
    }
    if (req.method === "POST" && p === "/v1/machines/m_test/suspend") {
      machine.state = "suspended";
      machine.autoSuspendedAt = null;
      machine.updatedAt = "2026-12-18T01:00:00Z";
      return reply(res, 202, operation("suspend"));
    }
    if (req.method === "POST" && p === "/v1/machines/m_test/resume") {
      machine.state = "running";
      machine.runtime = { ready: true };
      machine.updatedAt = "2026-12-18T02:00:00Z";
      return reply(res, 202, operation("resume"));
    }
    if (req.method === "POST" && p === "/v1/machines/m_test/stop") {
      if (body?.discardMemory) machine.autoSuspendedAt = null;
      machine.state = "stopped";
      return reply(res, 202, operation("stop"));
    }
    if (req.method === "POST" && p === "/v1/machines/m_test/start") {
      if (body?.vcpus) machine.spec = { vcpus: body.vcpus, memMiB: body.memMiB, persistentDiskGiB: 20 };
      machine.state = "running";
      machine.runtime = { ready: true };
      machine.updatedAt = "2026-12-18T03:00:00Z";
      return reply(res, 202, operation("start"));
    }
    if (req.method === "POST" && p === "/v1/machines/m_test/exec") {
      // Leading newlines are the exec keepalive padding real responses carry.
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(`\n\n${JSON.stringify({ stdout: "provisioned\n", stderr: "", exitCode: 0, timedOut: false, truncated: false })}`);
    }
    if (req.method === "POST" && p === "/v1/machines/m_test/ports") {
      return reply(res, 201, { id: "p1", machineId: "m_test", port: body.port, name: body.name, url: `https://${body.port}-test.instabox.test/`, access: "public", createdAt: "2026-12-18T00:00:00Z" });
    }
    if (req.method === "GET" && p === "/v1/machines/m_test/usage") {
      return reply(res, 200, { from: url.searchParams.get("from"), to: url.searchParams.get("to"), runningSeconds: 3600, vcpuSeconds: 14400, memGiBSeconds: 28800, diskGiBSeconds: 72000, egressBytes: 0 });
    }
    if (req.method === "GET" && p === "/v1/usage/machines") {
      const offset = Number(url.searchParams.get("offset") ?? 0);
      const rows = [
        { id: "m_test", name: "tender-dev", metadata: { app: "tender" }, free: false, runningSeconds: 3600, vcpuSeconds: 14400, memGiBSeconds: 28800, computeUSD: 0.034, diskUSD: 0, egressUSD: 0 },
        { id: "m_old", name: "tender-old", metadata: { app: "tender" }, free: false, deletedAt: "2026-12-17T00:00:00Z", runningSeconds: 1800, vcpuSeconds: 7200, memGiBSeconds: 14400, computeUSD: 0.017, diskUSD: 0, egressUSD: 0 },
      ];
      if (!url.searchParams.getAll("metadata").includes("app:tender")) return reply(res, 200, { from: "", to: "", total: 0, machines: [] });
      return reply(res, 200, { from: "", to: "", total: rows.length, machines: rows.slice(offset, offset + 1) });
    }
    if (req.method === "GET" && p === "/v1/usage") {
      return reply(res, 200, {
        org: { id: "org_1", name: "personal", tier: "pro", kind: "personal" },
        cost: { costUSD: 1.23, allowanceUSD: 20, creditsUSD: 5, creditRemainingUSD: 18.77, periodEnd: "2027-01-01T00:00:00Z" },
      });
    }
    const opMatch = p.match(/^\/v1\/operations\/(.+)$/);
    if (req.method === "GET" && opMatch) {
      const op = operations.get(opMatch[1]!);
      return op ? reply(res, 200, op) : reply(res, 404, { error: { code: "not_found", message: "no operation" } });
    }
    return reply(res, 404, { error: { code: "not_found", message: `no route ${req.method} ${p}` } });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { baseUrl, requests, machine, operation, servers, client: new Instabox("ibk_test", baseUrl) };
}

const opened: Server[] = [];
afterEach(() => {
  for (const s of opened.splice(0)) s.close();
});

describe("Instabox provider", () => {
  it("creates a machine from the template at the named size and metadata, and reads its states", async () => {
    const api = await mockInstabox();
    opened.push(...api.servers);
    const created = await api.client.create({
      name: "tender-dev",
      size: "large",
      labels: { app: "tender", machine: "m1" },
      idempotencyKey: "tender-m1",
    });
    expect(created.id).toBe("m_test");
    const post = api.requests.find((r) => r.method === "POST" && r.path === "/v1/machines")!;
    expect(post.headers["x-api-key"]).toBe("ibk_test");
    expect(post.headers["idempotency-key"]).toBe("tender-m1");
    expect(post.body).toMatchObject({ name: "tender-dev", templateId: "agent-browser", vcpus: 8, memMiB: 16384, metadata: { app: "tender", machine: "m1" } });
    const sandbox = await api.client.get("m_test");
    expect(sandbox).toMatchObject({ state: "running", size: "large", paused: false });
    expect(await api.client.list()).toHaveLength(1);
  });

  it("sleeps by pausing, resumes warm, and stops to change size", async () => {
    const api = await mockInstabox();
    opened.push(...api.servers);
    await api.client.sleep("m_test");
    expect(api.machine.state).toBe("suspended");
    expect((await api.client.get("m_test")).stoppedAt).toBe("2026-12-18T01:00:00Z");
    await api.client.resume("m_test");
    expect(api.machine.state).toBe("running");
    expect(api.requests.some((r) => r.path === "/v1/machines/m_test/resume")).toBe(true);

    await api.client.sleep("m_test");
    await api.client.resume("m_test", { size: "small" });
    const stop = api.requests.findLast((r) => r.path === "/v1/machines/m_test/stop")!;
    expect(stop.body).toEqual({ discardMemory: true });
    const start = api.requests.findLast((r) => r.path === "/v1/machines/m_test/start")!;
    expect(start.body).toEqual({ vcpus: 2, memMiB: 4096 });
    expect(api.machine.spec).toMatchObject({ vcpus: 2, memMiB: 4096 });
  });

  it("runs provisioning scripts over exec, publishes ports, and deletes with confirmation", async () => {
    const api = await mockInstabox();
    opened.push(...api.servers);
    const result = await api.client.exec("m_test", "echo ok", { timeoutSecs: 600 });
    expect(result).toMatchObject({ success: true, exitCode: 0, stdout: "provisioned\n", timedOut: false });
    const exec = api.requests.find((r) => r.path === "/v1/machines/m_test/exec")!;
    expect(exec.headers["x-instabox-exec-keepalive"]).toBe("1");
    expect(exec.body).toMatchObject({ cmd: "bash -s", stdin: "echo ok", timeoutSeconds: 600 });

    expect(await api.client.host("m_test", 3773, "t3")).toBe("https://3773-test.instabox.test");
    expect(api.requests.find((r) => r.path === "/v1/machines/m_test/ports")!.body).toMatchObject({ port: 3773, name: "t3" });

    await api.client.delete("m_test");
    const del = api.requests.find((r) => r.method === "DELETE")!;
    expect(del.headers["x-confirm-delete"]).toBe("m_test");
    expect(await api.client.list()).toEqual([]);
    await api.client.delete("m_test"); // already gone: a retry or the reaper finishes quietly
  });

  it("meters usage from raw vCPU and memory seconds, across pages and deleted machines", async () => {
    const api = await mockInstabox();
    opened.push(...api.servers);
    const usage = await api.client.usage("m_test", new Date("2026-12-01T00:00:00Z"), new Date("2026-12-02T00:00:00Z"));
    expect(usage.seconds).toBe(3600);
    expect(usage.dollars).toBeCloseTo(0.034, 9);
    const total = await api.client.usageByLabel("app", "tender", new Date("2026-12-01T00:00:00Z"));
    expect(total.seconds).toBe(3600 + 1800);
    expect(total.dollars).toBeCloseTo(0.051, 9);
    const account = await api.client.account();
    expect(account).toMatchObject({ provider: "instabox", tier: "pro", planDollars: 20, walletDollars: 5, monthSpendDollars: 1.23 });
  });

  it("reports provider errors with their code and retryability", async () => {
    const api = await mockInstabox();
    opened.push(...api.servers);
    api.machine.state = "deleted";
    await expect(api.client.get("m_test")).rejects.toMatchObject({ providerCode: "not_found", providerStatus: 404, retryable: false });
    try {
      await api.client.get("m_test");
    } catch (error) {
      expect(error).toBeInstanceOf(ProviderError);
    }
  });
});
