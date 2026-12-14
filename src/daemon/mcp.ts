// A minimal MCP server (streamable HTTP, JSON responses, stateless) over the same services as the
// API, so agents in T3 can manage machines. Register it with T3's MCP settings using the API token.

import type { ApiDeps } from "./api.ts";
import type { Router } from "./router.ts";
import { HttpError, readJson, sendJson } from "../shared/http.ts";
import { errorMessage } from "../shared/log.ts";
import { TENDER_VERSION } from "../shared/version.ts";
import { Jobs } from "./jobs.ts";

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

const machineArg = { machine: { type: "string", description: "Machine name or id" } };

export function registerMcp(router: Router, { machines, monitor, pairing, proxies, hub, costs, placement }: ApiDeps) {
  const tools: Tool[] = [
    {
      name: "acquire_machine",
      description:
        "Get a boat machine to run work on: call this before delegate_task instead of picking or creating machines yourself. tender picks a machine with a free agent slot (one that already has the project first, awake before asleep), wakes it, links it into your T3 Code, clones the project onto it when needed, and creates a new machine only when every one is full and the machine limit allows. Returns environmentId and projectId to pass as delegate_task's target. Call it once per piece of work you delegate, so work spreads over machines.",
      inputSchema: {
        type: "object",
        properties: {
          project: { type: "string", description: "Project on the mini PC's T3 (name, id or repository, see list_hub_projects) that the work needs" },
          size: { type: "string", enum: ["small", "default", "large", "xlarge"], description: "Smallest machine size that fits the work (default: default)" },
          reason: { type: "string", description: "What the work is, shown in the machine's wake log" },
        },
      },
      run: ({ project, size, reason }) => placement.acquire({ project, size, reason }),
      waitMs: SLOW_WAIT_MS,
    },
    {
      name: "machine_costs",
      description:
        "What machines cost on boat today and this month (UTC), per machine and in total (deleted machines included), the plan's remaining hours, and budgets. With machine, also each recent wake's cost.",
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
      description: "List tender machines on boat.dev with their state (running, sleeping, ...), size and what their watchdog reports.",
      inputSchema: { type: "object", properties: {} },
      run: () => machines.list().map((row) => machines.view(row, monitor.status(row.id))),
    },
    {
      name: "create_machine",
      description:
        "Create a machine: a boat sandbox running T3 Code with Claude and Codex through ccs-remote. Answers in a few seconds with the machine still creating and a job; it is ready in about a minute, and wait_for_job with that job returns the machine and its pairing URL. Several machines can be created at once.",
      inputSchema: {
        type: "object",
        properties: { name: { type: "string", description: "lowercase letters, digits and dashes" }, size: { type: "string", enum: ["small", "default", "large", "xlarge"] } },
        required: ["name"],
      },
      run: async ({ name, size }) => {
        const row = await machines.create(name, size);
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
      description: "Add a hub project to a machine, as T3 Code's \"Add to another machine\" does: cloned over HTTPS there, with its .env files. Returns once cloned.",
      inputSchema: { type: "object", properties: { ...machineArg, project: { type: "string", description: "Project id, name or path on the hub" } }, required: ["machine", "project"] },
      run: ({ machine, project }) => hub.addProject(machine, project),
      waitMs: SLOW_WAIT_MS,
    },
    {
      name: "delete_machine",
      description: "Delete a machine and its boat sandbox. Irreversible: the disk and its chats are gone.",
      inputSchema: { type: "object", properties: machineArg, required: ["machine"] },
      run: async ({ machine }) => {
        const row = machines.get(machine);
        await hub.unlink(row);
        await machines.remove(row.id);
        return { ok: true };
      },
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
  const call = (tool: Tool, args: Json) => {
    if (tool.waitMs === undefined) return tool.run(args);
    return collect(jobs.start(() => tool.run(args)), tool.waitMs, tool.pending && (() => tool.pending!(args)));
  };

  router.add("POST", "/mcp", async ({ req, res }) => {
    const message = await readJson<Json>(req);
    const reply = async (m: Json) => {
      if (m?.id === undefined) return null; // A notification: nothing to answer.
      const ok = (result: unknown) => ({ jsonrpc: "2.0", id: m.id, result });
      const err = (code: number, msg: string) => ({ jsonrpc: "2.0", id: m.id, error: { code, message: msg } });
      switch (m.method) {
        case "initialize":
          return ok({
            protocolVersion: m.params?.protocolVersion ?? "2025-06-18",
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: "tender", version: TENDER_VERSION },
          });
        case "ping":
          return ok({});
        case "tools/list":
          return ok({ tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
        case "tools/call": {
          const tool = tools.find((t) => t.name === m.params?.name);
          if (!tool) return err(-32602, `unknown tool ${m.params?.name}`);
          try {
            const result = await call(tool, m.params?.arguments ?? {});
            return ok({ content: [{ type: "text", text: JSON.stringify(result, null, 2) }] });
          } catch (error) {
            const message = error instanceof HttpError ? error.message : errorMessage(error);
            return ok({ content: [{ type: "text", text: message }], isError: true });
          }
        }
        default:
          return err(-32601, `method not found: ${m.method}`);
      }
    };
    const batch = Array.isArray(message) ? message : [message];
    const answers = (await Promise.all(batch.map(reply))).filter((a) => a !== null);
    if (answers.length === 0) {
      res.writeHead(202);
      res.end();
      return;
    }
    sendJson(res, 200, Array.isArray(message) ? answers : answers[0]);
  });
  router.add("GET", "/mcp", ({ res }) => {
    res.writeHead(405, { allow: "POST" });
    res.end();
  });
}
