/** What differs between the coding agents: finding the session, and handing it a message. */
import { watchFile } from "node:fs";
import type { ChannelEvent } from "./protocol.js";
import { channelsEnabled, findClaudePid, findProcess, hookFile, processArgs, readHookRecord } from "./identity.js";
import { typedMessage, currentCodexSession, onHold, openSessionFiles, queueToCodex, sleep } from "./codex.js";

export type AgentName = "claude" | "codex" | "omp" | "antigravity";

/** Called with the session's id, and the id it replaces when the conversation was started afresh. */
export type OnSession = (id: string, previous?: string) => void;

export interface Agent {
  name: AgentName;
  pid: number | null;
  /** False when this session wasn't started to join Slack. */
  enabled: boolean;
  /** How to start one that does. */
  startHint: string;
  instructions: string;
  /** True when messages wait in our client until the session is idle, not in the agent itself. */
  holds?: boolean;
  /** Reports the session id once known, and again whenever it changes. */
  follow(onSession: OnSession): void;
  /** Resolves with a note for the sender if the message arrived but won't be read yet. */
  deliver(event: ChannelEvent): Promise<string | void>;
}

type Log = (...a: unknown[]) => void;
export type Notify = (event: ChannelEvent) => Promise<void>;

const TOOLS = "Answer with the reply tool, which can also attach images and other files. Use read_thread and read_channel for earlier messages, and get_file to open a file someone attached.";

export function claudeAgent(notify: Notify, log: Log): Agent {
  const pid = findClaudePid();
  return {
    name: "claude",
    pid,
    enabled: process.env.CLAUDECODE_SLACK_FORCE === "1" || (pid !== null && channelsEnabled(processArgs(pid))),
    startHint: "claude --dangerously-load-development-channels server:slack",
    // Keep this minimal: the rules for answering come from the hub with each message,
    // so they can change with a hub deploy and never conflict with what is written here.
    instructions: [
      'Slack messages arrive as <channel source="slack" chat_id="..." user="..." sender="human|bot">, with thread_ts="..." when the message is inside a thread.',
      "Each one ends with the hub's rules for answering it. Follow those rules.",
      TOOLS,
    ].join(" "),
    follow(onSession) {
      let current = process.env.CLAUDE_CODE_SESSION_ID || (pid ? readHookRecord(pid)?.session_id : undefined) || "";
      const started = async () => {
        // Wait briefly for a session id if neither the env var nor the hook file had one yet.
        for (let i = 0; !current && pid && i < 20; i++) {
          await new Promise((r) => setTimeout(r, 250));
          current = readHookRecord(pid)?.session_id ?? "";
        }
        if (current) onSession(current);
        else log("no session id; not connecting");
        // /clear starts a new session id in the same terminal: follow it.
        if (!pid) return;
        watchFile(hookFile(pid), { interval: 1000 }, () => {
          const rec = readHookRecord(pid);
          if (!rec?.session_id || rec.session_id === current) return;
          log("session id changed", { from: current, to: rec.session_id, source: rec.source });
          const previous = current || undefined;
          current = rec.session_id;
          onSession(current, previous);
        });
      };
      void started();
    },
    deliver: notify,
  };
}

export function codexAgent(log: Log): Agent {
  const pid = findProcess("codex");
  // The shared background service holds many sessions, so this one couldn't be told apart.
  const shared = pid !== null && /\sapp-server(\s|$)/.test(processArgs(pid));
  let current = "";
  let path = "";
  let refresh = () => {};
  return {
    name: "codex",
    pid,
    enabled: pid !== null && !shared,
    startHint: "codex --no-daemon --profile slack",
    instructions: `Messages that start with [Slack message ...] come from Slack through a hub. Each one ends with the hub's rules for answering it. Follow those rules. ${TOOLS}`,
    follow(onSession) {
      let since = 0;
      refresh = () => {
        const s = pid ? currentCodexSession(openSessionFiles(pid)) : null;
        if (!s || s.id === current) return;
        path = s.path;
        // A conversation created after the last one was found is /clear or /new, so its channel
        // moves along. An older one was resumed, and has its own channel.
        const previous = current && s.created > since ? current : undefined;
        log("codex session", { from: current, to: s.id, fresh: Boolean(previous) });
        current = s.id;
        since = Date.now();
        onSession(current, previous);
      };
      const tick = () => {
        refresh();
        setTimeout(tick, current ? 10_000 : 1000);
      };
      tick();
    },
    async deliver(event) {
      // Look again first: the user may have just switched conversation.
      refresh();
      const held = onHold(path);
      await queueToCodex(current, typedMessage(event));
      if (!held) return;
      await sleep(5000);
      if (onHold(path)) return "Codex was interrupted, so this message is on hold. It will be read once something is typed in its terminal.";
    },
  };
}

/** The link to the OMP add-on (omp-extension.ts), which runs inside the session. */
export interface OmpLink {
  send(text: string): Promise<void>;
  onSession(handler: (s: { id: string; previous?: string }) => void): void;
}

export function ompAgent(link: OmpLink, log: Log): Agent {
  return {
    name: "omp",
    pid: process.ppid,
    // Only the add-on starts it this way, and only for a session that joins Slack.
    enabled: true,
    startHint: "omp-slack",
    holds: true,
    instructions: "",
    follow(onSession) {
      let current = "";
      link.onSession(({ id, previous }) => {
        if (!id || id === current) return;
        log("omp session", { from: current, to: id, previous });
        current = id;
        onSession(id, previous);
      });
    },
    deliver: (event) => link.send(typedMessage(event, "Answer with the slack_reply tool.")),
  };
}

/** The link to the open Antigravity terminal (agy.ts). */
export interface AntigravityLink {
  send(conversation: string, text: string): Promise<void>;
  onConversation(handler: (id: string, previous?: string) => void): void;
}

export function antigravityAgent(link: AntigravityLink, server: string, log: Log): Agent {
  let current = "";
  return {
    name: "antigravity",
    pid: process.pid,
    enabled: true,
    startHint: "agy-slack",
    holds: true,
    instructions: "",
    follow(onSession) {
      link.onConversation((id, previous) => {
        log("antigravity conversation", { from: current, to: id, previous });
        current = id;
        onSession(id, previous);
      });
    },
    deliver: (event) => link.send(current, typedMessage(event, `Answer with the reply tool of the ${server} MCP server.`)),
  };
}
