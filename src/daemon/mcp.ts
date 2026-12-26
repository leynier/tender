// A minimal MCP server (streamable HTTP, JSON responses, stateless) over the same services as the
// API, so agents in T3 can manage machines. Register it with T3's MCP settings using the API token.

import { deleteMachine } from "./deletion.ts";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ApiDeps } from "./api.ts";
import type { Router } from "./router.ts";
import { HttpError, readJson, sendJson } from "../shared/http.ts";
import { errorMessage, log } from "../shared/log.ts";
import { TENDER_VERSION } from "../shared/version.ts";
import { INVALID_PARAMS, RpcError, UNSUPPORTED, type EventFeed, type Occurrence } from "./feed.ts";
import { JOB_KEEP_MS, Jobs, type JobState, type Outcome } from "./jobs.ts";

type Json = any;

interface Tool {
  name: string;
  description: string;
  inputSchema: Json;
  run: (args: Json) => Promise<unknown> | unknown;
  /** Slow tools: how long to wait before answering with a job for wait_for_job. */
  waitMs?: number;
  /** What a pending answer adds, such as the machine being created. */
  pending?: (args: Json) => unknown;
}

// MCP clients give up on a tool call after about a minute; slow tools answer well before that.
const SLOW_WAIT_MS = 40_000;
/** With the tasks extension, how long a slow tool runs before its call answers as a task. */
const TASK_WAIT_MS = 1_500;
const TASK_POLL_MS = 3_000;

const MODERN = "2026-07-28";
const MCP = "io.modelcontextprotocol/";
const TASKS = `${MCP}tasks`;
const EVENTS = `${MCP}events`;
const METHOD_NOT_FOUND = -32601;
const HEADER_MISMATCH = -32020;
const UNSUPPORTED_PROTOCOL_VERSION = -32022;
const SERVER_INFO = { name: "tender", version: TENDER_VERSION };
/** Tools and event types change only with a new tender release. */
const CACHE = { ttlMs: 3_600_000, cacheScope: "private" };
const INSTRUCTIONS =
  "tender runs T3 Code machines on boat.dev or instabox.sh that sleep when idle. To run work on one, call acquire_machine, then delegate_task with the environmentId and projectId it returns. Slow tools (create_machine, acquire_machine, wake_machine, resize_machine, add_project, delete_machine) answer as MCP tasks when the client supports them, otherwise with a job for wait_for_job. The event machine.state_changed reports machines becoming ready (running), asleep or deleted.";

const machineArg = { machine: { type: "string", description: "Machine name or id" } };
const providerArg = {
  type: "string",
  enum: ["boat", "instabox"],
  description: "Cloud to use: boat or instabox. Omit for tender's default provider.",
};

export function registerMcp(router: Router, { machines, monitor, pairing, proxies, hub, costs, placement, feed }: ApiDeps) {
  const tools: Tool[] = [
    {
      name: "acquire_machine",
      description:
        "Get a cloud machine to run work on: call this before delegate_task instead of picking or creating machines yourself. tender picks a machine with a free agent slot (one that already has the project first, one with no agent on it before a shared one, awake before asleep), wakes it, links it into your T3 Code, clones the project onto it when needed, and creates a new machine only when every one is full and the machine limit allows. Returns environmentId and projectId to pass as delegate_task's target. Call it once per piece of work you delegate, so work spreads over machines.",
      inputSchema: {
        type: "object",
        properties: {
          project: { type: "string", description: "Project on the mini PC's T3 (name, id or owner/repo, see list_hub_projects) that the work needs" },
          size: { type: "string", enum: ["small", "default", "large", "xlarge"], description: "Smallest machine size that fits the work (default: default)" },
          provider: providerArg,
          reason: { type: "string", description: "What the work is, shown in the machine's wake log" },
        },
      },
      run: ({ project, size, reason, provider }) => placement.acquire({ project, size, reason, provider }),
      waitMs: SLOW_WAIT_MS,
    },
    {
      name: "machine_costs",
      description:
        "What machines cost today and this month (UTC), per machine and in total (deleted machines included), each provider's plan or credits, and budgets. With machine, also each recent wake's cost.",
      inputSchema: { type: "object", properties: machineArg },
      run: async ({ machine }) => (machine ? { ...(await costs.get()), wakes: await costs.wakes(machine) } : costs.get()),
    },
    {
      name: "set_machine_budget",
      description: "Set a machine's daily budget in dollars (null clears it). Past it, keep-awake holds are dropped so the machine can sleep; a running agent is never stopped.",
      inputSchema: { type: "object", properties: { ...machineArg, dollars: { type: ["number", "null"] } }, required: ["machine"] },
      run: ({ machine, dollars }) => machines.view(costs.setBudget(machine, dollars ?? null)),
    },
    {
      name: "list_machines",
      description: "List tender machines on their cloud providers with their state (running, sleeping, ...), size, provider and what their watchdog reports. blocked: why nothing can wake it (its provider is turned off or its plan is used up).",
      inputSchema: { type: "object", properties: {} },
      run: () => machines.list().map((row) => machines.view(row, monitor.status(row.id))),
    },
    {
      name: "set_provider",
      description:
        "Turn a cloud provider on or off for all of tender, only when the user asks for it. Off, nothing creates or wakes its machines and the awake ones go to sleep: idle ones now, one with an agent at work when it finishes. force stops those too, and their agents' work with them. A result with planRefusal is on but its plan is used up, so nothing starts; overage accepts extra billing until the plan renews, only when the user agrees to pay it.",
      inputSchema: {
        type: "object",
        properties: { provider: { type: "string", enum: ["boat", "instabox"] }, enabled: { type: "boolean" }, force: { type: "boolean" }, overage: { type: "boolean" } },
        required: ["provider", "enabled"],
      },
      run: ({ provider, enabled, force, overage }) => {
        if (typeof enabled !== "boolean") throw new HttpError(400, "enabled must be true or false", "bad_enabled");
        return machines.setProviderEnabled(provider, enabled, { force: force === true, overage: overage === true });
      },
    },
    {
      name: "create_machine",
      description:
        "Create a machine: a boat.dev or instabox.sh sandbox running T3 Code with Claude and Codex through ccs-remote. Answers in a few seconds with the machine still creating and a job; it is ready in about a minute, and wait_for_job with that job returns the machine and its pairing URL. Several machines can be created at once.",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", description: "lowercase letters, digits and dashes" },
          size: { type: "string", enum: ["small", "default", "large", "xlarge"] },
          provider: providerArg,
        },
        required: ["name"],
      },
      run: async ({ name, size, provider }) => {
        const row = await machines.create(name, size, provider);
        return { machine: machines.view(row), pairing: pairing(row.id) };
      },
      waitMs: 2000,
      pending: ({ name }) => {
        try {
          return { machine: machines.view(machines.get(name)) };
        } catch {
          return {};
        }
      },
    },
    {
      name: "wake_machine",
      description: "Wake a sleeping machine and wait until T3 answers on it.",
      inputSchema: { type: "object", properties: machineArg, required: ["machine"] },
      run: async ({ machine }) => machines.view(await machines.wake(machine, "mcp: wake_machine")),
      waitMs: SLOW_WAIT_MS,
    },
    {
      name: "sleep_machine",
      description: "Ask a machine to sleep now. Refused while an agent works on it, unless force is true (force stops it at once).",
      inputSchema: { type: "object", properties: { ...machineArg, force: { type: "boolean" } }, required: ["machine"] },
      run: ({ machine, force }) => machines.sleep(machine, { force: force === true }),
    },
    {
      name: "keep_awake",
      description: "Keep a machine awake for some hours (0 ends it; omit hours to keep it awake until it is stopped).",
      inputSchema: { type: "object", properties: { ...machineArg, hours: { type: "number" } }, required: ["machine"] },
      run: ({ machine, hours }) => machines.keepAwake(machine, hours === undefined ? null : Math.round(hours * 60)),
    },
    {
      name: "resize_machine",
      description: "Move a machine to another size. Refused while an agent works on it.",
      inputSchema: { type: "object", properties: { ...machineArg, size: { type: "string", enum: ["small", "default", "large", "xlarge"] } }, required: ["machine", "size"] },
      run: async ({ machine, size }) => machines.view(await machines.resize(machine, size)),
      waitMs: SLOW_WAIT_MS,
    },
    {
      name: "pair_machine",
      description: "A one-time pairing URL (15 minutes) to add a machine to T3 Code: Settings → Connections → Add environment.",
      inputSchema: { type: "object", properties: machineArg, required: ["machine"] },
      run: ({ machine }) => pairing(machines.get(machine).id),
    },
    {
      name: "machine_wakes",
      description: "Recent wakes of a machine and what caused each (an RPC, a route, scheduled work).",
      inputSchema: { type: "object", properties: machineArg, required: ["machine"] },
      run: ({ machine }) => machines.wakes(machine),
    },
    {
      name: "antigravity_sign_in",
      description: "Sign a machine's Antigravity in with the user's Google account: call without code to get Google's link for the user, then with the code Google shows them. New machines get the same sign-in.",
      inputSchema: { type: "object", properties: { ...machineArg, code: { type: "string" } }, required: ["machine"] },
      run: ({ machine, code }) => machines.antigravitySignIn(machine, code),
    },
    {
      name: "list_hub_projects",
      description: "Projects on the hub T3 (this computer) that add_project can copy to a machine: the ones with a git remote.",
      inputSchema: { type: "object", properties: {} },
      run: () => hub.projects(),
    },
    {
      name: "add_project",
      description: "Add a hub project to a machine, as T3 Code's \"Add to another machine\" does: cloned over HTTPS there, with its .env files. Returns once cloned; a project the machine already has is returned with existing true.",
      inputSchema: { type: "object", properties: { ...machineArg, project: { type: "string", description: "Project id, name, path or owner/repo on the hub" } }, required: ["machine", "project"] },
      run: ({ machine, project }) => hub.addProject(machine, project),
      waitMs: SLOW_WAIT_MS,
    },
    {
      name: "delete_machine",
      description:
        "Delete a machine and its cloud sandbox. Irreversible: the disk and its chats are gone. Wakes it to check first, and refuses while an agent works on it or its Git checkouts have uncommitted changes, stashes or commits on no remote. Then push that work, or ask the user before using force (saves a copy of it on tender's computer, whose path is returned, and deletes) or discard (deletes without checking).",
      inputSchema: { type: "object", properties: { ...machineArg, force: { type: "boolean" }, discard: { type: "boolean" } }, required: ["machine"] },
      run: ({ machine, force, discard }) => deleteMachine({ machines, hub }, machine, { force: force === true, discard: discard === true }),
      waitMs: SLOW_WAIT_MS,
    },
    {
      name: "wait_for_job",
      description: "Wait for a slow tool's result: tools that are still working after their wait answer with pending and a job. Waits up to 40 seconds; call it again while it answers pending.",
      inputSchema: { type: "object", properties: { job: { type: "string" } }, required: ["job"] },
      run: ({ job }) => collect(job, SLOW_WAIT_MS),
    },
  ];
  void proxies;

  const jobs = new Jobs();
  const collect = async (job: string, ms: number, pending?: () => unknown) => {
    const outcome = await jobs.wait(job, ms);
    if (!outcome) return { pending: true, job, message: "Still working: call wait_for_job with this job for the result.", ...(pending?.() as object) };
    if (!outcome.ok) throw outcome.error;
    return outcome.value;
  };

  /** A finished task as tasks/get reports it. */
  const taskView = (taskId: string, state: JobState) => ({
    taskId,
    status: state.outcome ? "completed" : "working",
    ...(state.outcome ? {} : { statusMessage: "Still working" }),
    createdAt: new Date(state.createdAt).toISOString(),
    lastUpdatedAt: new Date(state.updatedAt).toISOString(),
    // Kept an hour after it ends; unknown while it runs.
    ttlMs: state.outcome ? state.updatedAt - state.createdAt + JOB_KEEP_MS : null,
    pollIntervalMs: TASK_POLL_MS,
    ...(state.outcome ? { result: { resultType: "complete", ...outcomeResult(state.outcome) } } : {}),
  });

  /** tools/call. With the tasks extension, a slow tool still running after a moment answers as a task. */
  const callTool = async (m: Json, canTask: boolean) => {
    const tool = tools.find((t) => t.name === m.params?.name);
    if (!tool) throw new RpcError(INVALID_PARAMS, `unknown tool ${m.params?.name}`);
    const args = m.params?.arguments ?? {};
    if (tool.waitMs === undefined) return settle(() => tool.run(args));
    if (!canTask) return settle(() => collect(jobs.start(() => tool.run(args)), tool.waitMs!, tool.pending && (() => tool.pending!(args))));
    const id = jobs.start(() => tool.run(args));
    const outcome = await jobs.wait(id, TASK_WAIT_MS);
    if (outcome) return outcomeResult(outcome);
    return { ...taskView(id, jobs.get(id)!), resultType: "task", statusMessage: `${tool.name} is running` };
  };

  const known = (taskId: unknown) => {
    const state = typeof taskId === "string" ? jobs.get(taskId) : undefined;
    if (!state) throw new RpcError(INVALID_PARAMS, `unknown task ${String(taskId)}`);
    return state;
  };

  /** Methods of the 2026-07-28 revision. Returns the result, or STREAMED once it answered on its own. */
  const modern = async (m: Json, canTask: boolean, req: IncomingMessage, res: ServerResponse): Promise<unknown> => {
    switch (m.method) {
      case "server/discover":
        return {
          supportedVersions: [MODERN],
          capabilities: { tools: {}, extensions: { [TASKS]: {}, [EVENTS]: {} } },
          instructions: INSTRUCTIONS,
          ...CACHE,
        };
      case "tools/list":
        return { tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })), ...CACHE };
      case "tools/call":
        return callTool(m, canTask);
      case "tasks/get":
        return taskView(m.params.taskId, known(m.params?.taskId));
      case "tasks/cancel":
      case "tasks/update":
        // Nothing here asks for input, and work already started runs to its end.
        known(m.params?.taskId);
        return {};
      case "events/list":
        return { events: feed.descriptors(), ...CACHE };
      case "events/poll":
        return feed.poll(m.params ?? {});
      case "events/stream":
        streamEvents(feed, m, req, res);
        return STREAMED;
      case "events/subscribe":
      case "events/unsubscribe":
        throw new RpcError(UNSUPPORTED, "tender delivers events by push and poll, not webhook", { feature: "deliveryMode", value: "webhook" });
      default:
        throw new RpcError(METHOD_NOT_FOUND, `method not found: ${m.method}`);
    }
  };

  /** Methods of the earlier revisions (initialize handshake): no tasks or events, slow tools answer with a job. */
  const legacy = async (m: Json): Promise<unknown> => {
    switch (m.method) {
      case "initialize":
        return {
          protocolVersion: m.params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions: INSTRUCTIONS,
        };
      case "ping":
        return {};
      case "tools/list":
        return { tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) };
      case "tools/call":
        return callTool(m, false);
      default:
        throw new RpcError(METHOD_NOT_FOUND, `method not found: ${m.method}`);
    }
  };

  /** Answers one message: [HTTP status, JSON-RPC response], null for a notification, or STREAMED. */
  const reply = async (m: Json, req: IncomingMessage, res: ServerResponse): Promise<[number, Json] | null | typeof STREAMED> => {
    if (m?.id === undefined) return null;
    const meta = m.params?._meta ?? {};
    const version = meta[`${MCP}protocolVersion`];
    const isModern = version !== undefined || m.method === "server/discover";
    const error = (status: number, e: RpcError): [number, Json] => [
      status,
      { jsonrpc: "2.0", id: m.id, error: { code: e.code, message: e.message, ...(e.data === undefined ? {} : { data: e.data }) } },
    ];
    try {
      if (!isModern) return [200, { jsonrpc: "2.0", id: m.id, result: await legacy(m) }];
      if (version !== undefined && version !== MODERN) {
        return error(400, new RpcError(UNSUPPORTED_PROTOCOL_VERSION, "Unsupported protocol version", { supported: [MODERN], requested: version }));
      }
      const mismatch = headerMismatch(req, m, version);
      if (mismatch) return error(400, new RpcError(HEADER_MISMATCH, mismatch));
      const extensions = meta[`${MCP}clientCapabilities`]?.extensions ?? {};
      const client = meta[`${MCP}clientInfo`];
      if (m.method === "tools/call" || m.method?.startsWith("events/")) {
        log("mcp.call", { method: m.method, name: m.params?.name, client: client?.name, clientVersion: client?.version, tasks: TASKS in extensions, events: EVENTS in extensions });
      }
      const result = await modern(m, TASKS in extensions, req, res);
      if (result === STREAMED) return STREAMED;
      const body = result as Record<string, unknown>;
      return [200, { jsonrpc: "2.0", id: m.id, result: { resultType: "complete", ...body, _meta: { ...(body._meta as object), [`${MCP}serverInfo`]: SERVER_INFO } } }];
    } catch (e) {
      if (!(e instanceof RpcError)) throw e;
      return error(isModern && e.code === METHOD_NOT_FOUND ? 404 : 200, e);
    }
  };

  router.add("POST", "/mcp", async ({ req, res }) => {
    const message = await readJson<Json>(req);
    if (Array.isArray(message)) {
      // Batches are a legacy feature: answered together, no streams.
      const answers = [];
      for (const m of message) {
        const answer = m?.method === "events/stream" ? null : await reply(m, req, res);
        if (answer && answer !== STREAMED) answers.push(answer[1]);
      }
      if (answers.length === 0) return void (res.writeHead(202), res.end());
      return sendJson(res, 200, answers);
    }
    const answer = await reply(message, req, res);
    if (answer === STREAMED) return;
    if (answer === null) return void (res.writeHead(202), res.end());
    sendJson(res, answer[0], answer[1]);
  });
  router.add("GET", "/mcp", ({ res }) => {
    res.writeHead(405, { allow: "POST" });
    res.end();
  });
}

const STREAMED = Symbol("streamed");

/** Rejects a 2026-07-28 request whose routing headers disagree with its body. Absent headers pass. */
function headerMismatch(req: IncomingMessage, m: Json, version: string | undefined): string | undefined {
  const header = (name: string) => {
    const value = req.headers[name];
    return Array.isArray(value) ? value[0] : value;
  };
  const check = (name: string, expected: unknown) => {
    let actual = header(name);
    if (actual === undefined || expected === undefined) return undefined;
    const encoded = actual.match(/^=\?base64\?(.*)\?=$/i);
    if (encoded) actual = Buffer.from(encoded[1]!, "base64").toString("utf8");
    return actual === String(expected) ? undefined : `Header mismatch: ${name} is '${actual}', the body says '${String(expected)}'`;
  };
  return (
    check("mcp-protocol-version", version) ??
    check("mcp-method", m.method) ??
    (["tools/call", "events/poll", "events/stream"].includes(m.method) ? check("mcp-name", m.params?.name) : undefined)
  );
}

/** events/stream: an SSE response that stays open and carries one subscription's events. */
function streamEvents(feed: EventFeed, m: Json, req: IncomingMessage, res: ServerResponse) {
  const params = m.params ?? {};
  const filter = feed.filter(params.name, params.arguments); // Throws before the stream opens.
  const heartbeatMs = Math.max(5_000, Math.min(60_000, Number(params.heartbeatMs) || 15_000));
  const tag = { [`${MCP}subscriptionId`]: m.id };
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  const send = (method: string, body: object) => res.write(`data: ${JSON.stringify({ jsonrpc: "2.0", method, params: { ...body, _meta: tag } })}\n\n`);
  const deliver = (event: Occurrence) => filter(event) && send("notifications/events/event", { ...event, cursor: feed.cursorAfter(event) });
  const { events, truncated } = feed.since(params.cursor, params.maxAgeMs);
  const backlog = events.filter(filter);
  send("notifications/events/active", { cursor: backlog.length && !truncated ? params.cursor : feed.cursor(), truncated, heartbeatMs });
  backlog.forEach(deliver);
  const unsubscribe = feed.subscribe(deliver);
  const heartbeat = setInterval(() => send("notifications/events/heartbeat", { cursor: feed.cursor() }), heartbeatMs);
  const stop = () => {
    clearInterval(heartbeat);
    unsubscribe();
  };
  req.on("close", stop);
  res.on("close", stop);
}

const outcomeResult = (outcome: Outcome) =>
  outcome.ok
    ? { content: [{ type: "text", text: JSON.stringify(outcome.value, null, 2) }] }
    : { content: [{ type: "text", text: outcome.error instanceof HttpError ? outcome.error.message : errorMessage(outcome.error) }], isError: true };

/** Runs a tool to a CallToolResult: a failure is a tool error the model reads, not a protocol error. */
async function settle(run: () => unknown) {
  try {
    return outcomeResult({ ok: true, value: await run() });
  } catch (error) {
    return outcomeResult({ ok: false, error });
  }
}
