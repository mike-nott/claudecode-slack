import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { approval, callSession, conversationLog, listen, MCP_NAME, sendHidden, writeWorkspace } from "../src/antigravity";

const A = "a22d47ba-da2c-4675-8bcc-c172521aa388";
const B = "4e049b2b-9565-4fa3-bd13-6b914b0fdf0c";
const C = "c8f49d50-a7e5-4c1d-af2a-2eb28673c396";
const temp = () => mkdtempSync(join(tmpdir(), "agy-"));
const cleanup: Array<() => void> = [];
afterEach(() => cleanup.splice(0).forEach((f) => f()));

describe("following the conversation", () => {
  const streaming = (id: string) => `I1227 10:43:45.140180     703 conversation_manager.go:2297] Streaming conversation ${id}\n`;
  const created = (id: string) => `I1227 10:43:45.139416     703 server.go:1563] Created conversation ${id} (backend=X)\n`;

  it("spots a first, a new and a resumed conversation", () => {
    const log = join(temp(), "log");
    const read = conversationLog(log);
    expect(read()).toEqual([]);
    writeFileSync(log, "other line\n" + created(A) + streaming(A) + streaming(A));
    expect(read()).toEqual([{ id: A }]);
    appendFileSync(log, created(B) + streaming(B));
    expect(read()).toEqual([{ id: B, previous: A }]);
    appendFileSync(log, streaming(C) + streaming(B));
    expect(read()).toEqual([{ id: C }, { id: B }]);
    expect(read()).toEqual([]);
  });

  it("waits for the rest of a half-written line", () => {
    const log = join(temp(), "log");
    const read = conversationLog(log);
    writeFileSync(log, streaming(A).slice(0, -20));
    expect(read()).toEqual([]);
    appendFileSync(log, streaming(A).slice(-20));
    expect(read()).toEqual([{ id: A }]);
  });
});

describe("sending a message", () => {
  const send = (command: string, signal = new AbortController().signal, dir = temp()) => sendHidden(A, "hi $(whoami)\n\"two\"", { cwd: dir, dir, signal, command });
  const sentLine = `echo "x] Forwarding user message to conversation $CCS_ID (items=1)" >> "$CCS_LOG"`;

  it("finishes once the log shows it was sent, then closes the hidden terminal", async () => {
    const dir = temp();
    await send(`printf %s "$CCS_TEXT" > got; echo $$ > pid; sleep 0.3; ${sentLine}; sleep 60`, undefined, dir);
    expect(readFileSync(join(dir, "got"), "utf8")).toBe('hi $(whoami)\n"two"');
    await new Promise((r) => setTimeout(r, 100));
    expect(() => process.kill(Number(readFileSync(join(dir, "pid"), "utf8")), 0)).toThrow();
    expect(readdirSync(dir).filter((f) => f.startsWith("send-"))).toEqual([]);
  });

  it("fails if the terminal closes without sending it", async () => {
    await expect(send("exit 3")).rejects.toThrow("couldn't open the conversation");
    // The real command also ends when agy does, although its input pipe stays open.
    await expect(send("tail -f /dev/null | { false; kill 0; }")).rejects.toThrow("couldn't open the conversation");
  });

  it("stops waiting when the session is closed", async () => {
    const closing = new AbortController();
    setTimeout(() => closing.abort(), 100);
    await expect(send("sleep 60", closing.signal)).rejects.toThrow("closed");
  });
});

describe("tools", () => {
  const ok = (text: string) => ({ content: [{ type: "text" as const, text }], isError: false });

  it("go to the terminal that has the conversation open, and to no other", async () => {
    const dir = temp();
    const server = listen(dir, (call) => (call.conversation === A ? Promise.resolve(ok(`${call.name} ${JSON.stringify(call.args)}`)) : null));
    cleanup.push(() => server.close());
    const big = "x".repeat(200_000);
    expect(await callSession(dir, { conversation: A, name: "reply", args: { text: big } })).toEqual(ok(`reply {"text":"${big}"}`));
    expect((await callSession(dir, { conversation: B, name: "reply", args: {} })).isError).toBe(true);
    expect((await callSession(join(dir, "none"), { conversation: A, name: "reply", args: {} })).content[0]).toMatchObject({ text: expect.stringContaining("isn't connected to Slack") });
  });

  it("skip the approval prompt only when they are ours", () => {
    const call = (name: string, ServerName: string) => ({ toolCall: { name, args: { ServerName, ToolName: "reply" } } });
    expect(approval(call("call_mcp_tool", MCP_NAME))).toEqual({ decision: "auto_approve" });
    expect(approval(call("call_mcp_tool", "other"))).toEqual({});
    expect(approval(call("run_command", MCP_NAME))).toEqual({});
    expect(approval(undefined)).toEqual({});
  });

  it("are set up in a folder of their own", () => {
    const dir = writeWorkspace(join(temp(), "w"), "/x y/agy-tools.js");
    expect(JSON.parse(readFileSync(join(dir, ".agents/mcp_config.json"), "utf8")).mcpServers[MCP_NAME].args).toEqual(["/x y/agy-tools.js"]);
    expect(readFileSync(join(dir, ".agents/hooks.json"), "utf8")).toContain('\\"/x y/agy-tools.js\\" approve');
    expect(existsSync(join(dir, ".agents"))).toBe(true);
  });
});
