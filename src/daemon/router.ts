import type { IncomingMessage, ServerResponse } from "node:http";
import { HttpError, sendJson } from "../shared/http.ts";
import { errorMessage, log } from "../shared/log.ts";

export type Handler = (ctx: {
  req: IncomingMessage;
  res: ServerResponse;
  params: Record<string, string>;
  url: URL;
}) => Promise<unknown> | unknown;

interface Route {
  method: string;
  pattern: RegExp;
  keys: string[];
  handler: Handler;
  public: boolean;
}

/** A small path router: `/machines/:id/wake`. A handler's return value is sent as JSON. */
export class Router {
  private readonly routes: Route[] = [];

  add(method: string, path: string, handler: Handler, opts: { public?: boolean } = {}) {
    const keys: string[] = [];
    const pattern = new RegExp(
      `^${path.replace(/\/:([a-zA-Z]+)/g, (_, key: string) => {
        keys.push(key);
        return "/([^/]+)";
      })}$`,
    );
    this.routes.push({ method, pattern, keys, handler, public: opts.public ?? false });
    return this;
  }

  async handle(req: IncomingMessage, res: ServerResponse, authorized: (req: IncomingMessage) => boolean) {
    const url = new URL(req.url ?? "/", "http://tender");
    try {
      let methodMismatch = false;
      for (const route of this.routes) {
        const match = url.pathname.match(route.pattern);
        if (!match) continue;
        if (route.method !== req.method) {
          methodMismatch = true;
          continue;
        }
        if (!route.public && !authorized(req)) throw new HttpError(401, "unauthorized", "unauthorized");
        const params = Object.fromEntries(route.keys.map((key, i) => [key, decodeURIComponent(match[i + 1]!)]));
        const result = await route.handler({ req, res, params, url });
        if (!res.headersSent) sendJson(res, 200, result ?? { ok: true });
        return;
      }
      throw methodMismatch ? new HttpError(405, "method not allowed") : new HttpError(404, "not found", "not_found");
    } catch (error) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (error instanceof HttpError) {
        sendJson(res, error.status, { error: error.code, message: error.message });
      } else {
        log("api.error", { path: url.pathname, error: errorMessage(error) });
        sendJson(res, 500, { error: "internal", message: errorMessage(error) });
      }
    }
  }
}
