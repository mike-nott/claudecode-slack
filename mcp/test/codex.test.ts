import { appendFileSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { codexMessage, currentCodexSession, inOrder, onHold, queueToCodex, readSessionFile } from "../src/codex";
import { codexProfile, isOurProfile } from "../src/codex-profile";

const event = (content: string, meta: Record<string, string> = {}) => ({ content, meta: { chat_id: "C1", channel_name: "project-a", user: "alex", sender: "human", ...meta } });

describe("messages for Codex", () => {
  it("say who sent them, where, and that they weren't typed", () => {
    const text = codexMessage(event("hello", { thread_ts: "40.0" }));
    expect(text).toMatch(/^\[Slack message from alex \(person\) in #project-a, chat_id C1, thread_ts 40\.0\. .*not typed in this terminal\.\]\n\nhello$/);
    expect(codexMessage(event("x", { sender: "bot" }))).toContain("alex (bot)");
    expect(codexMessage(event("x", { kind: "reaction" }))).toMatch(/^\[Slack reaction /);
    expect(codexMessage(event("x"))).not.toContain("thread_ts");
  });

  it("can't be read as a slash command", () => {
    expect(codexMessage(event("/quit")).startsWith("[")).toBe(true);
  });

  it("pass through unchanged as a single argument", async () => {
    const calls: string[][] = [];
    const tricky = '--help "quoted" $(whoami) `id`\nsecond line; rm x';
    await queueToCodex("S1", tricky, async (a) => void calls.push(a));
    expect(calls).toEqual([["queue", "--thread", "S1", `--message=${tricky}`]]);
  });

  it("are retried, then reported as failed", async () => {
    let n = 0;
    await queueToCodex("S1", "x", async () => { if (++n < 3) throw new Error("busy"); }, [0, 0]);
    expect(n).toBe(3);
    n = 0;
    await expect(queueToCodex("S1", "x", async () => { n++; throw new Error("no such session"); }, [0, 0])).rejects.toThrow("no such session");
    expect(n).toBe(3);
  });

  it("stay in order, even after a failure", async () => {
    const run = inOrder();
    const done: string[] = [];
    const job = (name: string, ms: number, fails = false) => run(async () => {
      await new Promise((r) => setTimeout(r, ms));
      if (fails) throw new Error(name);
      done.push(name);
    });
    await Promise.allSettled([job("a", 20), job("b", 5, true), job("c", 0)]);
    expect(done).toEqual(["a", "c"]);
  });
});

describe("finding the open Codex session", () => {
  const dir = mkdtempSync(join(tmpdir(), "ccs-codex-"));
  const file = (id: string, source: unknown, usedAt: number, extra = "") => {
    const p = join(dir, `rollout-2026-${id}.jsonl`);
    writeFileSync(p, JSON.stringify({ type: "session_meta", payload: { id, source, timestamp: "2026-12-27T08:26:17.190Z", extra } }) + "\n");
    appendFileSync(p, '{"type":"event_msg"}\n');
    utimesSync(p, usedAt, usedAt);
    return p;
  };

  it("takes the one used last, and skips subagents and unreadable files", () => {
    const files = [file("old", "cli", 100), file("current", "cli", 200), file("helper", { subagent: { depth: 1 } }, 300), join(dir, "rollout-missing.jsonl")];
    expect(currentCodexSession(files)).toMatchObject({ id: "current", created: Date.parse("2026-12-27T08:26:17.190Z") });
    expect(currentCodexSession([])).toBeNull();
  });

  it("knows when an interrupted session is holding messages", () => {
    const p = file("held", "cli", 100);
    const add = (type: string) => appendFileSync(p, JSON.stringify({ type: "event_msg", payload: { type } }) + "\n");
    expect(onHold(p)).toBe(false);
    add("task_started");
    add("turn_aborted");
    appendFileSync(p, JSON.stringify({ type: "response_item", payload: { text: 'mentions "task_complete" in passing' } }) + "\n");
    expect(onHold(p)).toBe(true);
    add("task_started");
    expect(onHold(p)).toBe(false);
    expect(onHold(p + ".missing")).toBe(false);
  });

  it("reads a long first line", () => {
    expect(readSessionFile(file("long", "cli", 100, "é".repeat(150_000)))?.id).toBe("long");
  });
});

describe("the Codex profile", () => {
  it("starts the server for Codex, and is recognised as ours", () => {
    const p = codexProfile("slack", '/a "b"/server.js');
    expect(p).toContain('args = ["/a \\"b\\"/server.js", "--agent", "codex"]');
    expect(isOurProfile(p)).toBe(true);
    expect(isOurProfile('model = "x"')).toBe(false);
  });
});
