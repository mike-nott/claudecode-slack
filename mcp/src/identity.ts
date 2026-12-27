/** Works out which agent process and session this MCP belongs to. */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join, basename } from "node:path";

export const cacheDir = join(homedir(), ".cache", "claudecode-slack");

export function ensureCacheDir() {
  mkdirSync(cacheDir, { recursive: true });
}

/** Walk up parent processes to the `claude` executable. */
export const findClaudePid = (start = process.ppid) => findProcess("claude", start);

/** Walk up parent processes to the one running this command. */
export function findProcess(command: string, start = process.ppid): number | null {
  let pid = start;
  for (let i = 0; i < 12 && pid > 1; i++) {
    let out: string;
    try {
      out = execFileSync("ps", ["-o", "ppid=,comm=", "-p", String(pid)], { encoding: "utf8" }).trim();
    } catch {
      return null;
    }
    const m = out.match(/^(\d+)\s+(.*)$/);
    if (!m) return null;
    if (basename(m[2].trim()) === command) return pid;
    pid = Number(m[1]);
  }
  return null;
}

export function processArgs(pid: number): string {
  try {
    return execFileSync("ps", ["-o", "args=", "-p", String(pid)], { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}

/** True if Claude Code was started with channels switched on, so pushed messages will be shown. */
export function channelsEnabled(args: string): boolean {
  return /--dangerously-load-development-channels(\s|=)/.test(args + " ") || /--channels(\s|=)/.test(args + " ");
}

export interface HookRecord {
  session_id: string;
  source?: string;
  cwd?: string;
  claude_pid: number;
  at: string;
}

export const hookFile = (claudePid: number) => join(cacheDir, `session-${claudePid}.json`);

export function readHookRecord(claudePid: number): HookRecord | null {
  try {
    return JSON.parse(readFileSync(hookFile(claudePid), "utf8"));
  } catch {
    return null;
  }
}

export function writeHookRecord(rec: HookRecord) {
  ensureCacheDir();
  writeFileSync(hookFile(rec.claude_pid), JSON.stringify(rec));
}

/** Remove hook files left behind by claude processes that have exited. */
export function cleanStaleHookFiles() {
  try {
    for (const f of readdirSync(cacheDir)) {
      const m = f.match(/^session-(\d+)\.json$/);
      if (!m) continue;
      try {
        process.kill(Number(m[1]), 0);
      } catch {
        unlinkSync(join(cacheDir, f));
      }
    }
  } catch {
    /* no cache dir yet */
  }
}

/** Origin URL without any credentials embedded in it. */
export function gitRemote(cwd: string): string | undefined {
  try {
    const url = execFileSync("git", ["-C", cwd, "remote", "get-url", "origin"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return url.replace(/^(https?:\/\/)[^@/]+@/, "$1") || undefined;
  } catch {
    return undefined;
  }
}

/** Short label shown in Slack: the git repo's folder name, else the working folder's. */
export function sessionLabel(cwd: string): string {
  try {
    const top = execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (top) return basename(top);
  } catch {
    /* not a git repo */
  }
  return basename(cwd) || "home";
}
