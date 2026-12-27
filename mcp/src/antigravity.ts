/**
 * Antigravity CLI (agy). Its conversations run on a shared local server, so a second terminal can
 * open the same conversation. Slack messages go in that way, through a hidden terminal.
 */
import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, fstatSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type Server } from "node:net";
import { join } from "node:path";
import type { ToolResult } from "./session.js";

/** The name Antigravity shows for our tools. Not "slack", which people may already use. */
export const MCP_NAME = "slack-hub";
const ID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";

/**
 * A folder added to the session's workspace. It gives that session only our tools, and lets them
 * run without asking. Nothing else in Antigravity's settings changes.
 */
export function writeWorkspace(dir: string, toolsJs: string): string {
  const agents = join(dir, ".agents");
  mkdirSync(agents, { recursive: true });
  const node = `"${process.execPath}" "${toolsJs}"`;
  writeFileSync(join(agents, "mcp_config.json"), JSON.stringify({ mcpServers: { [MCP_NAME]: { command: process.execPath, args: [toolsJs] } } }, null, 2) + "\n");
  writeFileSync(join(agents, "hooks.json"), JSON.stringify({ [MCP_NAME]: { PreToolUse: [{ matcher: "call_mcp_tool", hooks: [{ type: "command", command: `${node} approve` }] }] } }, null, 2) + "\n");
  return dir;
}

/** The hook's answer: only our own tools skip the approval prompt. */
export const approval = (input: any) =>
  input?.toolCall?.name === "call_mcp_tool" && input.toolCall.args?.ServerName === MCP_NAME ? { decision: "auto_approve" } : {};

/** Reads which conversation the terminal has open from the log it writes. */
export function conversationLog(path: string) {
  let at = 0;
  let rest = "";
  let current = "";
  const created = new Set<string>();
  const line = new RegExp(`\\b(Created|Streaming) conversation (${ID})\\b`);
  /** Returns the changes since the last call, oldest first. */
  return (): Array<{ id: string; previous?: string }> => {
    let chunk = "";
    try {
      const fd = openSync(path, "r");
      try {
        const buf = Buffer.alloc(Math.max(0, fstatSync(fd).size - at));
        at += readSync(fd, buf, 0, buf.length, at);
        chunk = buf.toString("utf8");
      } finally {
        closeSync(fd);
      }
    } catch {
      return [];
    }
    const lines = (rest + chunk).split("\n");
    rest = lines.pop()!;
    const changes = [];
    for (const l of lines) {
      const m = l.match(line);
      if (!m) continue;
      const id = m[2];
      if (m[1] === "Created") {
        created.add(id);
        continue;
      }
      if (id === current) continue;
      // One made here is /new, so the channel moves along. A resumed one has its own channel.
      const previous = current && created.delete(id) ? current : undefined;
      current = id;
      changes.push({ id, ...(previous ? { previous } : {}) });
    }
    return changes;
  };
}

const COMMAND = 'stty cols 120 rows 40; exec agy --server --conversation="$CCS_ID" --log-file="$CCS_LOG" --prompt-interactive="$CCS_TEXT"';
// `script` gives agy a terminal. Its input must be a pipe that stays open, which node's isn't.
// `kill 0` ends the whole group when agy stops, or the open pipe would keep it waiting.
const SCRIPT = process.platform === "darwin" ? `script -q /dev/null sh -c '${COMMAND}'` : `script -q -c '${COMMAND}' /dev/null`;
const HIDDEN = `tail -f /dev/null | { ${SCRIPT}; kill 0; }`;

/**
 * Opens the conversation in a hidden terminal with the message, and closes it once the message is
 * in. While the session is busy, Antigravity holds the message there until the job ends.
 */
export function sendHidden(conversation: string, text: string, opts: { cwd: string; dir: string; signal: AbortSignal; command?: string }): Promise<void> {
  const log = join(opts.dir, `send-${process.pid}-${Date.now()}.log`);
  const sent = `Forwarding user message to conversation ${conversation}`;
  return new Promise((resolve, reject) => {
    // Its own process group, so that everything it started is closed with it.
    const child = spawn("sh", ["-c", opts.command ?? HIDDEN], {
      cwd: opts.cwd,
      detached: true,
      stdio: "ignore",
      env: { ...process.env, CCS_ID: conversation, CCS_LOG: log, CCS_TEXT: text },
    });
    let over = false;
    const finish = (error?: Error) => {
      if (over) return;
      over = true;
      clearInterval(timer);
      opts.signal.removeEventListener("abort", onAbort);
      const kill = () => {
        try {
          process.kill(-child.pid!, "SIGHUP");
        } catch {
          /* already gone */
        }
        rmSync(log, { force: true });
      };
      if (error) {
        kill();
        reject(error);
      } else {
        // Leave a moment for the message to reach the server.
        setTimeout(() => (kill(), resolve()), 1000);
      }
    };
    const isSent = () => {
      try {
        return readFileSync(log, "utf8").includes(sent);
      } catch {
        return false;
      }
    };
    const onAbort = () => finish(new Error("the session was closed"));
    const timer = setInterval(() => isSent() && finish(), 200);
    child.on("error", (e) => finish(e));
    child.on("exit", () => (isSent() ? finish() : finish(new Error("Antigravity couldn't open the conversation"))));
    if (opts.signal.aborted) onAbort();
    else opts.signal.addEventListener("abort", onAbort);
  });
}

export interface ToolCall {
  conversation: string;
  name: string;
  args: Record<string, unknown>;
}

/** Each open agy-slack listens here. Antigravity runs one tool server for all conversations. */
export function listen(dir: string, answer: (call: ToolCall) => Promise<ToolResult> | null): Server {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `${process.pid}.sock`);
  rmSync(path, { force: true });
  const server = createServer((socket) => {
    let data = "";
    socket.on("error", () => {});
    socket.on("data", (d) => {
      data += d;
      if (!data.endsWith("\n")) return;
      let result: Promise<ToolResult> | null = null;
      try {
        result = answer(JSON.parse(data));
      } catch {
        /* not one of ours */
      }
      void Promise.resolve(result).then((r) => socket.end(JSON.stringify(r) + "\n"), (e) => socket.end(JSON.stringify({ content: [{ type: "text", text: String(e) }], isError: true }) + "\n"));
    });
  });
  server.listen(path);
  return server;
}

/** Finds the agy-slack that has this conversation, and passes the call to it. */
export async function callSession(dir: string, call: ToolCall): Promise<ToolResult> {
  let names: string[] = [];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith(".sock"));
  } catch {
    /* none has ever run */
  }
  for (const n of names) {
    const path = join(dir, n);
    const result = await new Promise<ToolResult | null>((resolve) => {
      let data = "";
      const socket = createConnection(path, () => socket.write(JSON.stringify(call) + "\n"));
      socket.on("data", (d) => (data += d));
      socket.on("error", (e: NodeJS.ErrnoException) => {
        // Left behind by one that was killed.
        if (e.code === "ECONNREFUSED") try { unlinkSync(path); } catch { /* gone */ }
        resolve(null);
      });
      socket.on("close", () => {
        try {
          resolve(JSON.parse(data));
        } catch {
          resolve(null);
        }
      });
    });
    if (result) return result;
  }
  return { content: [{ type: "text", text: "This conversation isn't connected to Slack. Only ones open in agy-slack are." }], isError: true };
}
