/** Codex: finds the open conversation, and passes messages in with `codex queue`. */
import { execFile, execFileSync } from "node:child_process";
import { closeSync, openSync, readdirSync, readlinkSync, readSync, statSync } from "node:fs";
import type { ChannelEvent } from "./protocol.js";

const SESSION_FILE = /\/rollout-[^/]*\.jsonl$/;

/** The conversation files a Codex process has open. */
export function openSessionFiles(pid: number): string[] {
  try {
    const paths =
      process.platform === "linux"
        ? readdirSync(`/proc/${pid}/fd`).map((fd) => {
            try {
              return readlinkSync(`/proc/${pid}/fd/${fd}`);
            } catch {
              return "";
            }
          })
        : execFileSync("lsof", ["-nPw", "-p", String(pid), "-Fn"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
            .split("\n")
            .map((l) => l.replace(/^n/, ""));
    return [...new Set(paths.filter((p) => SESSION_FILE.test(p)))];
  } catch {
    return [];
  }
}

export interface CodexSession {
  id: string;
  created: number;
  path: string;
}

/** The first line of a conversation file describes it. Subagents have their own files, which are skipped. */
export function readSessionFile(path: string): CodexSession | null {
  try {
    const fd = openSync(path, "r");
    let line = "";
    try {
      const buf = Buffer.alloc(65_536);
      for (let pos = 0; !line.includes("\n") && pos < 4_000_000; ) {
        const n = readSync(fd, buf, 0, buf.length, pos);
        if (!n) break;
        line += buf.toString("latin1", 0, n);
        pos += n;
      }
    } finally {
      closeSync(fd);
    }
    const meta = JSON.parse(line.split("\n")[0]).payload;
    if (typeof meta?.id !== "string" || typeof meta.source !== "string") return null;
    return { id: meta.id, created: Date.parse(meta.timestamp) || 0, path };
  } catch {
    return null;
  }
}

/**
 * True when the last job was interrupted, including by quitting part-way. Codex then keeps queued
 * messages on hold until its user types something, even after a resume.
 */
export function onHold(path: string): boolean {
  try {
    const size = statSync(path).size;
    const buf = Buffer.alloc(Math.min(size, 1_000_000));
    const fd = openSync(path, "r");
    try {
      readSync(fd, buf, 0, buf.length, size - buf.length);
    } finally {
      closeSync(fd);
    }
    for (const line of buf.toString("utf8").split("\n").reverse()) {
      if (!/"(task_started|task_complete|turn_aborted)"/.test(line)) continue;
      try {
        const e = JSON.parse(line);
        if (e.type === "event_msg" && /^(task_started|task_complete|turn_aborted)$/.test(e.payload?.type)) return e.payload.type === "turn_aborted";
      } catch {
        /* a line cut off at the start of the part we read */
      }
    }
  } catch {
    /* the file has gone */
  }
  return false;
}

/** Codex keeps earlier conversations open after /clear, so take the one used last. */
export function currentCodexSession(files: string[]): CodexSession | null {
  let best: { at: number; session: CodexSession } | null = null;
  for (const f of files) {
    const session = readSessionFile(f);
    if (!session) continue;
    const at = statSync(f).mtimeMs;
    if (!best || at > best.at) best = { at, session };
  }
  return best?.session ?? null;
}

/**
 * Codex, OMP and Antigravity show messages as if the user had typed them, so say where this one came from.
 * Starting with the label also means Slack text is never read as a slash command.
 */
export function typedMessage({ content, meta }: ChannelEvent, hint = ""): string {
  const what = meta.kind === "reaction" ? "Slack reaction" : "Slack message";
  const who = `${meta.user || "someone"} (${meta.sender === "bot" ? "bot" : "person"})`;
  const where = `chat_id ${meta.chat_id}${meta.thread_ts ? `, thread_ts ${meta.thread_ts}` : ""}`;
  return `[${what} from ${who} in #${meta.channel_name || meta.chat_id}, ${where}. It came through the Slack hub and was not typed in this terminal.${hint ? ` ${hint}` : ""}]\n\n${content}`;
}

export type Run = (args: string[]) => Promise<void>;

const runCodex: Run = (args) =>
  new Promise((resolve, reject) => {
    // No shell, so nothing in a message can run as a command.
    execFile("codex", args, { timeout: 20_000 }, (err, _out, stderr) => {
      if (!err) return resolve();
      const missing = (err as NodeJS.ErrnoException).code === "ENOENT";
      reject(new Error(missing ? "the codex command was not found" : stderr.trim().split("\n")[0]?.slice(0, 200) || "codex queue failed"));
    });
  });

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Only call this while the session is open here. Other Codex programs, such as the desktop app,
 * take over messages queued for a session nobody has open. The hub keeps those instead.
 */
export async function queueToCodex(sessionId: string, message: string, run: Run = runCodex, waits = [1000, 3000]): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      return await run(["queue", "--thread", sessionId, `--message=${message}`]);
    } catch (e) {
      if (i >= waits.length) throw e;
      await sleep(waits[i]);
    }
  }
}

/** Runs jobs one at a time, in order. A failed job doesn't stop the next. */
export function inOrder() {
  let last: Promise<unknown> = Promise.resolve();
  return <T>(job: () => Promise<T>): Promise<T> => {
    const next = last.then(job, job);
    last = next.catch(() => {});
    return next;
  };
}
