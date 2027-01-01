/** One agent session's link to Slack: the hub connection, messages in, and the Slack tools. */
import { appendFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import type { Agent, AgentName } from "./agents.js";
import { inOrder } from "./codex.js";
import type { Config } from "./config.js";
import { checkFiles, getFile, uploadFile } from "./files.js";
import { HubClient } from "./hub-client.js";
import { cacheDir, ensureCacheDir, gitRemote, sessionLabel } from "./identity.js";
import { PROTOCOL_VERSION, type ChannelEvent, type ClientMessage, type UploadTicket } from "./protocol.js";

export const VERSION = "0.6.0";

export type ToolResult = { content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>; isError: boolean };
export type Log = (...a: unknown[]) => void;

export function openLog(): Log {
  ensureCacheDir();
  const file = join(cacheDir, `mcp-${process.pid}.log`);
  return (...a) => {
    try {
      appendFileSync(file, `${new Date().toISOString()} ${a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")}\n`);
    } catch {
      /* logging must never break the session */
    }
  };
}

export const installHint = (agent: AgentName) => `claudecode-slack install${agent === "claude" ? "" : ` --agent ${agent}`}`;

export function slackSession(agent: Agent, config: Config | null, cwd: string, log: Log) {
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
    if (!config) return `Slack is not set up on this machine. Run: ${installHint(agent.name)}`;
    if (!agent.enabled) return `This session was started without Slack. Restart it with: ${agent.startHint}`;
    if (!sessionId) return "This session has no id yet. Try again in a moment.";
    if (!hub?.connected) return "Not connected to the Slack hub right now (it reconnects automatically).";
    return null;
  };

  const text = (t: string, isError = false) => ({ content: [{ type: "text" as const, text: t }], isError });

  async function callTool(name: string, args: Record<string, any>): Promise<ToolResult> {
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
          { type: "reply", chat_id: args.chat_id, text: args.text ?? "", thread_ts: args.thread_ts, ...(files.length ? { files } : {}), ...(args.previews === false ? { previews: false } : {}) },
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
  }

  function start() {
    if (hub && agent.enabled) {
      agent.follow((id, previous) => {
        sessionId = id;
        previousSessionId = previous;
        if (hub.connected) hub.sendHello();
        else hub.start();
      });
    }
  }

  async function close() {
    if (closing) return;
    closing = true;
    // The hub thinks messages still waiting here were read, so say that they weren't.
    if (agent.holds && hub?.connected) {
      const told = [...waiting].map((m) => tell(m, "The session was closed before it read this message. Send it again when the session is back."));
      await Promise.race([Promise.all(told), new Promise((r) => setTimeout(r, 5000))]);
    }
    hub?.stop();
  }

  return { start, close, callTool };
}
