// One-shot calls to a T3 server's WebSocket RPC with a bearer token: what tender itself asks of
// a machine (clone a project, write a file) or of the hub T3 (link a machine, read projects).

import WebSocket from "ws";

type Json = any;

export class T3RpcError extends Error {
  readonly detail: Json;
  constructor(message: string, detail: Json = null) {
    super(message);
    this.detail = detail;
  }
}

const PART = "\u001e";

function open(origin: string, token: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${origin.replace(/^http/, "ws").replace(/\/+$/, "")}/ws?orchestrationProtocol=2&frameParts=1`, {
      headers: { authorization: `Bearer ${token}` },
      handshakeTimeout: 15_000,
    });
    ws.once("open", () => resolve(ws));
    ws.once("unexpected-response", (_req, res) => reject(new T3RpcError(`T3 refused the connection: HTTP ${res.statusCode}`)));
    ws.once("error", reject);
  });
}

function messages(ws: WebSocket, on: (msg: Json) => void) {
  const parts: string[] = [];
  ws.on("message", (data) => {
    let text = data.toString();
    if (text.startsWith(PART)) {
      parts.push(text.slice(1));
      return;
    }
    if (parts.length) {
      text = parts.join("") + text;
      parts.length = 0;
    }
    const value = JSON.parse(text);
    for (const msg of Array.isArray(value) ? value : [value]) on(msg);
  });
}

const failureMessage = (exit: Json) => {
  const cause = exit?.cause?.[0];
  const error = cause?.error ?? cause?.defect;
  return typeof error === "string" ? error : (error?.message ?? error?._tag ?? cause?._tag ?? "the call failed");
};

/** Calls one unary RPC and returns its success value. */
export async function t3Call(origin: string, token: string, tag: string, payload: Json, timeoutMs = 60_000): Promise<Json> {
  const ws = await open(origin, token);
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new T3RpcError(`${tag} timed out`)), timeoutMs);
      messages(ws, (msg) => {
        if (msg._tag === "Exit" && msg.requestId === "1") {
          clearTimeout(timer);
          if (msg.exit?._tag === "Success") resolve(msg.exit.value);
          else reject(new T3RpcError(`${tag}: ${failureMessage(msg.exit)}`, msg.exit?.cause));
        }
      });
      ws.once("close", () => reject(new T3RpcError(`${tag}: connection closed`)));
      ws.send(JSON.stringify({ _tag: "Request", id: "1", tag, payload, headers: [] }));
    });
  } finally {
    ws.close();
  }
}

/**
 * Subscribes to a stream until `decide` returns a result for one of its items (acking each chunk,
 * as the server windows streams on acks), or the timeout passes (`undefined`).
 */
export async function t3SubscribeUntil<T>(origin: string, token: string, tag: string, payload: Json, timeoutMs: number, decide: (item: Json) => T | undefined): Promise<T | undefined> {
  const ws = await open(origin, token);
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(undefined), timeoutMs);
      const ping = setInterval(() => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ _tag: "Ping" })), 5000);
      const done = (fn: () => void) => {
        clearTimeout(timer);
        clearInterval(ping);
        fn();
      };
      messages(ws, (msg) => {
        if (msg.requestId !== "1") return;
        if (msg._tag === "Chunk") {
          ws.send(JSON.stringify({ _tag: "Ack", requestId: "1" }));
          for (const item of msg.values ?? []) {
            const result = decide(item);
            if (result !== undefined) return done(() => resolve(result));
          }
        } else if (msg._tag === "Exit") {
          done(() => (msg.exit?._tag === "Success" ? resolve(undefined) : reject(new T3RpcError(`${tag}: ${failureMessage(msg.exit)}`))));
        }
      });
      ws.once("close", () => done(() => resolve(undefined)));
      ws.send(JSON.stringify({ _tag: "Request", id: "1", tag, payload, headers: [] }));
    });
  } finally {
    ws.close();
  }
}
