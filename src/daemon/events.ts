// Live updates for the web panel over Server-Sent Events: the machine list and the providers whenever they change
// (state, watchdog activity, links) and each new cost report. Clients get a snapshot first.

import type { IncomingMessage, ServerResponse } from "node:http";
import type { Costs } from "./costs.ts";
import type { Machines } from "./machines.ts";
import type { Monitor } from "./monitor.ts";

/** How often the machine list is compared with what clients last got (the watchdog polls every 5 s). */
const CHECK_MS = 1_000;
const HEARTBEAT_MS = 25_000;

export class Events {
  private readonly machines: Machines;
  private readonly monitor: Monitor;
  private readonly costs: Costs;
  private readonly clients = new Set<ServerResponse>();
  private last = "";
  private timer: NodeJS.Timeout | null = null;

  constructor(machines: Machines, monitor: Monitor, costs: Costs) {
    this.machines = machines;
    this.monitor = monitor;
    this.costs = costs;
    const soon = () => setImmediate(() => this.check());
    machines.on("changed", soon);
    machines.on("removed", soon);
    costs.onReport((report) => this.broadcast("costs", JSON.stringify(report)));
  }

  private snapshot() {
    return JSON.stringify({ providers: this.machines.providerViews(), machines: this.machines.list().map((row) => this.machines.view(row, this.monitor.status(row.id))) });
  }

  /** Sends the machine list to every client when it differs from the last one sent. */
  private check() {
    if (this.clients.size === 0) return;
    const now = this.snapshot();
    if (now === this.last) return;
    this.last = now;
    this.broadcast("machines", now);
  }

  private broadcast(event: string, data: string) {
    for (const res of this.clients) res.write(`event: ${event}\ndata: ${data}\n\n`);
  }

  /** Holds `res` open as an event stream until the client goes. */
  serve(req: IncomingMessage, res: ServerResponse) {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.write(`retry: 3000\nevent: machines\ndata: ${this.snapshot()}\n\n`);
    void this.costs.get().then(
      (report) => !res.writableEnded && res.write(`event: costs\ndata: ${JSON.stringify(report)}\n\n`),
      () => {},
    );
    this.clients.add(res);
    this.timer ??= setInterval(() => this.check(), CHECK_MS);
    const heartbeat = setInterval(() => res.write(": keep-alive\n\n"), HEARTBEAT_MS);
    req.on("close", () => {
      clearInterval(heartbeat);
      this.clients.delete(res);
      if (this.clients.size === 0 && this.timer) {
        clearInterval(this.timer);
        this.timer = null;
        this.last = "";
      }
    });
  }

  close() {
    for (const res of this.clients) res.end();
    this.clients.clear();
    if (this.timer) clearInterval(this.timer);
  }
}
