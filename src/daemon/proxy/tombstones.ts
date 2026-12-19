// What stays of a deleted machine: T3 Code keeps an environment it connected to until the user
// removes it on that device, and tender cannot reach into the app to do it. So tender keeps
// answering at the machine's addresses (its HTTPS name and, while no other machine takes it, its
// port) as the T3 server does for a revoked device: the descriptor, labelled "(deleted)", then
// 401 session_revoked for everything else. The app then says the device's access was revoked
// instead of reconnecting forever, and the user knows which entry to remove.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import type { Duplex } from "node:stream";
import { errorMessage, log } from "../../shared/log.ts";
import { CORS_HEADERS } from "./server.ts";

type Json = any;

export interface Tombstone {
  name: string;
  port: number;
  /** The machine's last descriptor, so the app sees the environment it saved. */
  descriptor: Json;
  deletedAt: number;
}

interface KeyValue {
  get(key: string): string | undefined;
  set(key: string, value: string): void;
}

const KEY = "tombstones";
/** Long enough for a device left closed for weeks to show it; then the addresses go quiet. */
export const TOMBSTONE_KEEP_MS = 60 * 24 * 60 * 60_000;

/** The body the T3 server sends for a revoked device session. */
export const revokedBody = () => ({
  _tag: "EnvironmentAuthInvalidError",
  code: "auth_invalid",
  reason: "invalid_credential",
  credentialFailureReason: "session_revoked",
  traceId: `tender-deleted-${randomBytes(6).toString("hex")}`,
});

/** Answers one request for a deleted machine. */
export function answerDeleted(tombstone: Tombstone, req: IncomingMessage, res: ServerResponse) {
  const path = (req.url ?? "/").split("?")[0];
  if (req.method === "OPTIONS") {
    res.writeHead(204, CORS_HEADERS);
    return void res.end();
  }
  if (path === "/.well-known/t3/environment" && req.method === "GET") {
    const descriptor = { ...tombstone.descriptor, label: `${tombstone.name} (deleted)` };
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store", ...CORS_HEADERS });
    return void res.end(JSON.stringify(descriptor));
  }
  res.writeHead(401, { "content-type": "application/json", "cache-control": "no-store", ...CORS_HEADERS });
  res.end(JSON.stringify(revokedBody()));
}

/** Refuses a WebSocket upgrade the way T3 refuses a revoked session. */
export function refuseUpgrade(socket: Duplex) {
  const body = JSON.stringify(revokedBody());
  socket.end(
    `HTTP/1.1 401 Unauthorized\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`,
  );
}

export class Tombstones {
  private readonly kv: KeyValue;
  private readonly keepMs: number;
  /** Handlers the HTTPS front emits a deleted machine's requests on, by name. */
  private readonly fronts = new Map<string, Server>();
  /** Direct listeners on the deleted machines' ports, by port. */
  private readonly listeners = new Map<number, Server>();
  private listenHost = "0.0.0.0";

  constructor(kv: KeyValue, keepMs = TOMBSTONE_KEEP_MS) {
    this.kv = kv;
    this.keepMs = keepMs;
  }

  list(): Tombstone[] {
    try {
      const all = JSON.parse(this.kv.get(KEY) ?? "[]") as Tombstone[];
      const live = all.filter((t) => Date.now() - t.deletedAt < this.keepMs);
      if (live.length !== all.length) this.save(live);
      return live;
    } catch {
      return [];
    }
  }

  private save(all: Tombstone[]) {
    this.kv.set(KEY, JSON.stringify(all));
  }

  get(name: string) {
    return this.list().find((t) => t.name === name);
  }

  /** Remembers a deleted machine. Without a descriptor the app could not tell it apart, so nothing is kept. */
  add(tombstone: Tombstone) {
    if (!tombstone.descriptor) return;
    this.save([...this.list().filter((t) => t.name !== tombstone.name && t.port !== tombstone.port), tombstone]);
    void this.listen(tombstone);
    log("tombstone.added", { name: tombstone.name, port: tombstone.port });
  }

  /** A new machine took this name: its own proxy answers there now. */
  forgetName(name: string) {
    const gone = this.list().filter((t) => t.name === name);
    if (gone.length === 0) return;
    this.save(this.list().filter((t) => t.name !== name));
    for (const t of gone) this.releasePort(t.port);
  }

  /** A new machine needs this port: the deleted one stops answering on it (its name still does). */
  releasePort(port: number) {
    const server = this.listeners.get(port);
    if (!server) return Promise.resolve();
    this.listeners.delete(port);
    return new Promise<void>((resolve) => server.close(() => resolve()));
  }

  /** The HTTPS front's handler for a deleted machine's name, if one is remembered. */
  serverFor(name: string): Server | undefined {
    if (!this.get(name)) {
      this.fronts.delete(name);
      return undefined;
    }
    let server = this.fronts.get(name);
    if (!server) {
      server = createServer((req, res) => {
        const current = this.get(name);
        if (current) return answerDeleted(current, req, res);
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("no such machine\n");
      });
      server.on("upgrade", (_req, socket) => refuseUpgrade(socket));
      this.fronts.set(name, server);
    }
    return server;
  }

  async start(listenHost: string, portInUse: (port: number) => boolean) {
    this.listenHost = listenHost;
    for (const t of this.list()) if (!portInUse(t.port)) await this.listen(t);
  }

  private async listen(tombstone: Tombstone) {
    if (this.listeners.has(tombstone.port)) return;
    const server = createServer((req, res) => {
      const current = this.get(tombstone.name);
      if (current?.port === tombstone.port) return answerDeleted(current, req, res);
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("no such machine\n");
    });
    server.on("upgrade", (_req, socket) => refuseUpgrade(socket));
    this.listeners.set(tombstone.port, server);
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(tombstone.port, this.listenHost, () => resolve());
      });
    } catch (error) {
      this.listeners.delete(tombstone.port);
      log("tombstone.listen_failed", { name: tombstone.name, port: tombstone.port, error: errorMessage(error) });
    }
  }

  stop() {
    for (const server of this.listeners.values()) server.close();
    this.listeners.clear();
  }
}
