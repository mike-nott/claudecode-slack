#!/usr/bin/env node
/**
 * claudecode-slack channel server. Claude Code starts one per session. It connects to the
 * hub, pushes Slack messages into the session as channel events, and gives Claude tools
 * to reply and read Slack context.
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ListToolsRequestSchema, CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { appendFileSync, watchFile } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./config.js";
import { HubClient } from "./hub-client.js";
import { checkFiles, getFile, uploadFile } from "./files.js";
import { PROTOCOL_VERSION, type ChannelEvent, type ClientMessage, type UploadTicket } from "./protocol.js";
import {
  cacheDir,
  ensureCacheDir,
  findClaudePid,
  processArgs,
  channelsEnabled,
  readHookRecord,
  hookFile,
  cleanStaleHookFiles,
  gitRemote,
  sessionLabel,
} from "./identity.js";

const VERSION = "0.2.0";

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
const config = loadConfig();
const claudePid = findClaudePid();
const enabled = process.env.CLAUDECODE_SLACK_FORCE === "1" || (claudePid !== null && channelsEnabled(processArgs(claudePid)));
const cwd = process.env.CLAUDE_PROJECT_DIR || process.cwd();

let sessionId = process.env.CLAUDE_CODE_SESSION_ID || (claudePid ? readHookRecord(claudePid)?.session_id : undefined) || "";
let previousSessionId: string | undefined;
let bindings: Array<{ chat_id: string; channel_name: string }> = [];
let person = "";

log("start", { pid: process.pid, claudePid, enabled, sessionId, cwd, configured: Boolean(config) });

const hello = (): ClientMessage => ({
  type: "hello",
  protocol: PROTOCOL_VERSION,
  session_id: sessionId,
  previous_session_id: previousSessionId,
  host: hostname().replace(/\.local(domain)?$/, ""),
  cwd,
  git_remote: gitRemote(cwd),
  label: sessionLabel(cwd),
  claude_pid: claudePid ?? undefined,
  client_version: VERSION,
});

// Keep this minimal: the rules for answering come from the hub with each message,
// so they can change with a hub deploy and never conflict with what is written here.
const instructions = [
  'Slack messages arrive as <channel source="slack" chat_id="..." user="..." sender="human|bot">, with thread_ts="..." when the message is inside a thread.',
  "Each one ends with the hub's rules for answering it. Follow those rules.",
  "Answer with the reply tool, which can also attach images and other files. Use read_thread and read_channel for earlier messages, and get_file to open a file someone attached.",
].join(" ");

const mcp = new Server(
  { name: "claudecode-slack", version: VERSION },
  { capabilities: { experimental: { "claude/channel": {} }, tools: {} }, instructions },
);

const hub = config
  ? new HubClient({ url: config.hub_url, key: config.key, hello, log })
  : null;

hub?.on("welcome", (m: { person: string; bindings: typeof bindings }) => {
  person = m.person;
  bindings = m.bindings;
  log("welcome", m);
});
hub?.on("message", async (m: ChannelEvent) => {
  log("message in", { chat_id: m.meta.chat_id, ts: m.meta.ts, user: m.meta.user });
  await mcp.notification({ method: "notifications/claude/channel", params: { content: m.content, meta: m.meta } });
});
hub?.on("error", (m: { error: string }) => log("hub error", m.error));

const notReady = (): string | null => {
  if (!config) return "Slack is not set up on this machine. Run: claudecode-slack install";
  if (!enabled) return "This session was started without Slack channels. Restart it with: claude --dangerously-load-development-channels server:slack";
  if (!hub?.connected) return "Not connected to the Slack hub right now (it reconnects automatically).";
  return null;
};

const text = (t: string, isError = false) => ({ content: [{ type: "text" as const, text: t }], isError });

mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "reply",
      description: "Post a message in a Slack channel this session is connected to. Pass thread_ts only when answering a message that has one; without it the message goes in the main channel. Attach images or other files from this computer with files.",
      inputSchema: {
        type: "object",
        properties: {
          chat_id: { type: "string", description: "Channel id, from the chat_id attribute of the incoming message" },
          text: { type: "string", description: "Message text (markdown is converted for Slack). May be left out when files are attached." },
          files: { type: "array", items: { type: "string" }, description: "Paths of local files to attach, of any type. Images show as pictures. Everyone in the channel can open them." },
          thread_ts: { type: "string", description: "Thread to reply in, from the message's thread_ts attribute. Leave out for messages in the main channel." },
        },
        required: ["chat_id"],
      },
    },
    {
      name: "read_thread",
      description: "Read the messages in a Slack thread in a connected channel.",
      inputSchema: {
        type: "object",
        properties: { chat_id: { type: "string" }, thread_ts: { type: "string" } },
        required: ["chat_id", "thread_ts"],
      },
    },
    {
      name: "read_channel",
      description: "Read recent messages in a connected Slack channel, oldest first.",
      inputSchema: {
        type: "object",
        properties: { chat_id: { type: "string" }, limit: { type: "number", description: "1-100, default 20" } },
        required: ["chat_id"],
      },
    },
    {
      name: "get_file",
      description: "Open a file attached to a Slack message, using the file_id shown with it. Saves it on this computer and gives the path. Images are also shown.",
      inputSchema: {
        type: "object",
        properties: { file_id: { type: "string", description: "The file_id shown in the message, for example F0123ABCD" } },
        required: ["file_id"],
      },
    },
    {
      name: "status",
      description: "Show whether this session is connected to Slack, and which channels it is bound to.",
      inputSchema: { type: "object", properties: {} },
    },
  ],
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
      return text(files.length ? `sent with ${files.length} file${files.length > 1 ? "s" : ""}` : "sent");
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

if (hub && enabled) {
  // Wait briefly for a session id if neither the env var nor the hook file had one yet.
  for (let i = 0; !sessionId && claudePid && i < 20; i++) {
    await new Promise((r) => setTimeout(r, 250));
    sessionId = readHookRecord(claudePid)?.session_id ?? "";
  }
  if (!sessionId) log("no session id; not connecting");
  else hub.start();

  // /clear starts a new session id in the same terminal: follow it.
  if (claudePid) {
    watchFile(hookFile(claudePid), { interval: 1000 }, () => {
      const rec = readHookRecord(claudePid);
      if (!rec?.session_id || rec.session_id === sessionId) return;
      log("session id changed", { from: sessionId, to: rec.session_id, source: rec.source });
      previousSessionId = sessionId || undefined;
      sessionId = rec.session_id;
      if (hub.connected) hub.sendHello();
      else hub.start();
    });
  }
}

const shutdown = () => {
  hub?.stop();
  process.exit(0);
};
process.stdin.on("close", shutdown);
process.on("SIGTERM", shutdown);
