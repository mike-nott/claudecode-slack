/** WebSocket client for the hub: auth, keepalive, reconnect with backoff, request/response. */
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import type { ClientMessage, ServerMessage } from "./protocol.js";

type Request = Exclude<ClientMessage, { type: "hello" }>;
type RequestBody = Request extends infer R ? (R extends Request ? Omit<R, "id"> : never) : never;

export interface HubClientOptions {
  url: string; // https://hub.example.com
  key: string;
  hello: () => ClientMessage;
  log?: (...a: unknown[]) => void;
  pingMs?: number;
  pongTimeoutMs?: number;
  maxBackoffMs?: number;
  requestTimeoutMs?: number;
}

export class HubClient extends EventEmitter {
  private ws: WebSocket | null = null;
  private backoff = 1000;
  private stopped = false;
  private pingTimer?: NodeJS.Timeout;
  private pongTimer?: NodeJS.Timeout;
  private pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private o: Required<HubClientOptions>;

  constructor(opts: HubClientOptions) {
    super();
    this.o = { log: () => {}, pingMs: 30_000, pongTimeoutMs: 10_000, maxBackoffMs: 30_000, requestTimeoutMs: 15_000, ...opts };
  }

  get connected() {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  start() {
    if (this.pingTimer && !this.stopped) return;
    this.stopped = false;
    this.connect();
    this.pingTimer = setInterval(() => this.ping(), this.o.pingMs);
  }

  stop() {
    this.stopped = true;
    clearInterval(this.pingTimer);
    clearTimeout(this.pongTimer);
    this.ws?.close(1000, "bye");
  }

  /** Re-send hello, e.g. after /clear changed the session id. */
  sendHello() {
    if (this.connected) this.ws!.send(JSON.stringify(this.o.hello()));
  }

  request(body: RequestBody, timeoutMs = this.o.requestTimeoutMs): Promise<unknown> {
    if (!this.connected) return Promise.reject(new Error("not connected to the hub"));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("the hub did not answer in time"));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws!.send(JSON.stringify({ ...body, id }));
    });
  }

  private connect() {
    const url = this.o.url.replace(/^http/, "ws").replace(/\/$/, "") + "/ws";
    // Node's WebSocket accepts headers as a non-standard option.
    const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${this.o.key}` } } as any);
    this.ws = ws;
    ws.addEventListener("open", () => {
      this.o.log("hub connected");
      this.backoff = 1000;
      ws.send(JSON.stringify(this.o.hello()));
      this.emit("open");
    });
    ws.addEventListener("message", (ev) => this.onMessage(String(ev.data)));
    ws.addEventListener("close", (ev) => {
      if (this.ws !== ws) return;
      clearTimeout(this.pongTimer);
      for (const [id, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error("hub connection closed"));
        this.pending.delete(id);
      }
      this.emit("close", ev.code, ev.reason);
      if (this.stopped) return;
      this.o.log("hub closed", ev.code, ev.reason, `retry in ${this.backoff}ms`);
      setTimeout(() => !this.stopped && this.connect(), this.backoff);
      this.backoff = Math.min(this.backoff * 2, this.o.maxBackoffMs);
    });
    ws.addEventListener("error", () => this.o.log("hub socket error"));
  }

  private ping() {
    if (!this.connected) return;
    this.ws!.send("ping");
    clearTimeout(this.pongTimer);
    this.pongTimer = setTimeout(() => {
      this.o.log("no pong, reconnecting");
      this.ws?.close(4000, "pong timeout");
    }, this.o.pongTimeoutMs);
  }

  private onMessage(text: string) {
    if (text === "pong") {
      clearTimeout(this.pongTimer);
      return;
    }
    let msg: ServerMessage;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (msg.type === "result") {
      const p = this.pending.get(msg.id);
      if (!p) return;
      clearTimeout(p.timer);
      this.pending.delete(msg.id);
      if (msg.ok) p.resolve(msg.data);
      else p.reject(new Error(msg.error ?? "request failed"));
      return;
    }
    this.emit(msg.type, msg);
  }
}
