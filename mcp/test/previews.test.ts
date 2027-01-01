import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import type { Agent } from "../src/agents";
import { slackSession } from "../src/session";

let server: WebSocketServer | undefined;
afterEach(() => server?.close());

describe("link previews", () => {
  it("are only turned off when the session asks", async () => {
    const replies: any[] = [];
    server = new WebSocketServer({ port: 0 });
    const welcomed = new Promise<void>((done) =>
      server!.on("connection", (ws) =>
        ws.on("message", (d) => {
          if (String(d) === "ping") return;
          const m = JSON.parse(String(d));
          if (m.type === "hello") {
            ws.send(JSON.stringify({ type: "welcome", person: "p", bindings: [] }));
            setTimeout(done, 50);
          } else {
            replies.push(m);
            ws.send(JSON.stringify({ type: "result", id: m.id, ok: true, data: {} }));
          }
        }),
      ),
    );
    const agent: Agent = { name: "claude", pid: 1, enabled: true, startHint: "", instructions: "", follow: (on) => on("S1"), deliver: async () => {} };
    const { port } = server.address() as { port: number };
    const session = slackSession(agent, { hub_url: `http://127.0.0.1:${port}`, key: "ccs_test" }, mkdtempSync(`${tmpdir()}/p-`), () => {});
    session.start();
    await welcomed;
    expect((await session.callTool("reply", { chat_id: "C1", text: "a", previews: false })).isError).toBe(false);
    await session.callTool("reply", { chat_id: "C1", text: "b", previews: true });
    await session.callTool("reply", { chat_id: "C1", text: "c" });
    expect(replies.map((r) => r.previews)).toEqual([false, undefined, undefined]);
    await session.close();
  });
});
