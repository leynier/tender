// HTTPS for every machine at `<name>.<domain>`, so T3 Code's hosted web app (an https page, which
// browsers forbid from opening plain http or ws elsewhere) can pair with machines. One TLS server
// hands each request to that machine's own proxy; the wildcard certificate is renewed outside
// tender (DNS-01) and reloaded here when its file changes.

import { createServer, type Server } from "node:https";
import { readFileSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { errorMessage, log } from "../../shared/log.ts";

const RELOAD_CHECK_MS = 60 * 60_000;

export interface FrontOptions {
  domain: string;
  certFile: string;
  keyFile: string;
  port: number;
  host: string;
  /** The machine proxy server for a machine name, if there is one. */
  route: (name: string) => import("node:http").Server | undefined;
}

export class HttpsFront {
  private server: Server | null = null;
  private certMtime = 0;
  private timer: NodeJS.Timeout | null = null;
  private readonly opts: FrontOptions;

  constructor(opts: FrontOptions) {
    this.opts = opts;
  }

  private name(req: IncomingMessage): string | null {
    const host = (req.headers.host ?? "").split(":")[0]!.toLowerCase();
    const suffix = `.${this.opts.domain.toLowerCase()}`;
    if (!host.endsWith(suffix)) return null;
    const label = host.slice(0, -suffix.length);
    return /^[a-z][a-z0-9-]{0,29}$/.test(label) ? label : null;
  }

  async start() {
    const { certFile, keyFile } = this.opts;
    this.certMtime = statSync(certFile).mtimeMs;
    this.server = createServer({ cert: readFileSync(certFile), key: readFileSync(keyFile) });
    this.server.on("request", (req: IncomingMessage, res: ServerResponse) => {
      const name = this.name(req);
      const target = name ? this.opts.route(name) : undefined;
      if (!target) {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("no such machine\n");
        return;
      }
      target.emit("request", req, res);
    });
    this.server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      const name = this.name(req);
      const target = name ? this.opts.route(name) : undefined;
      if (!target) {
        socket.end("HTTP/1.1 404 Not Found\r\nconnection: close\r\ncontent-length: 0\r\n\r\n");
        return;
      }
      target.emit("upgrade", req, socket, head);
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(this.opts.port, this.opts.host, () => resolve());
    });
    log("https.listening", { port: this.opts.port, domain: this.opts.domain });
    this.timer = setInterval(() => this.reloadIfChanged(), RELOAD_CHECK_MS);
    this.timer.unref();
  }

  /** A renewed certificate takes effect for new connections without a restart. */
  reloadIfChanged() {
    try {
      const mtime = statSync(this.opts.certFile).mtimeMs;
      if (mtime === this.certMtime || !this.server) return;
      this.server.setSecureContext({ cert: readFileSync(this.opts.certFile), key: readFileSync(this.opts.keyFile) });
      this.certMtime = mtime;
      log("https.certificate_reloaded", {});
    } catch (error) {
      log("https.reload_failed", { error: errorMessage(error) });
    }
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.server?.close();
  }
}
