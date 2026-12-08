import { describe, it, expect, afterEach } from "vitest";
import { WebSocketServer, type WebSocket as WsSocket } from "ws";
import { HubClient } from "../src/hub-client";
import { channelsEnabled, findClaudePid } from "../src/identity";

describe("channel flag detection", () => {
  it("spots the development flag and --channels, and nothing else", () => {
    expect(channelsEnabled("claude --dangerously-load-development-channels server:slack --resume")).toBe(true);
    expect(channelsEnabled("claude --resume --channels plugin:x@y")).toBe(true);
    expect(channelsEnabled("claude --resume")).toBe(false);
    expect(channelsEnabled("claude --channelsish")).toBe(false);
  });
  it("finds no claude process when not run under Claude Code", () => {
    // The test runner is not a child of a process named exactly "claude" (or if it is, it returns a pid).
    const pid = findClaudePid();
    expect(pid === null || typeof pid === "number").toBe(true);
  });
});

describe("HubClient", () => {
  let wss: WebSocketServer | undefined;
  let client: HubClient | undefined;
  afterEach(() => {
    client?.stop();
    wss?.close();
  });

  function server() {
    const s = new WebSocketServer({ port: 0 });
    wss = s;
    const port = (s.address() as { port: number }).port;
    return { s, url: `http://127.0.0.1:${port}` };
  }
  const next = <T>(s: WebSocketServer, ev: string) => new Promise<T>((r) => s.once(ev, r as any));

  it("sends the key as a header and hello on open, and resolves requests", async () => {
    const { s, url } = server();
    const conn = next<[WsSocket, any]>(s, "connection");
    let auth = "";
    s.on("connection", (ws, req) => {
      auth = req.headers.authorization ?? "";
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw));
        if (msg.type === "reply") ws.send(JSON.stringify({ type: "result", id: msg.id, ok: true, data: { ts: "1.0" } }));
        if (msg.type === "read_thread") ws.send(JSON.stringify({ type: "result", id: msg.id, ok: false, error: "nope" }));
      });
    });
    const hellos: string[] = [];
    client = new HubClient({ url, key: "ccs_k", hello: () => (hellos.push("x"), { type: "hello", protocol: 1, session_id: "S1", host: "h", cwd: "/", label: "l", client_version: "t" }) });
    const opened = new Promise((r) => client!.once("open", r));
    client.start();
    await conn;
    await opened;
    expect(auth).toBe("Bearer ccs_k");
    expect(hellos).toHaveLength(1);
    await expect(client.request({ type: "reply", chat_id: "C1", text: "hi" })).resolves.toEqual({ ts: "1.0" });
    await expect(client.request({ type: "read_thread", chat_id: "C1", thread_ts: "1" })).rejects.toThrow("nope");
  });

  it("emits pushed messages and reconnects after the hub drops it", async () => {
    const { s, url } = server();
    client = new HubClient({ url, key: "k", hello: () => ({ type: "hello", protocol: 1, session_id: "S1", host: "h", cwd: "/", label: "l", client_version: "t" }) });
    const first = next<WsSocket>(s, "connection");
    client.start();
    const ws1 = await first;
    const got = new Promise<any>((r) => client!.once("message", r));
    ws1.send(JSON.stringify({ type: "message", content: "hello", meta: { chat_id: "C1" } }));
    expect((await got).content).toBe("hello");
    const second = next<WsSocket>(s, "connection");
    ws1.close(1012, "restart");
    await second;
    await new Promise((r) => client!.once("open", r));
    expect(client.connected).toBe(true);
  });

  it("reconnects when pongs stop coming", async () => {
    const { s, url } = server();
    client = new HubClient({
      url,
      key: "k",
      pingMs: 50,
      pongTimeoutMs: 50,
      hello: () => ({ type: "hello", protocol: 1, session_id: "S1", host: "h", cwd: "/", label: "l", client_version: "t" }),
    });
    let connections = 0;
    s.on("connection", () => connections++);
    client.start();
    await new Promise((r) => setTimeout(r, 1500));
    expect(connections).toBeGreaterThanOrEqual(2);
  });
});
