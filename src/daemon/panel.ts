// Serves the built web panel (dist/panel, from web/). On the API port it lives at /panel/ and asks
// for the API token; on its own port (NetBird only, like ccs-remote's dashboard) it lives at / and
// its /api calls are trusted without one.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".json": "application/json",
};

const HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "content-security-policy":
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

export class Panel {
  private readonly files = new Map<string, Buffer>();

  /** Reads every built file once; a missing build serves a short note instead. */
  constructor(dir: URL) {
    const root = fileURLToPath(dir);
    if (!existsSync(root)) return;
    const walk = (rel: string) => {
      for (const name of readdirSync(join(root, rel))) {
        const path = rel ? `${rel}/${name}` : name;
        if (statSync(join(root, path)).isDirectory()) walk(path);
        else this.files.set(path, readFileSync(join(root, path)));
      }
    };
    walk("");
  }

  /** Answers `path` relative to the panel's root ("" is the page). False when it is not a panel file. */
  serve(path: string, res: ServerResponse): boolean {
    const file = path === "" || path === "index.html" ? "index.html" : path;
    const body = this.files.get(file);
    if (!body) {
      if (file !== "index.html") return false;
      res.writeHead(503, { "content-type": "text/plain; charset=utf-8" });
      res.end("The web panel is not built: run `bun run build`.\n");
      return true;
    }
    // Built assets carry a content hash in their names; the page itself is always revalidated.
    const cache = file.startsWith("assets/") ? "public, max-age=31536000, immutable" : "no-cache";
    res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream", "cache-control": cache, ...HEADERS });
    res.end(body);
    return true;
  }
}

/**
 * The panel's own server: the page at /, its files, and the API under /api without a token. Only
 * for an address on the private network, as ccs-remote's dashboard is.
 */
export function panelHandler(panel: Panel, api: (req: IncomingMessage, res: ServerResponse) => void) {
  return (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://panel");
    if (url.pathname.startsWith("/api/")) {
      req.url = `${url.pathname.slice(4)}${url.search}`;
      return api(req, res);
    }
    if (req.method === "GET" && panel.serve(url.pathname.slice(1), res)) return;
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("not found\n");
  };
}
