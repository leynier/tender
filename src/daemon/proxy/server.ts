// One HTTP and WebSocket server per machine, at the root path T3 Code requires. Towards T3 Code it
// is its own auth server; towards the machine it uses the machine's long-lived bearer token.

import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import type { Duplex } from "node:stream";
import WebSocket, { WebSocketServer } from "ws";
import type { ProxyAuth } from "./auth.ts";
import { CLIENT_TOKEN_TTL_SECS } from "./auth.ts";
import type { MachineRuntime } from "./runtime.ts";
import { Session } from "./session.ts";
import { flagsFromQuery } from "./threads.ts";
import { randomToken, readBody, sendJson } from "../../shared/http.ts";
import { errorMessage, log } from "../../shared/log.ts";

type Json = any;

export const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "authorization, b3, traceparent, content-type, dpop, x-t3-orchestration-protocol",
  "access-control-max-age": "600",
  // Chrome's Private Network Access: an https page (app.t3.codes) reaching a private address.
  "access-control-allow-private-network": "true",
};
/** Capabilities that would make clients pair with DPoP keys the proxy does not verify. */
const STRIPPED_CAPABILITIES = ["sessionKeyPairing", "accessTokenRenewal"];
const HOP_HEADERS = new Set(["host", "connection", "keep-alive", "upgrade", "proxy-connection", "transfer-encoding", "te", "trailer"]);

export class MachineProxy {
  readonly server: Server;
  private readonly m: MachineRuntime;
  private readonly auth: ProxyAuth;
  private readonly wss = new WebSocketServer({ noServer: true, perMessageDeflate: true });
  private readonly sessions = new Set<Session>();
  readonly port: number;

  constructor(machine: MachineRuntime, auth: ProxyAuth, port: number) {
    this.m = machine;
    this.auth = auth;
    this.port = port;
    this.server = createServer((req, res) => {
      this.handle(req, res).catch((error) => {
        log("proxy.http_error", { id: this.m.id, path: req.url, error: errorMessage(error) });
        if (!res.headersSent) sendJson(res, 502, { error: "proxy_error", message: errorMessage(error) }, CORS_HEADERS);
        else res.destroy();
      });
    });
    this.server.on("upgrade", (req, socket, head) => {
      this.upgrade(req, socket, head).catch((error) => {
        log("proxy.upgrade_error", { id: this.m.id, path: req.url, error: errorMessage(error) });
        socket.destroy();
      });
    });
  }

  listen(host: string): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.port, host, () => {
        this.server.off("error", reject);
        resolve();
      });
    });
  }

  close() {
    for (const client of this.wss.clients) client.close(1012, "proxy stopping");
    this.server.close();
    this.server.closeAllConnections();
  }

  clientCount() {
    return this.sessions.size;
  }

  private clientToken(req: IncomingMessage): string | undefined {
    const header = req.headers.authorization;
    const match = header?.match(/^(?:Bearer|DPoP)\s+(.+)$/i);
    return match?.[1]?.trim();
  }

  private authorized(req: IncomingMessage) {
    return this.auth.checkToken(this.m.id, this.clientToken(req));
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://proxy");
    const path = url.pathname;
    if (req.method === "OPTIONS") {
      res.writeHead(204, CORS_HEADERS);
      res.end();
      return;
    }
    if (path === "/.well-known/t3/environment" && req.method === "GET") return this.descriptor(res);
    if (path === "/oauth/token" && req.method === "POST") return this.token(req, res);
    if (path === "/pair" || path === "/") {
      // The pairing URL's page: the T3 Code app reads the fragment itself.
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8", ...CORS_HEADERS });
      res.end("tender proxy for a T3 Code machine. Add this address in T3 Code: Settings → Connections.\n");
      return;
    }
    if (path === "/api/auth/session" && req.method === "GET") return this.session(req, res);
    const ticketUse = path.match(/^\/api\/auth\/websocket-ticket(?:\/(rpc|media))?$/);
    if (ticketUse && req.method === "POST") {
      if (!this.authorized(req)) return sendJson(res, 401, { error: "unauthorized" }, CORS_HEADERS);
      const use = (ticketUse[1] as "rpc" | "media" | undefined) ?? "any";
      return sendJson(res, 200, this.auth.mintTicket(this.m.id, use), CORS_HEADERS);
    }
    if (path === "/api/observability/v1/traces") {
      await readBody(req, 50_000_000).catch(() => {});
      res.writeHead(200, CORS_HEADERS);
      res.end();
      return;
    }

    if (path === "/api/peer-link/client-pairing" && req.method === "POST") return this.clientPairing(req, res, url);
    // Linking from another T3 server (the hub): the machine issues tokens only for its own /mcp.
    if ((path === "/oauth/mcp/decision" || path === "/oauth/mcp/token") && req.method === "POST") return this.linkStep(req, res, url, path);
    if (path === "/mcp" && req.method === "POST" && this.m.power() !== "running") {
      const body = await readBody(req, 10_000_000);
      const handled = this.mcpHandshake(body, res);
      if (handled) return;
      await this.m.wakeForRequest("a linked T3 server");
      return this.passthrough(req, res, url, { keepAuthorization: true, body });
    }

    // Reading a linked thread from another T3 server (the hub): it sends the link token the machine
    // issued, so the machine checks it. Asleep, only a token captured when it linked wakes it.
    if (path.startsWith("/api/links/") && req.method === "GET") {
      if (this.m.power() !== "running") {
        if (!this.auth.checkLinkToken(this.m.id, this.clientToken(req))) return sendJson(res, 401, { error: "unauthorized" }, CORS_HEADERS);
        await this.m.wakeForRequest("a linked thread read");
      }
      return this.passthrough(req, res, url, { keepAuthorization: true });
    }

    // Asset and attachment URLs carry their own token; MCP carries upstream-issued tokens.
    const ownToken = /^\/api\/(assets|attachments\/upload)\//.test(path);
    const mcp = path === "/mcp" || path.startsWith("/oauth/mcp/") || path.startsWith("/.well-known/oauth-");
    const mediaTicket = url.searchParams.get("wsTicket");
    const allowed =
      ownToken || mcp || this.authorized(req) || (mediaTicket !== null && this.auth.checkTicket(this.m.id, mediaTicket, "media"));
    if (!allowed) return sendJson(res, 401, { error: "unauthorized" }, CORS_HEADERS);

    const asleep = this.m.power() !== "running";
    if (asleep) {
      // Live streams never wake a machine: T3 Code retries them on its own.
      if (/^\/api\/(device-hub|preview-stream)\//.test(path)) return sendJson(res, 503, { error: "machine_asleep" }, CORS_HEADERS);
      if (path.startsWith("/api/assets/")) return sendJson(res, 503, { error: "machine_asleep" }, CORS_HEADERS);
      if (path === "/api/orchestration/shell" && req.method === "GET") {
        const capture = this.m.freshCapture();
        if (capture) return sendJson(res, 200, capture.shell, CORS_HEADERS);
      }
      const bounded = path.match(/^\/api\/orchestration\/threads\/([^/]+)\/bounded$/);
      if (bounded && req.method === "GET") {
        const capture = this.m.freshCapture();
        const body = capture ? this.m.storedThread(capture, decodeURIComponent(bounded[1]!), flagsFromQuery(url.searchParams)) : null;
        if (body) {
          res.writeHead(200, { "content-type": "application/json", ...CORS_HEADERS });
          res.end(body);
          return;
        }
      }
      if (path === "/api/voice/status" && req.method === "GET" && this.m.cache.data.voiceStatus) {
        return sendJson(res, 200, this.m.cache.data.voiceStatus, CORS_HEADERS);
      }
      await this.m.wakeForRequest(`${req.method} ${path}`);
    }
    if (path === "/api/voice/status" && req.method === "GET") return this.recordVoiceStatus(req, res, url);
    return this.passthrough(req, res, url, { keepAuthorization: mcp || ownToken });
  }

  /** Reads the descriptor while the machine runs, so it can be served while it sleeps. */
  async refreshDescriptor() {
    const upstream = this.m.upstream();
    if (!upstream || this.m.power() !== "running") return;
    try {
      const live = await fetch(`${upstream.url}/.well-known/t3/environment`, { signal: AbortSignal.timeout(5000) });
      if (!live.ok) return;
      const body = (await live.json()) as Json;
      for (const cap of STRIPPED_CAPABILITIES) if (body?.capabilities) delete body.capabilities[cap];
      this.m.cache.data.descriptor = body;
      this.m.cache.save();
    } catch {}
  }

  /** The descriptor, live when awake, cached otherwise: T3 Code checks it before every connect. */
  private async descriptor(res: ServerResponse) {
    await this.refreshDescriptor();
    const cached = this.m.cache.data.descriptor;
    // Never 404 while asleep: that blocks the client until a manual retry.
    if (!cached) return sendJson(res, 503, { error: "descriptor_unavailable" }, CORS_HEADERS);
    return sendJson(res, 200, cached, CORS_HEADERS);
  }

  /** Pairing: spends a one-time code and returns a long-lived proxy token. */
  private async token(req: IncomingMessage, res: ServerResponse) {
    const form = new URLSearchParams((await readBody(req, 64_000)).toString("utf8"));
    const code = form.get("subject_token") ?? "";
    const label = [form.get("client_label"), form.get("client_device_type"), form.get("client_os")].filter(Boolean).join(" · ") || "T3 Code";
    const token = this.auth.redeemPairingCode(this.m.id, code, label);
    if (!token) return sendJson(res, 400, { error: "invalid_grant", error_description: "pairing code invalid or expired" }, CORS_HEADERS);
    log("proxy.paired", { id: this.m.id, label });
    const scopes = this.m.cache.data.authSession?.scopes;
    return sendJson(
      res,
      200,
      {
        access_token: token,
        issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
        token_type: "Bearer",
        expires_in: CLIENT_TOKEN_TTL_SECS,
        scope: Array.isArray(scopes) && scopes.length ? scopes.join(" ") : "orchestration:read orchestration:operate",
      },
      CORS_HEADERS,
    );
  }

  /** The proxy session's own state upstream, cached; never 401 for a sleeping machine. */
  private async session(req: IncomingMessage, res: ServerResponse) {
    await this.refreshAuthSession();
    const cached = this.m.cache.data.authSession;
    if (!this.authorized(req)) {
      return sendJson(res, 200, { authenticated: false, auth: cached?.auth ?? { policy: "remote-reachable", bootstrapMethods: ["one-time-token"], sessionMethods: ["bearer-access-token"], sessionCookieName: "t3_session" } }, CORS_HEADERS);
    }
    if (!cached) return sendJson(res, 503, { error: "session_unavailable" }, CORS_HEADERS);
    const expiresAt = new Date(Date.now() + CLIENT_TOKEN_TTL_SECS * 1000).toISOString();
    return sendJson(res, 200, { ...cached, authenticated: true, expiresAt }, CORS_HEADERS);
  }

  async refreshAuthSession() {
    const upstream = this.m.upstream();
    if (!upstream || this.m.power() !== "running") return;
    try {
      const live = await fetch(`${upstream.url}/api/auth/session`, {
        headers: { authorization: `Bearer ${upstream.token}` },
        signal: AbortSignal.timeout(5000),
      });
      if (!live.ok) return;
      const body = (await live.json()) as Json;
      if (body?.authenticated) {
        this.m.cache.data.authSession = body;
        this.m.cache.save();
      }
    } catch {}
  }

  private async recordVoiceStatus(req: IncomingMessage, res: ServerResponse, url: URL) {
    const upstream = this.m.upstream();
    if (!upstream) return sendJson(res, 503, { error: "not_provisioned" }, CORS_HEADERS);
    const live = await fetch(`${upstream.url}${url.pathname}${url.search}`, {
      headers: { authorization: `Bearer ${upstream.token}`, "x-t3-orchestration-protocol": "2" },
      signal: AbortSignal.timeout(15_000),
    });
    const body = await live.text();
    if (live.ok) {
      try {
        this.m.cache.data.voiceStatus = JSON.parse(body);
        this.m.cache.save();
      } catch {}
    }
    res.writeHead(live.status, { "content-type": live.headers.get("content-type") ?? "application/json", ...CORS_HEADERS });
    res.end(body);
  }

  /**
   * The /mcp URL the machine's T3 believes it has. A provider edge can rewrite Host (instabox
   * proxies to 127.0.0.1:3773), so ask its protected-resource metadata instead of guessing.
   */
  private async machineResource(upstream: { url: string; token: string }): Promise<string> {
    try {
      const res = await fetch(`${upstream.url}/.well-known/oauth-protected-resource`, { signal: AbortSignal.timeout(5000) });
      if (res.ok) {
        const body = (await res.json()) as { resource?: unknown };
        if (typeof body.resource === "string" && body.resource.endsWith("/mcp")) return body.resource;
      }
    } catch {}
    return `${upstream.url}/mcp`;
  }

  /** Rewrites `resource` to the machine's own /mcp in the link handshake's decision and token steps. */
  private async linkStep(req: IncomingMessage, res: ServerResponse, url: URL, path: string) {
    if (this.m.power() !== "running") await this.m.wakeForRequest("linking");
    const upstream = this.m.upstream();
    if (!upstream) return sendJson(res, 503, { error: "not_provisioned" }, CORS_HEADERS);
    const resource = await this.machineResource(upstream);
    const raw = (await readBody(req, 64_000)).toString("utf8");
    let body = raw;
    if (path === "/oauth/mcp/decision") {
      try {
        const decision = JSON.parse(raw);
        if (decision?.authorization) decision.authorization.resource = resource;
        body = JSON.stringify(decision);
      } catch {}
    } else {
      const form = new URLSearchParams(raw);
      if (form.has("resource")) form.set("resource", resource);
      body = form.toString();
    }
    // The token step's answer is the link's token: kept (hashed) so the proxy knows the linker later.
    const capture =
      path === "/oauth/mcp/token"
        ? (status: number, answer: Buffer) => {
            if (status !== 200) return;
            try {
              const token = JSON.parse(answer.toString("utf8"))?.access_token;
              if (typeof token === "string" && token) this.auth.rememberLinkToken(this.m.id, token);
            } catch {}
          }
        : undefined;
    return this.passthrough(req, res, url, { keepAuthorization: true, body: Buffer.from(body), capture });
  }

  /**
   * "Connect" on a linked machine: the linking T3 server asks, over its link, for a pairing for one
   * of its clients. The proxy mints its own code, so the client pairs here and the machine can keep
   * sleeping. A pairing for another link goes to the machine, as the link handshake does.
   */
  private async clientPairing(req: IncomingMessage, res: ServerResponse, url: URL) {
    // A browser never holds a link's token; T3 refuses one here too.
    if (req.headers.origin !== undefined) return sendJson(res, 403, { error: "forbidden", message: "This route does not accept browser requests." });
    if (!this.auth.checkLinkToken(this.m.id, this.clientToken(req))) {
      return sendJson(res, 401, { error: "unauthorized", message: "Only a linked environment's session is accepted here." });
    }
    const raw = await readBody(req, 64_000);
    let request: Json;
    try {
      request = JSON.parse(raw.toString("utf8"));
    } catch {
      return sendJson(res, 400, { error: "bad_request" });
    }
    if (request?.link !== undefined) {
      if (this.m.power() !== "running") await this.m.wakeForRequest("a link pairing");
      return this.passthrough(req, res, url, { keepAuthorization: true, body: raw });
    }
    const { code, expiresAt } = this.auth.createPairingCode(this.m.id);
    log("proxy.link_client_pairing", { id: this.m.id });
    return sendJson(res, 200, { credential: code, expiresAt: new Date(expiresAt).toISOString() });
  }

  /**
   * T3 gives a link's MCP handshake 3 s, less than a wake can take: for a sleeping machine the
   * proxy answers it itself; the call that follows waits for the wake, the machine refuses the
   * unknown session and the linker opens a real one.
   */
  private mcpHandshake(body: Buffer, res: ServerResponse): boolean {
    let msg: Json;
    try {
      msg = JSON.parse(body.toString("utf8"));
    } catch {
      return false;
    }
    if (msg?.method === "initialize") {
      void this.m.wakeForRequest("a linked T3 server").catch(() => {});
      sendJson(
        res,
        200,
        { jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params?.protocolVersion, capabilities: {}, serverInfo: { name: "tender", version: "1" } } },
        { "mcp-session-id": randomToken(16), ...CORS_HEADERS },
      );
      return true;
    }
    if (msg?.method === "notifications/initialized") {
      res.writeHead(202, CORS_HEADERS);
      res.end();
      return true;
    }
    return false;
  }

  /** Streams a request to the machine and its answer back, gzip and all. */
  private passthrough(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    opts: { keepAuthorization: boolean; body?: Buffer; capture?: (status: number, body: Buffer) => void },
  ): Promise<void> {
    const upstream = this.m.upstream();
    if (!upstream) {
      sendJson(res, 503, { error: "not_provisioned" }, CORS_HEADERS);
      return Promise.resolve();
    }
    const target = new URL(`${url.pathname}${url.search}`, upstream.url);
    if (target.searchParams.has("wsTicket") && !opts.keepAuthorization) target.searchParams.delete("wsTicket");
    const headers: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(req.headers)) if (v !== undefined && !HOP_HEADERS.has(k)) headers[k] = v;
    headers.host = target.host;
    if (!opts.keepAuthorization) headers.authorization = `Bearer ${upstream.token}`;
    delete headers.dpop;
    if (headers.origin) headers.origin = target.origin;
    if (opts.body) {
      headers["content-length"] = String(opts.body.length);
      delete headers["accept-encoding"];
    }
    return new Promise((resolve, reject) => {
      let left = false;
      // Once the client has gone, the aborted upstream request is not an error.
      const fail = (error: Error) => (left ? resolve() : reject(error));
      const send = target.protocol === "https:" ? httpsRequest : httpRequest;
      const out = send(target, { method: req.method, headers }, (up) => {
        const resHeaders: Record<string, string | string[]> = {};
        for (const [k, v] of Object.entries(up.headers)) if (v !== undefined && !HOP_HEADERS.has(k)) resHeaders[k] = v;
        Object.assign(resHeaders, CORS_HEADERS);
        if (typeof resHeaders.location === "string" && resHeaders.location.startsWith(upstream.url)) {
          resHeaders.location = resHeaders.location.slice(upstream.url.length) || "/";
        }
        res.writeHead(up.statusCode ?? 502, resHeaders);
        if (opts.capture) {
          const chunks: Buffer[] = [];
          up.on("data", (chunk: Buffer) => chunks.push(chunk));
          up.on("end", () => {
            const body = Buffer.concat(chunks);
            opts.capture!(up.statusCode ?? 502, body);
            res.end(body);
            resolve();
          });
        } else {
          up.pipe(res);
          up.on("end", resolve);
        }
        up.on("error", fail);
      });
      out.on("error", fail);
      // A client that leaves a stream (a linked thread, an event stream) ends the upstream request too.
      res.on("close", () => {
        if (res.writableFinished) return;
        left = true;
        out.destroy();
        resolve();
      });
      if (opts.body) out.end(opts.body);
      else req.pipe(out);
    });
  }

  private async upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    const url = new URL(req.url ?? "/", "http://proxy");
    const path = url.pathname;
    const reject = (status: number, extra: Record<string, string> = {}) => {
      const lines = [`HTTP/1.1 ${status} ${status === 403 ? "Forbidden" : status === 401 ? "Unauthorized" : "Service Unavailable"}`, "connection: close", "content-length: 0"];
      for (const [k, v] of Object.entries(extra)) lines.push(`${k}: ${v}`);
      socket.end(`${lines.join("\r\n")}\r\n\r\n`);
    };
    const ticket = url.searchParams.get("wsTicket");
    if (path === "/ws") {
      const ok = this.auth.checkTicket(this.m.id, ticket, "rpc") || this.authorized(req);
      if (!ok) return reject(401);
      if (url.searchParams.get("orchestrationProtocol") !== "2") return reject(426 as number);
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        const session = new Session(this.m, ws, url.searchParams, () => this.sessions.delete(session));
        this.sessions.add(session);
      });
      return;
    }
    const mediaOk = (ticket !== null && this.auth.checkTicket(this.m.id, ticket, "media")) || this.authorized(req);
    if (!mediaOk) return reject(401);
    const asleep = this.m.power() !== "running";
    if (path === "/api/preview/tunnel") {
      // A sleeping machine refuses it as T3 refuses a port nothing listens on: true there.
      if (asleep) return reject(403, { "x-t3-tunnel-port-refused": "1" });
    } else if (/^\/api\/(device-hub|preview-stream)\//.test(path)) {
      if (asleep) return reject(503);
    } else if (asleep) {
      // /ws/voice and anything T3 adds later: a person opened it.
      await this.m.wakeForRequest(`WS ${path}`);
    }
    this.relaySocket(req, socket, head, url);
  }

  /** Relays a WebSocket (streams, tunnel, voice) frame for frame, close codes included. */
  private relaySocket(req: IncomingMessage, socket: Duplex, head: Buffer, url: URL) {
    const upstream = this.m.upstream();
    if (!upstream) {
      socket.destroy();
      return;
    }
    const target = new URL(`${url.pathname}${url.search}`, upstream.url);
    target.searchParams.delete("wsTicket");
    target.protocol = target.protocol === "https:" ? "wss:" : "ws:";
    const protocols = req.headers["sec-websocket-protocol"]?.split(",").map((s) => s.trim());
    const up = new WebSocket(target, protocols, { headers: { authorization: `Bearer ${upstream.token}` }, handshakeTimeout: 15_000 });
    up.once("unexpected-response", (_r, upRes) => {
      const lines = [`HTTP/1.1 ${upRes.statusCode ?? 502} Upstream`, "connection: close", "content-length: 0"];
      for (const h of ["x-t3-tunnel-port-refused", "x-t3-tunnel-disabled"]) {
        const v = upRes.headers[h];
        if (typeof v === "string") lines.push(`${h}: ${v}`);
      }
      socket.end(`${lines.join("\r\n")}\r\n\r\n`);
    });
    up.once("error", () => socket.destroy());
    up.once("open", () => {
      this.wss.handleUpgrade(req, socket, head, (down) => {
        down.on("message", (data, isBinary) => up.readyState === WebSocket.OPEN && up.send(data, { binary: isBinary }));
        up.on("message", (data, isBinary) => down.readyState === WebSocket.OPEN && down.send(data, { binary: isBinary }));
        const closeCode = (code: number) => (code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006 ? code : 1011);
        down.on("close", (code, reason) => up.readyState <= WebSocket.OPEN && up.close(closeCode(code), reason));
        up.on("close", (code, reason) => down.readyState <= WebSocket.OPEN && down.close(closeCode(code), reason));
        down.on("error", () => up.terminate());
        up.on("error", () => down.terminate());
      });
    });
  }
}
