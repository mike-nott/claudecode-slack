import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createExtension } from "../src/omp-extension";
import { TOOLS } from "../src/tools";

const fake = fileURLToPath(new URL("./fixtures/fake-client.mjs", import.meta.url));

/** Just enough of zod for the add-on to describe its inputs. */
const field = (kind: string): any => ({ kind, required: true, describe(d: string) { return { ...this, d }; }, optional() { return { ...this, required: false }; } });
const zod = { string: () => field("string"), number: () => field("number"), array: () => field("array"), boolean: () => field("boolean"), object: (o: any) => o };

let stop = () => {};
afterEach(() => stop());

function omp() {
  const logFile = join(mkdtempSync(join(tmpdir(), "omp-")), "log.jsonl");
  process.env.FAKE_LOG = logFile;
  const handlers: Record<string, (e: any, c: any) => void> = {};
  const tools: Record<string, any> = {};
  const sent: string[] = [];
  const state = { idle: true };
  createExtension(fake, 50, 10)({
    zod,
    on: (e: string, h: any) => void (handlers[e] = h),
    registerTool: (t: any) => void (tools[t.name] = t),
    sendUserMessage: (t: string) => void sent.push(t),
  });
  const ctx = (id: string, extra = {}) => ({ mode: "tui", agent: { kind: "main" }, cwd: tmpdir(), isIdle: () => state.idle, sessionManager: { getSessionId: () => id }, ...extra });
  const log = () => (existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  const sessions = () => log().filter((m) => m.method === "slack/session").map((m) => m.params);
  const fire = (e: string, id: string, reason?: string, extra = {}) => handlers[e]({ type: e, reason }, ctx(id, extra));
  stop = () => fire("session_shutdown", "S1");
  return { tools, sent, state, log, sessions, fire, call: (name: string, args = {}) => tools[name].execute("t", args) };
}

describe("OMP add-on", () => {
  it("offers every Slack tool, always loaded, with the same inputs", () => {
    const { tools } = omp();
    expect(Object.keys(tools)).toEqual(TOOLS.map((t) => `slack_${t.name}`));
    expect(tools.slack_reply).toMatchObject({ loadMode: "essential", approval: "read" });
    expect(tools.slack_reply.parameters.chat_id).toMatchObject({ kind: "string", required: true });
    expect(tools.slack_reply.parameters.files).toMatchObject({ kind: "array", required: false });
    expect(tools.slack_reply.parameters.previews).toMatchObject({ kind: "boolean", required: false });
  });

  it("starts the client with the session's id, and passes tool calls on", async () => {
    const o = omp();
    o.fire("session_start", "S1");
    await vi.waitFor(() => expect(o.sessions()).toEqual([{ id: "S1" }]));
    expect(o.log()[0]).toEqual({ started: ["--agent", "omp"] });
    expect((await o.call("slack_status")).content[0].text).toBe("ok status");
  });

  it("moves the channel to a new session, but not to a resumed one", async () => {
    const o = omp();
    o.fire("session_start", "S1");
    o.fire("session_switch", "S2", "new");
    o.fire("session_switch", "S2", "new");
    o.fire("session_switch", "S9", "resume");
    await vi.waitFor(() => expect(o.sessions()).toEqual([{ id: "S1" }, { id: "S2", previous: "S1" }, { id: "S9" }]));
  });

  it("stays out of subagents and one-off runs", async () => {
    const o = omp();
    o.fire("session_start", "S1", undefined, { agent: { kind: "sub" } });
    o.fire("session_start", "S1", undefined, { mode: "print" });
    expect((await o.call("slack_reply", { chat_id: "C1" })).content[0].text).toContain("isn't connected to Slack");
    expect(o.log()).toEqual([]);
  });

  it("holds messages until the session is idle, then passes them in order", async () => {
    const o = omp();
    o.fire("session_start", "S1");
    o.state.idle = false;
    await o.call("slack_reply", { text: "push one,two" });
    await new Promise((r) => setTimeout(r, 80));
    expect(o.sent).toEqual([]);
    expect(o.log().some((m) => m.id === "d-one")).toBe(false);
    o.state.idle = true;
    await vi.waitFor(() => expect(o.log().filter((m) => String(m.id).startsWith("d-"))).toHaveLength(2));
    expect(o.sent).toEqual(["one", "two"]);
  });

  it("restarts the client if it stops, with the same session", async () => {
    const o = omp();
    o.fire("session_start", "S1");
    await vi.waitFor(() => expect(o.sessions()).toHaveLength(1));
    expect((await o.call("slack_reply", { text: "crash" })).content[0].text).toContain("stopped");
    await vi.waitFor(() => expect(o.sessions()).toEqual([{ id: "S1" }, { id: "S1" }]));
    expect((await o.call("slack_status")).content[0].text).toBe("ok status");
  });

  it("closes the client with the session", async () => {
    const o = omp();
    o.fire("session_start", "S1");
    await vi.waitFor(() => expect(o.sessions()).toHaveLength(1));
    o.fire("session_shutdown", "S1");
    await vi.waitFor(() => expect(o.log().at(-1)).toEqual({ closed: true }));
    await new Promise((r) => setTimeout(r, 100));
    expect(o.log().filter((m) => m.started)).toHaveLength(1);
  });
});
