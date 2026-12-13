// Sends one RPC through a proxy and times its answer: used to test wakes. Env: PROXY, BEARER_FILE, TAG, PAYLOAD.
import { readFileSync } from "node:fs";
import WebSocket from "ws";
const PROXY = process.env.PROXY;
const token = readFileSync(process.env.BEARER_FILE, "utf8").trim();
const { ticket } = await (await fetch(`${PROXY}/api/auth/websocket-ticket/rpc`, { method: "POST", headers: { authorization: `Bearer ${token}` } })).json();
const ws = new WebSocket(`${PROXY.replace(/^http/, "ws")}/ws?wsTicket=${ticket}&orchestrationProtocol=2&frameParts=1`);
const t0 = Date.now();
const parts = [];
ws.on("open", () => {
  ws.send(JSON.stringify({ _tag: "Request", id: "1", tag: process.env.TAG, payload: JSON.parse(process.env.PAYLOAD ?? "{}"), headers: [] }));
  setInterval(() => ws.send(JSON.stringify({ _tag: "Ping" })), 5000);
});
ws.on("message", (d) => {
  let s = d.toString();
  if (s.startsWith("\u001e")) return parts.push(s.slice(1));
  if (parts.length) { s = parts.join("") + s; parts.length = 0; }
  const m = JSON.parse(s);
  if (m._tag === "Exit" && m.requestId === "1") { console.log("exit", m.exit._tag, "after", Date.now() - t0, "ms", JSON.stringify(m.exit).slice(0, 200)); }
  if (m._tag === "Chunk" && m.requestId === "1") console.log("chunk after", Date.now() - t0, "ms");
});
ws.on("close", (c, r) => { console.log("closed", c, r.toString(), "after", Date.now() - t0, "ms"); process.exit(0); });
setTimeout(() => { console.log("timeout"); process.exit(1); }, Number(process.env.TIMEOUT_MS ?? 180000));
