#!/usr/bin/env node
/**
 * claudecode-slack server. Claude Code starts one per session, as do Codex (--agent codex) and
 * the OMP add-on (--agent omp).
 * It connects to the hub, passes Slack messages into the session, and gives the agent tools
 * to reply and read Slack context.
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ListToolsRequestSchema, CallToolRequestSchema, EmptyResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { appendFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./config.js";
import { HubClient } from "./hub-client.js";
import { checkFiles, getFile, uploadFile } from "./files.js";
import { PROTOCOL_VERSION, type ChannelEvent, type ClientMessage, type UploadTicket } from "./protocol.js";
import { TOOLS } from "./tools.js";
import { claudeAgent, codexAgent, ompAgent, type Agent } from "./agents.js";
import { inOrder } from "./codex.js";
import { cacheDir, ensureCacheDir, cleanStaleHookFiles, gitRemote, sessionLabel } from "./identity.js";

const VERSION = "0.4.0";

ensureCacheDir();
const logFile = join(cacheDir, `mcp-${process.pid}.log`);
const log = (...a: unknown[]) => {
  try {
    appendFileSync(logFile, `${new Date().toISOString()} ${a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")}\n`);
  } catch {
    /* logging must never break the session */
  }
};

cleanStaleHookFiles();
const wanted = process.argv[process.argv.indexOf("--agent") + 1];
const agent: Agent =
  wanted === "codex" ? codexAgent(log)
  : wanted === "omp" ? ompAgent({
      // The add-on answers once the session has the message, which can be much later if it's busy.
      send: async (text) => void (await mcp.request({ method: "slack/deliver", params: { text } } as any, EmptyResultSchema, { timeout: 7 * 86_400_000 })),
      onSession: (handler) => {
        mcp.fallbackNotificationHandler = async (n) => {
          if (n.method === "slack/session") handler(n.params as { id: string; previous?: string });
        };
      },
    }, log)
  : claudeAgent((m) => mcp.notification({ method: "notifications/claude/channel", params: { content: m.content, meta: m.meta } }), log);
const config = loadConfig(agent.name);
const cwd = process.env.CLAUDE_PROJECT_DIR || process.cwd();

let sessionId = "";
let previousSessionId: string | undefined;
let bindings: Array<{ chat_id: string; channel_name: string }> = [];
let person = "";
let closing = false;

log("start", { pid: process.pid, agent: agent.name, agentPid: agent.pid, enabled: agent.enabled, cwd, configured: Boolean(config) });

const hello = (): ClientMessage => ({
  type: "hello",
  protocol: PROTOCOL_VERSION,
  session_id: sessionId,
  previous_session_id: previousSessionId,
  host: hostname().replace(/\.local(domain)?$/, ""),
  cwd,
  git_remote: gitRemote(cwd),
  label: sessionLabel(cwd),
  claude_pid: agent.pid ?? undefined,
  agent: agent.name,
  client_version: VERSION,
});

const mcp: Server = new Server(
  { name: "claudecode-slack", version: VERSION },
  { capabilities: { ...(agent.name === "claude" ? { experimental: { "claude/channel": {} } } : {}), tools: {} }, instructions: agent.instructions },
);

const hub = config
  ? new HubClient({ url: config.hub_url, key: config.key, hello, log })
  : null;

hub?.on("welcome", (m: { person: string; bindings: typeof bindings }) => {
  person = m.person;
  bindings = m.bindings;
  log("welcome", m);
});
const oneAtATime = inOrder();
const waiting = new Set<ChannelEvent>();
// Answers where the message was, so it isn't left waiting without anyone knowing.
const tell = (m: ChannelEvent, text: string) =>
  hub!.request({ type: "reply", chat_id: m.meta.chat_id, text, thread_ts: m.meta.thread_ts }).catch((x) => log("could not say so in Slack", String(x)));
hub?.on("message", (m: ChannelEvent) => {
  waiting.add(m);
  return oneAtATime(async () => {
    log("message in", { chat_id: m.meta.chat_id, ts: m.meta.ts, user: m.meta.user });
    try {
      const note = await agent.deliver(m);
      if (note) await tell(m, note);
    } catch (e) {
      if (closing) return;
      const why = e instanceof Error ? e.message : String(e);
      log("delivery failed", why);
      await tell(m, `This message didn't reach the session: ${why}`);
    } finally {
      if (!closing) waiting.delete(m);
    }
  });
});
hub?.on("error", (m: { error: string }) => log("hub error", m.error));

const notReady = (): string | null => {
  if (!config) return `Slack is not set up on this machine. Run: claudecode-slack install${agent.name === "claude" ? "" : ` --agent ${agent.name}`}`;
  if (!agent.enabled) return `This session was started without Slack. Restart it with: ${agent.startHint}`;
  if (!sessionId) return "This session has no id yet. Try again in a moment.";
  if (!hub?.connected) return "Not connected to the Slack hub right now (it reconnects automatically).";
  return null;
};

const text = (t: string, isError = false) => ({ content: [{ type: "text" as const, text: t }], isError });

mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: TOOLS,
}));

mcp.setRequestHandler(CallToolRequestSchema, async (req) => {
  const args = (req.params.arguments ?? {}) as Record<string, any>;
  const name = req.params.name;
  if (name === "status") {
    const problem = notReady();
    if (problem) return text(problem);
    const s = (await hub!.request({ type: "status" })) as { bindings: typeof bindings; person: string; app: string };
    const chans = s.bindings.length ? s.bindings.map((b) => `#${b.channel_name} (${b.chat_id})`).join(", ") : "none yet: pick one on the hub's admin page";
    return text(`Connected to Slack as ${s.person} via @${s.app}. Session ${sessionId.slice(0, 8)}. Channels: ${chans}.`);
  }
  const problem = notReady();
  if (problem) return text(problem, true);
  try {
    if (name === "reply") {
      const local = await checkFiles(args.files ?? [], cwd);
      const files = [];
      for (const f of local) {
        files.push(await uploadFile(f, async (filename, length) => (await hub!.request({ type: "upload_start", chat_id: args.chat_id, filename, length })) as UploadTicket));
      }
      await hub!.request(
        { type: "reply", chat_id: args.chat_id, text: args.text ?? "", thread_ts: args.thread_ts, ...(files.length ? { files } : {}) },
        files.length ? 60_000 : undefined,
      );
      // Say where it went: OMP's advisor sees little else, and asks for a second post if it can't tell.
      return text(`sent ${args.thread_ts ? `in thread ${args.thread_ts}` : "in the main channel"}${files.length ? ` with ${files.length} file${files.length > 1 ? "s" : ""}` : ""}`);
    }
    if (name === "get_file") {
      const f = await getFile({ hubUrl: config!.hub_url, key: config!.key, id: String(args.file_id ?? ""), dir: join(cacheDir, "files") });
      const about = [`${f.name} (${f.mimetype}), saved to ${f.path}`, f.note].filter(Boolean).join("\n");
      return { content: [{ type: "text" as const, text: about }, ...(f.picture ? [{ type: "image" as const, ...f.picture }] : [])], isError: false };
    }
    if (name === "read_thread") {
      return text(String(await hub!.request({ type: "read_thread", chat_id: args.chat_id, thread_ts: args.thread_ts })) || "(empty)");
    }
    if (name === "read_channel") {
      return text(String(await hub!.request({ type: "read_channel", chat_id: args.chat_id, limit: args.limit })) || "(empty)");
    }
  } catch (e) {
    return text(e instanceof Error ? e.message : String(e), true);
  }
  return text(`unknown tool: ${name}`, true);
});

await mcp.connect(new StdioServerTransport());
log("mcp connected");

if (hub && agent.enabled) {
  agent.follow((id, previous) => {
    sessionId = id;
    previousSessionId = previous;
    if (hub.connected) hub.sendHello();
    else hub.start();
  });
}

const shutdown = async () => {
  if (closing) return;
  closing = true;
  // Only OMP makes messages wait here. The hub thinks they were read, so say that they weren't.
  if (agent.name === "omp" && hub?.connected) {
    const told = [...waiting].map((m) => tell(m, "The session was closed before it read this message. Send it again when the session is back."));
    await Promise.race([Promise.all(told), new Promise((r) => setTimeout(r, 5000))]);
  }
  hub?.stop();
  process.exit(0);
};
process.stdin.on("close", shutdown);
process.on("SIGTERM", shutdown);
process.on("SIGHUP", shutdown);
