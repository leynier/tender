// Synthetic T3 client: pairs through the proxy, opens /ws, subscribes like the app does,
// acks every chunk, pings every 5 s, and reports what it saw.
// Env: PROXY (origin), PAIR_TOKEN or BEARER_FILE, DURATION_S, THREAD_ID (optional), REPORT_FILE.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import WebSocket from "ws";

const PROXY = process.env.PROXY ?? "https://tender-proto.leynier.dev";
const DURATION_S = Number(process.env.DURATION_S ?? "60");
const BEARER_FILE = process.env.BEARER_FILE ?? "/tmp/tender-bearer";
const PART = "\u001e";

async function bearer() {
  if (existsSync(BEARER_FILE)) return readFileSync(BEARER_FILE, "utf8").trim();
  const body = new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
    subject_token: process.env.PAIR_TOKEN,
    subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
    requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
    client_label: "tender-probe",
  });
  const r = await fetch(`${PROXY}/oauth/token`, { method: "POST", body });
  if (!r.ok) throw new Error(`oauth/token ${r.status} ${await r.text()}`);
  const token = (await r.json()).access_token;
  writeFileSync(BEARER_FILE, token, { mode: 0o600 });
  return token;
}

const token = await bearer();
const ticketResp = await fetch(`${PROXY}/api/auth/websocket-ticket/rpc`, {
  method: "POST",
  headers: { authorization: `Bearer ${token}` },
});
if (!ticketResp.ok) throw new Error(`ticket ${ticketResp.status} ${await ticketResp.text()}`);
const { ticket } = await ticketResp.json();

const wsUrl = new URL("/ws", PROXY.replace(/^http/, "ws"));
for (const [k, v] of Object.entries({
  wsTicket: ticket,
  clientSurface: "web",
  clientAppVersion: "0.1.17",
  clientDeviceType: "desktop",
  clientOs: "linux",
  connectionMethod: "direct",
  orchestrationProtocol: "2",
  clientCapabilities: "settingsSecretReferences",
  frameParts: "1",
}))
  wsUrl.searchParams.set(k, v);

const stats = { frames: 0, messages: 0, bytes: 0, pongs: 0, chunks: 0, exits: 0, configSnapshot: false, sawDirectEndpoints: false, environmentId: null, tags: {} };
let partial = "";
const ws = new WebSocket(wsUrl);
const started = Date.now();
let pongLatencies = [];
let pingSentAt = 0;

const send = (m) => ws.send(JSON.stringify(m));

ws.on("open", () => {
  console.log(`open after ${Date.now() - started} ms`);
  send({ _tag: "Request", id: 1, tag: "subscribeServerConfig", payload: { environmentThemes: true, providerStatusDeltas: true }, headers: [] });
  send({ _tag: "Request", id: 2, tag: "orchestration.subscribeShell", payload: { requestCompletionMarker: true }, headers: [] });
  if (process.env.THREAD_ID)
    send({ _tag: "Request", id: 3, tag: "orchestration.subscribeThread", payload: { threadId: process.env.THREAD_ID, acceptBoundedSnapshot: true, acceptDeferredWork: true, acceptCompactTurnItems: true, acceptCompactIds: true, acceptDedupedBodies: true, requestCompletionMarker: true }, headers: [] });
  send({ _tag: "Request", id: 4, tag: "server.probe", payload: {}, headers: [] });
});

const pinger = setInterval(() => {
  // Byte-identical to what effect's RpcClient sends: JSON.stringify(constPing).
  pingSentAt = Date.now();
  ws.send(JSON.stringify({ _tag: "Ping" }));
}, 5000);

ws.on("message", (data, isBinary) => {
  stats.frames++;
  stats.bytes += data.length;
  if (isBinary) return;
  const text = data.toString();
  if (text.startsWith(PART)) {
    partial += text.slice(1);
    return;
  }
  const full = partial + text;
  partial = "";
  if (full.includes('"directEndpoints"')) stats.sawDirectEndpoints = true;
  const parsed = JSON.parse(full);
  for (const msg of Array.isArray(parsed) ? parsed : [parsed]) {
    stats.messages++;
    stats.tags[msg._tag] = (stats.tags[msg._tag] ?? 0) + 1;
    if (msg._tag === "Pong") {
      stats.pongs++;
      if (pingSentAt) pongLatencies.push(Date.now() - pingSentAt);
    } else if (msg._tag === "Chunk") {
      stats.chunks++;
      send({ _tag: "Ack", requestId: msg.requestId });
      if (String(msg.requestId) === "1") {
        for (const v of msg.values) {
          if (v.type === "snapshot") {
            stats.configSnapshot = true;
            stats.environmentId = v.config?.environment?.environmentId ?? null;
          }
        }
      }
    } else if (msg._tag === "Exit") {
      stats.exits++;
      if (String(msg.requestId) !== "4") console.log("exit", JSON.stringify(msg).slice(0, 300));
    }
  }
});

ws.on("close", (code, reason) => console.log(`closed ${code} ${reason}`));
ws.on("error", (e) => console.log(`error ${e.message}`));

const report = () => ({
  ...stats,
  elapsedS: Math.round((Date.now() - started) / 1000),
  pongLatencyMs: pongLatencies.length ? { min: Math.min(...pongLatencies), max: Math.max(...pongLatencies), avg: Math.round(pongLatencies.reduce((a, b) => a + b, 0) / pongLatencies.length) } : null,
});
const ticker = setInterval(() => console.log(JSON.stringify(report())), 30_000);

setTimeout(() => {
  clearInterval(pinger);
  clearInterval(ticker);
  const final = report();
  console.log("FINAL", JSON.stringify(final));
  if (process.env.REPORT_FILE) writeFileSync(process.env.REPORT_FILE, JSON.stringify(final, null, 2));
  ws.close(1000, "done");
  setTimeout(() => process.exit(0), 500);
}, DURATION_S * 1000);
