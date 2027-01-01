/**
 * OMP add-on: `omp -e omp-extension.js` starts a session that joins Slack.
 * It runs the same client as the other agents (server.js) next to the session, puts Slack messages
 * into the session, and gives OMP the client's tools. OMP runs add-ons inside its own process, so
 * an error that got out of here would end the user's session: everything is caught.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { TOOLS, type Tool } from "./tools.js";

type Json = Record<string, any>;
const NOT_JOINED = "This session isn't connected to Slack. Only the main session of omp-slack is.";
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** JSON-RPC over the client's stdin and stdout. */
class Client {
  private child: ChildProcess;
  private n = 0;
  private calls = new Map<number, { resolve: (r: any) => void; reject: (e: Error) => void }>();
  ready: Promise<unknown>;

  constructor(serverJs: string, cwd: string, deliver: (text: string) => Promise<void>, onExit: () => void) {
    this.child = spawn("node", [serverJs, "--agent", "omp"], { cwd, stdio: ["pipe", "pipe", "ignore"] });
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      for (const c of this.calls.values()) c.reject(new Error("The Slack client stopped. It restarts by itself; try again in a moment."));
      this.calls.clear();
      onExit();
    };
    this.child.on("error", end);
    this.child.on("exit", end);
    this.child.stdin!.on("error", () => {});
    createInterface({ input: this.child.stdout! }).on("line", (line) => {
      let m: Json;
      try {
        m = JSON.parse(line);
      } catch {
        return;
      }
      if (m.method === "slack/deliver") {
        deliver(String(m.params?.text ?? "")).then(
          () => this.write({ id: m.id, result: {} }),
          (e) => this.write({ id: m.id, error: { code: -32000, message: e instanceof Error ? e.message : String(e) } }),
        );
      } else if (m.method && m.id !== undefined) {
        this.write({ id: m.id, result: {} });
      } else if (this.calls.has(m.id)) {
        const c = this.calls.get(m.id)!;
        this.calls.delete(m.id);
        if (m.error) c.reject(new Error(m.error.message));
        else c.resolve(m.result);
      }
    });
    this.ready = this.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "omp", version: "1" } }).then(() => this.notify("notifications/initialized"));
    this.ready.catch(() => {});
  }

  private write(m: Json) {
    if (this.child.stdin!.writable) this.child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
  }
  notify(method: string, params: Json = {}) {
    this.write({ method, params });
  }
  request(method: string, params: Json): Promise<any> {
    const id = ++this.n;
    return new Promise((resolve, reject) => {
      this.calls.set(id, { resolve, reject });
      this.write({ id, method, params });
    });
  }
  /** Closing its input tells the client that the session has ended. */
  stop() {
    this.child.stdin!.end();
  }
}

function parameters(z: any, { inputSchema: s }: Tool) {
  const fields: Json = {};
  for (const [name, p] of Object.entries(s.properties)) {
    let f = p.type === "number" ? z.number() : p.type === "boolean" ? z.boolean() : p.type === "array" ? z.array(z.string()) : z.string();
    if (p.description) f = f.describe(p.description);
    fields[name] = s.required?.includes(name) ? f : f.optional();
  }
  return z.object(fields);
}

export function createExtension(serverJs: string, restartMs = 5000, pollMs = 300) {
  return function claudecodeSlack(pi: any) {
    let client: Client | undefined;
    let ctx: any;
    let session = "";
    let stopping = false;

    // Slack messages wait for the current job, so they can't make the agent drop it half-way.
    // They wait here, not in OMP's own queue, which stays on hold after the user presses Esc.
    const deliver = async (text: string) => {
      while (!stopping && !ctx.isIdle()) await wait(pollMs);
      if (stopping) throw new Error("the session was closed");
      pi.sendUserMessage(text);
      // Give the job time to start, so the next message waits for it.
      await wait(pollMs * 3);
    };

    const start = () => {
      if (stopping) return;
      client = new Client(serverJs, ctx.cwd, deliver, () => {
        client = undefined;
        if (!stopping) setTimeout(start, restartMs).unref?.();
      });
      if (session) report(session);
    };
    const report = (id: string, previous?: string) => {
      const c = client;
      c?.ready.then(() => c.notify("slack/session", { id, ...(previous ? { previous } : {}) })).catch(() => {});
    };

    const follow = (event: Json, context: any) => {
      try {
        // Not for subagents, which load the same add-ons, or for one-off runs like omp -p.
        if (context.agent?.kind === "sub" || context.mode !== "tui") return;
        ctx = context;
        const id = context.sessionManager.getSessionId();
        if (!id || id === session) return;
        // A resumed session has its own channel. A new one started here takes over this one's.
        const previous = session && event?.reason !== "resume" ? session : undefined;
        session = id;
        if (client) report(id, previous);
        else start();
      } catch {
        /* never break the session */
      }
    };
    for (const e of ["session_start", "session_switch", "session_branch"]) pi.on(e, follow);
    pi.on("session_shutdown", (_e: Json, context: any) => {
      if (context?.agent?.kind === "sub") return;
      stopping = true;
      client?.stop();
    });

    for (const tool of TOOLS) {
      pi.registerTool({
        name: `slack_${tool.name}`,
        label: `Slack ${tool.name.replace("_", " ")}`,
        description: tool.description,
        parameters: parameters(pi.zod, tool),
        // Without this OMP leaves the tool out of what the model sees.
        loadMode: "essential",
        // Runs without an approval prompt, as in Codex. Who may message the session is set on the hub.
        approval: "read",
        async execute(_id: string, args: Json) {
          const say = (text: string) => ({ content: [{ type: "text", text }], details: {}, isError: true });
          if (!client) return say(session ? "The Slack client is restarting. Try again in a moment." : NOT_JOINED);
          try {
            const r = await client.request("tools/call", { name: tool.name, arguments: args });
            return { content: r.content, details: {}, ...(r.isError ? { isError: true } : {}) };
          } catch (e) {
            return say(e instanceof Error ? e.message : String(e));
          }
        },
      });
    }
  };
}

export default createExtension(join(dirname(fileURLToPath(import.meta.url)), "server.js"));
