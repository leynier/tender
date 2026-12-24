// One T3 Code WebSocket. While the machine runs, frames pass through to its server. While it
// sleeps, the proxy answers what it truthfully can (nothing changes on a stopped machine) and
// wakes the machine for everything else, bar the side information a chat shows: that waits for
// the next wake. After a wake it closes the socket once the calls in flight are answered, so T3
// Code reconnects and resyncs on its own. Ported from t3boat's proxy/session.rs (MIT, Pau Kraft).

import WebSocket from "ws";
import * as classify from "../../policies/classify.ts";
import { REVIEWED_RPCS } from "../../policies/reviewed.ts";
import { BASE_CONFIG_KEY, refreshServerTime, requestKey, sanitizeServerConfig } from "./cache.ts";
import { joinFrame } from "./frames.ts";
import { parseMessages, type MachineRuntime, type Power } from "./runtime.ts";
import { flagsFromPayload } from "./threads.ts";
import { errorMessage, log } from "../../shared/log.ts";

type Json = any;
type Phase = "settling" | "asleep" | "waking" | "connecting" | "live" | "closed";

/** A safety net only: calls in flight, including long operations, finish first. */
const CLOSE_AFTER_WAKE_MS = 10 * 60_000;
const MAX_CONNECT_ATTEMPTS = 3;
const RETRY_CONNECT_MS = 1000;
/** "Service restart": T3 Code reconnects at once. */
const CLOSE_RECONNECT = 1012;
const UPSTREAM_PING_MS = 20_000;
const UPSTREAM_SILENCE_MS = 60_000;
const KNOWN = new Set<string>(REVIEWED_RPCS);

interface Forwarded {
  id: Json;
  tag: string;
  key: string;
  /** The cache epoch it was asked in: the state its answer describes. */
  epoch: number;
  record: boolean;
  chunks: number;
}

const idKey = (id: Json) => (typeof id === "string" ? id : JSON.stringify(id));
const exitSuccess = (id: Json, value: Json) => ({ _tag: "Exit", requestId: id, exit: { _tag: "Success", value } });
const exitDie = (id: Json, message: string) => ({ _tag: "Exit", requestId: id, exit: { _tag: "Failure", cause: [{ _tag: "Die", defect: message }] } });
const exitInterrupt = (id: Json) => ({ _tag: "Exit", requestId: id, exit: { _tag: "Failure", cause: [{ _tag: "Interrupt", fiberId: null }] } });
const chunk = (id: Json, values: Json[]) => ({ _tag: "Chunk", requestId: id, values });

export class Session {
  private readonly m: MachineRuntime;
  private readonly down: WebSocket;
  private readonly query: URLSearchParams;
  private phase: Phase = "settling";
  private up: WebSocket | null = null;
  private upParts: string[] = [];
  private upTimers: NodeJS.Timeout[] = [];
  /** Requests sent upstream on this socket, by request id. */
  private readonly forwarded = new Map<string, Forwarded>();
  /** Streams answered locally, left open. */
  private readonly cached = new Set<string>();
  /** Requests waiting for the machine. */
  private held: Json[] = [];
  private closeAfterCalls = false;
  private connectAttempts = 0;
  private readonly onPowerBound = (p: Power) => this.onPower(p);
  private downParts: string[] = [];
  private readonly onEnd: () => void;

  constructor(machine: MachineRuntime, socket: WebSocket, clientQuery: URLSearchParams, onEnd: () => void) {
    this.m = machine;
    this.down = socket;
    this.query = clientQuery;
    this.onEnd = onEnd;
    this.m.on("power", this.onPowerBound);
    socket.on("message", (data, isBinary) => {
      if (isBinary) return;
      const text = joinFrame(this.downParts, data.toString());
      if (text !== null) this.guard(() => this.onDown(text));
    });
    socket.on("close", () => this.finish(null));
    socket.on("error", () => this.finish(null));
    this.settle();
  }

  private guard(fn: () => void | Promise<void>) {
    try {
      const result = fn();
      if (result instanceof Promise) result.catch((e) => this.fail(e));
    } catch (e) {
      this.fail(e);
    }
  }

  private fail(error: unknown) {
    log("proxy.session_error", { id: this.m.id, error: errorMessage(error) });
    this.finish("proxy error");
  }

  /** Ends the session; `reason` closes the client socket with a reconnect code. */
  private finish(reason: string | null) {
    if (this.phase === "closed") return;
    this.phase = "closed";
    this.m.off("power", this.onPowerBound);
    if (reason !== null && this.down.readyState === WebSocket.OPEN) this.down.close(CLOSE_RECONNECT, reason);
    this.dropUpstream();
    this.onEnd();
  }

  private send(msg: Json) {
    if (this.down.readyState === WebSocket.OPEN) this.down.send(JSON.stringify(msg));
  }

  private sendUp(msg: Json) {
    if (this.up?.readyState === WebSocket.OPEN) this.up.send(JSON.stringify(msg));
  }

  /** Learns whether the machine runs without blocking this socket, holding requests meanwhile. */
  private settle() {
    this.phase = "settling";
    void (async () => {
      const power = await this.m.settledPower();
      if (this.phase === "closed") return;
      if (power === "running" && !(await this.m.flushDeferredCommands())) return this.unreached();
      if (power === "running" && this.m.power() === "running") this.connect();
      else this.goAsleep();
    })().catch((e) => this.fail(e));
  }

  private onDown(text: string) {
    for (const msg of parseMessages(text)) {
      const id = msg?.requestId === undefined ? undefined : idKey(msg.requestId);
      switch (msg?._tag) {
        case "Ping":
          // Liveness of the client socket is the proxy's job, awake or not.
          this.send({ _tag: "Pong" });
          break;
        case "Pong":
          break;
        case "Request":
          this.onRequest(msg);
          break;
        case "Interrupt":
          if (id !== undefined && this.forwarded.has(id)) this.sendUp(msg);
          else if (id !== undefined && (this.cached.delete(id) || this.takeHeld(id))) this.send(exitInterrupt(msg.requestId));
          break;
        default:
          if (this.phase === "live") this.sendUp(msg);
      }
    }
  }

  private takeHeld(id: string) {
    const before = this.held.length;
    this.held = this.held.filter((r) => idKey(r.id) !== id);
    return before !== this.held.length;
  }

  private onRequest(req: Json) {
    switch (this.phase) {
      case "live":
        return this.forward(req);
      case "asleep":
        return this.onAsleep(req);
      case "closed":
        return;
      default:
        this.held.push(req);
    }
  }

  /** A request to a sleeping machine: answered locally where possible, else held. */
  private onAsleep(req: Json) {
    const replies = this.answerLocally(req);
    if (replies) {
      for (const r of replies) this.send(r);
      return;
    }
    const tag: string = req.tag ?? "";
    const side = classify.isSideInfo(tag, req.payload);
    // Every request a sleeping machine could not answer: what to classify when a wake surprises.
    log("proxy.asleep_unanswered", { id: this.m.id, tag, waits: side, payload: JSON.stringify(req.payload ?? null).slice(0, 160) });
    if (!side) this.wake(tag);
    this.held.push(req);
  }

  private forward(req: Json) {
    const tag: string = req.tag ?? "";
    const payload = req.payload;
    // Counted only when it reaches the machine: a call answered locally changes nothing.
    if (classify.isUserAction(tag, payload)) this.m.userAction();
    if (tag === "orchestration.subscribeThread") {
      const flags = flagsFromPayload(payload);
      if (flags) {
        this.m.cache.data.threadEncoding = flags;
        this.m.cache.save();
      }
    }
    this.forwarded.set(idKey(req.id), {
      id: req.id,
      tag,
      key: requestKey(tag, payload),
      epoch: this.m.cache.data.epoch,
      record: classify.recordedUnary(tag, payload),
      chunks: 0,
    });
    this.sendUp(req);
  }

  private callsInFlight() {
    for (const f of this.forwarded.values()) if (!classify.isSubscription(f.tag)) return true;
    return false;
  }

  /** What the proxy can answer for a sleeping machine without lying. `null`: needs the machine. */
  private answerLocally(req: Json): Json[] | null {
    const id = req.id;
    const tag: string | undefined = req.tag;
    const payload = req.payload;
    if (!tag) return null;
    const open = () => this.cached.add(idKey(id));
    if (tag === "server.probe") return [exitSuccess(id, {})];
    // A client newer than vendor/t3code: unknown methods need the machine.
    if (!KNOWN.has(tag)) return null;
    if (classify.isVoidSignal(tag)) return [exitSuccess(id, null)];
    if (classify.SILENT_STREAMS.includes(tag)) {
      open();
      return [];
    }
    const cache = this.m.cache;
    const key = requestKey(tag, payload);
    if (classify.isBackgroundProbe(tag, payload)) {
      // Asset URLs need the bytes, which tender does not keep: fail them, never wake.
      const value = tag === "assets.createUrl" ? undefined : cache.unary(key, true);
      return [value === undefined ? exitDie(id, "machine is asleep") : exitSuccess(id, value)];
    }
    if (classify.isConnectionStream(tag)) {
      // The config's payload names the app's build, so an updated app asks in a way nobody recorded:
      // it gets the plain config, which T3 itself sends to an app whose build it does not match.
      const items = cache.stream(key) ?? (tag === "subscribeServerConfig" ? cache.stream(BASE_CONFIG_KEY) : null);
      if (!items) return null;
      if (tag === "subscribeServerConfig") items.forEach(refreshServerTime);
      open();
      return [chunk(id, items)];
    }
    // Everything else describes state, so it is only true if the machine slept the way the
    // proxy saw it: confirmed capture, nothing run since.
    const capture = this.m.freshCapture();
    if (!capture) return null;
    switch (tag) {
      case "orchestration.subscribeShell": {
        const after = payload?.afterSequence;
        const synchronized = { kind: "synchronized" };
        let items: Json[];
        if (typeof after === "number" && after === capture.sequence) items = [synchronized];
        else if (typeof after === "number" && after > capture.sequence) return null;
        else items = [{ kind: "snapshot", snapshot: capture.shell }, synchronized];
        open();
        return [chunk(id, items)];
      }
      case "orchestration.subscribeThread": {
        const thread = payload?.threadId;
        if (typeof thread !== "string") return null;
        const highWater = capture.threads[thread] ?? 0;
        const items: Json[] = [];
        // The server's own rule: a cursor at the thread's high-water missed nothing.
        if (payload?.afterSequence !== highWater) {
          const flags = flagsFromPayload(payload);
          if (!flags) return null;
          const body = this.m.storedThread(capture, thread, flags);
          if (!body) return null;
          let snapshot: Json;
          try {
            snapshot = JSON.parse(body.toString("utf8"));
          } catch {
            return null;
          }
          if (!snapshot || typeof snapshot !== "object") return null;
          snapshot.kind = "snapshot";
          items.push(snapshot);
        }
        if (payload?.requestCompletionMarker === true) items.push({ kind: "synchronized" });
        open();
        return items.length === 0 ? [] : [chunk(id, items)];
      }
      case "orchestration.dispatchCommand": {
        const kind = payload?.type;
        if (typeof kind !== "string") return null;
        const wakes = classify.WAKING_COMMANDS.includes(kind);
        if (!wakes && !classify.DEFERRABLE_COMMANDS.includes(kind)) return null;
        // Accepting a message nothing will deliver would look sent.
        const refusal = wakes ? this.m.wakeRefusal() : null;
        if (refusal) return [exitDie(id, refusal)];
        cache.data.deferredCommands.push(payload);
        cache.bumpEpoch();
        cache.flush();
        if (wakes) this.wake(kind);
        return [exitSuccess(id, { sequence: capture.sequence })];
      }
    }
    if (classify.recordedStream(tag)) {
      const items = cache.stream(key);
      if (!items) return null;
      open();
      return [chunk(id, items)];
    }
    if (classify.recordedUnary(tag, payload)) {
      const value = cache.unary(key, classify.servesLastSeen(tag, payload));
      return value === undefined ? null : [exitSuccess(id, value)];
    }
    return null;
  }

  /** `why`: the request that needs the machine. */
  private wake(why: string) {
    if (this.phase === "waking" || this.phase === "connecting") return;
    this.phase = "waking";
    this.m
      .wakeForRequest(why)
      .then(() => {
        if (this.phase === "waking") this.settle();
      })
      .catch((error) => {
        if (this.phase === "closed") return;
        const message = `The machine could not wake: ${errorMessage(error)}`;
        for (const req of this.held) this.send(exitDie(req.id, message));
        this.held = [];
        this.phase = "asleep";
        this.onPower(this.m.power());
      });
  }

  private connect() {
    this.phase = "connecting";
    const upstream = this.m.upstream();
    if (!upstream) return this.unreached();
    const target = new URLSearchParams(this.query);
    target.delete("wsTicket");
    target.set("orchestrationProtocol", "2");
    target.set("frameParts", "1");
    const ws = new WebSocket(`${upstream.url.replace(/^http/, "ws")}/ws?${target}`, {
      headers: { authorization: `Bearer ${upstream.token}` },
      perMessageDeflate: true,
      handshakeTimeout: 15_000,
    });
    let opened = false;
    ws.once("open", () => {
      opened = true;
      if (this.phase !== "connecting") {
        ws.close();
        return;
      }
      this.connectAttempts = 0;
      this.attachUpstream(ws);
      this.phase = "live";
      this.releaseHeld();
    });
    ws.once("error", (e) => {
      if (opened) return;
      log("proxy.upstream_connect_failed", { id: this.m.id, error: errorMessage(e) });
      if (this.phase === "connecting") this.unreached();
    });
  }

  /**
   * Connecting failed: counted, then the machine's state decides. A machine on its way to sleep stops
   * answering before tender records it asleep, so its provider is asked. A connection never wakes it:
   * apps reconnect on their own, and waking here undid every sleep seconds later.
   */
  private unreached() {
    this.connectAttempts++;
    if (this.connectAttempts >= MAX_CONNECT_ATTEMPTS) return this.finish("machine unreachable");
    this.phase = "settling";
    void (async () => {
      const power = await this.m.confirmPower();
      if (this.phase !== "settling") return;
      if (power === "unknown") return this.finish("machine unreachable");
      setTimeout(() => this.phase === "settling" && this.settle(), RETRY_CONNECT_MS);
    })().catch((e) => this.fail(e));
  }

  /** The machine sleeps: what was held meanwhile is handled like any request to it. */
  private goAsleep() {
    this.phase = "asleep";
    const held = this.held;
    this.held = [];
    for (const req of held) this.onAsleep(req);
  }

  private releaseHeld() {
    const held = this.held;
    this.held = [];
    if (this.cached.size === 0) {
      for (const r of held) this.forward(r);
      return;
    }
    // Streams answered from cache cannot turn live in place: finish the calls, then close so
    // T3 Code resubscribes against the live server.
    for (const r of held) if (!classify.isSubscription(r.tag ?? "")) this.forward(r);
    if (!this.callsInFlight()) return this.finish("machine woke");
    this.closeAfterCalls = true;
    setTimeout(() => this.finish("machine woke"), CLOSE_AFTER_WAKE_MS).unref();
  }

  private attachUpstream(ws: WebSocket) {
    this.up = ws;
    let lastInbound = Date.now();
    this.upTimers.push(
      setInterval(() => {
        if (Date.now() - lastInbound > UPSTREAM_SILENCE_MS) {
          ws.terminate();
          return;
        }
        if (ws.readyState === WebSocket.OPEN) ws.ping();
      }, UPSTREAM_PING_MS),
    );
    ws.on("pong", () => (lastInbound = Date.now()));
    ws.on("message", (data, isBinary) => {
      lastInbound = Date.now();
      if (isBinary) return;
      const text = joinFrame(this.upParts, data.toString());
      if (text !== null) this.guard(() => this.onUp(text));
    });
    ws.on("close", () => {
      if (this.up === ws) this.guard(() => this.onUpstreamLost());
    });
    ws.on("error", () => {});
  }

  private dropUpstream() {
    for (const t of this.upTimers) clearInterval(t);
    this.upTimers = [];
    const up = this.up;
    this.up = null;
    this.upParts = [];
    if (up && up.readyState !== WebSocket.CLOSED) up.terminate();
    for (const [id, f] of this.forwarded) if (classify.isSubscription(f.tag)) this.cached.add(id);
    this.forwarded.clear();
  }

  private onUp(text: string) {
    for (const msg of parseMessages(text)) {
      const id = msg?.requestId === undefined ? "" : idKey(msg.requestId);
      switch (msg?._tag) {
        case "Pong":
          continue;
        case "Chunk": {
          const f = this.forwarded.get(id);
          if (f && Array.isArray(msg.values)) {
            if (f.tag === "subscribeServerConfig") for (const v of msg.values) if (v?.config) sanitizeServerConfig(v.config);
            const first = f.chunks === 0;
            f.chunks++;
            this.m.cache.recordStreamItems(f.tag, f.key, msg.values, first);
          }
          break;
        }
        case "Exit": {
          const f = this.forwarded.get(id);
          this.forwarded.delete(id);
          const success = msg.exit?._tag === "Success";
          if (f && success && msg.exit.value !== undefined) {
            if (f.tag === "server.getConfig") sanitizeServerConfig(msg.exit.value);
            if (f.record) {
              if (f.tag === "server.refreshProviders") this.m.cache.foldProviders(msg.exit.value?.providers);
              this.m.cache.recordUnary(f.key, f.epoch, msg.exit.value);
            }
          }
          break;
        }
      }
      this.send(msg);
      if (this.closeAfterCalls && msg?._tag === "Exit" && !this.callsInFlight()) return this.finish("machine woke");
    }
  }

  /** Calls in flight upstream fail; subscriptions stay open on the client, answered by nobody. */
  private failUpstream() {
    const failed = [...this.forwarded.values()].filter((f) => !classify.isSubscription(f.tag)).map((f) => f.id);
    this.dropUpstream();
    for (const id of failed) this.send(exitDie(id, "The machine went to sleep"));
  }

  private onUpstreamLost() {
    this.failUpstream();
    if (this.phase !== "live") return; // A wake of ours is under way and will reconnect.
    this.phase = "settling";
    void (async () => {
      const power = await this.m.settledPower();
      if (this.phase === "closed") return;
      // A network blip, or a sleep the client may have missed the end of: let it reconnect.
      if (power !== "stopped" || !this.m.freshCapture()) return this.finish("upstream lost");
      // The machine went to sleep under an open socket, the way the proxy saw it: the client's
      // view stays true; keep the socket and answer locally from here.
      log("proxy.slept_under_client", { id: this.m.id });
      this.goAsleep();
    })().catch((e) => this.fail(e));
  }

  /** The machine was deleted: close. It woke for someone else: a parked socket goes live. */
  private onPower(power: Power) {
    if (this.phase === "closed") return;
    if (power === "missing") return this.finish("machine deleted");
    if (power !== "running" || this.phase !== "asleep") return;
    if (this.held.length === 0 && this.cached.size > 0) return this.finish("machine woke");
    this.settle();
  }

  /** Whether this client has said, recently, that a person is looking at it. */
  get open() {
    return this.phase !== "closed";
  }
}
