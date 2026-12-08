import { describe, it, expect } from "vitest";
import { setup, hello, envelope, reaction } from "./helpers";
import { MAX_BOT_STREAK } from "../src/core";
import { RULES_SEPARATOR } from "../src/rules";

const body = (m: any) => String(m.content).split(RULES_SEPARATOR)[0];

describe("keys and apps", () => {
  it("authenticates a key and refuses it once revoked", async () => {
    const { core, key, personId } = await setup();
    expect((await core.authenticate(key))?.name).toBe("Alex");
    expect(await core.authenticate("ccs_wrong")).toBeNull();
    core.revokePerson(personId);
    expect(await core.authenticate(key)).toBeNull();
  });

  it("stores Slack secrets encrypted, not in plain text", async () => {
    const { core } = await setup();
    const app = await core.getApp("claudecode");
    expect(app?.signing_secret).toBe("shh");
    expect(JSON.stringify(core.state())).not.toContain("shh");
    expect(JSON.stringify(core.state())).not.toContain("xoxb-test");
  });
});

describe("routing Slack messages", () => {
  it("delivers a mention to the bound live session and reacts 👀", async () => {
    const { core, slack, sockets, personId } = await setup();
    const conn = sockets.connect(personId);
    await hello(core, conn, "S1");
    core.setBinding("claudecode", "C1", "project-a", "S1");
    const out = await core.handleEvent("claudecode", envelope({ text: "<@UBOT> what is the build status?" }));
    expect(out).toBe("delivered");
    const msg = conn.sent.find((m) => m.type === "message") as any;
    expect(body(msg)).toBe("@claudecode what is the build status?");
    expect(msg.content).toContain("hub rules");
    expect(msg.meta).toMatchObject({ chat_id: "C1", channel_name: "project-a", user: "alex", sender: "human" });
    expect(slack.named("reactions.add")[0].args.name).toBe("eyes");
  });

  it("ignores duplicates (app_mention and message both arrive)", async () => {
    const { core, sockets, personId } = await setup();
    await hello(core, sockets.connect(personId), "S1");
    core.setBinding("claudecode", "C1", "project-a", "S1");
    const env = envelope({});
    expect(await core.handleEvent("claudecode", env)).toBe("delivered");
    expect(await core.handleEvent("claudecode", { ...env, event: { ...env.event!, type: "app_mention" } })).toBe("duplicate");
  });

  it("ignores senders not on the allowlist, and its own posts", async () => {
    const { core, sockets, personId } = await setup();
    await hello(core, sockets.connect(personId), "S1");
    core.setBinding("claudecode", "C1", "project-a", "S1");
    expect(await core.handleEvent("claudecode", envelope({ user: "USTRANGER" }))).toBe("not_allowed");
    expect(await core.handleEvent("claudecode", envelope({ user: undefined, bot_id: "BSELF" }))).toBe("own");
  });

  it("needs a mention, unless it is a reply in a thread the session has replied in", async () => {
    const { core, sockets, personId } = await setup();
    const conn = sockets.connect(personId);
    await hello(core, conn, "S1");
    core.setBinding("claudecode", "C1", "project-a", "S1");
    expect(await core.handleEvent("claudecode", envelope({ text: "just chatting" }))).toBe("not_addressed");
    const root = envelope({ text: "<@UBOT> start" });
    expect(await core.handleEvent("claudecode", root)).toBe("delivered");
    const thread = root.event!.ts;
    // A thread the session hasn't spoken in still needs a tag.
    expect(await core.handleEvent("claudecode", envelope({ text: "follow-up", thread_ts: thread }))).toBe("not_addressed");
    expect(await core.handleEvent("claudecode", envelope({ text: "<@UBOT> follow-up", thread_ts: thread }))).toBe("delivered");
    await core.onClientMessage(conn, { type: "reply", id: "r1", chat_id: "C1", text: "on it", thread_ts: thread });
    expect(await core.handleEvent("claudecode", envelope({ text: "thanks", thread_ts: thread }))).toBe("delivered");
    expect(await core.handleEvent("claudecode", envelope({ text: "<@UOTHER> is this right?", thread_ts: thread }))).toBe("not_addressed");
  });

  it("passes thread_ts only for messages inside a thread", async () => {
    const { core, sockets, personId } = await setup();
    const conn = sockets.connect(personId);
    await hello(core, conn, "S1");
    core.setBinding("claudecode", "C1", "project-a", "S1");
    await core.handleEvent("claudecode", envelope({ text: "<@UBOT> top level" }));
    const top = conn.sent.at(-1) as any;
    expect(top.type).toBe("message");
    expect(top.meta).not.toHaveProperty("thread_ts");
    await core.handleEvent("claudecode", envelope({ text: "<@UBOT> in a thread", thread_ts: "9.0" }));
    expect((conn.sent.at(-1) as any).meta.thread_ts).toBe("9.0");
  });

  it("answers an unbound mention where it was posted", async () => {
    const { core, slack } = await setup();
    expect(await core.handleEvent("claudecode", envelope({ channel: "C9" }))).toBe("unbound");
    expect(slack.named("chat.postMessage").at(-1)!.args.thread_ts).toBeUndefined();
    expect(await core.handleEvent("claudecode", envelope({ channel: "C9", thread_ts: "7.0" }))).toBe("unbound");
    expect(slack.named("chat.postMessage").at(-1)!.args.thread_ts).toBe("7.0");
  });

  it("tells a human when no session is bound to the channel", async () => {
    const { core, slack } = await setup();
    expect(await core.handleEvent("claudecode", envelope({ channel: "C9" }))).toBe("unbound");
    expect(slack.named("chat.postMessage")[0].args.text).toMatch(/No ClaudeCode session/);
  });

  it("ignores edits and other subtypes", async () => {
    const { core } = await setup();
    expect(await core.handleEvent("claudecode", envelope({ subtype: "message_changed" }))).toBe("ignored");
  });
});

describe("offline queue", () => {
  it("queues for an offline session with ⏳, then delivers in order on connect", async () => {
    const { core, slack, sockets, personId } = await setup();
    const first = sockets.connect(personId);
    await hello(core, first, "S1");
    core.setBinding("claudecode", "C1", "project-a", "S1");
    sockets.drop(first);
    expect(await core.handleEvent("claudecode", envelope({ text: "<@UBOT> one" }))).toBe("queued");
    expect(await core.handleEvent("claudecode", envelope({ text: "<@UBOT> two" }))).toBe("queued");
    expect(slack.named("reactions.add").map((c) => c.args.name)).toEqual(["hourglass_flowing_sand", "hourglass_flowing_sand"]);
    const again = sockets.connect(personId);
    await hello(core, again, "S1");
    const delivered = again.sent.filter((m) => m.type === "message").map(body);
    expect(delivered).toEqual(["@claudecode one", "@claudecode two"]);
    expect(slack.named("reactions.remove")).toHaveLength(2);
    expect(core.state().queued).toEqual([]);
  });

  it("moves bindings and queued messages to the new id after /clear", async () => {
    const { core, sockets, personId } = await setup();
    const conn = sockets.connect(personId);
    await hello(core, conn, "S1");
    core.setBinding("claudecode", "C1", "project-a", "S1");
    await hello(core, conn, "S2", "S1");
    expect(core.state().bindings[0].session_id).toBe("S2");
    expect(await core.handleEvent("claudecode", envelope({}))).toBe("delivered");
  });

  it("does not let one person take over another person's session id", async () => {
    const { core, sockets, personId } = await setup();
    await hello(core, sockets.connect(personId), "S1");
    const other = await core.createPerson("Sam", "claudecode");
    const samId = (await core.authenticate(other.key))!.id;
    const conn = sockets.connect(samId);
    await hello(core, conn, "S1");
    expect(conn.sent[0]).toMatchObject({ type: "error" });
    await hello(core, conn, "S9", "S1");
    expect(conn.sent.at(-1)).toMatchObject({ type: "welcome", bindings: [] });
  });
});

describe("loop guard", () => {
  it(`pauses a thread after ${MAX_BOT_STREAK} bot messages in a row, and a human resumes it`, async () => {
    const { core, slack, sockets, personId } = await setup();
    await hello(core, sockets.connect(personId), "S1");
    core.setBinding("claudecode", "C1", "project-a", "S1");
    core.setAllow("claudecode", "bot", "BOTHER", "other-agent", true);
    const root = envelope({ text: "<@UBOT> chat with the other agent" });
    await core.handleEvent("claudecode", root);
    const thread = root.event!.ts;
    const bot = () => core.handleEvent("claudecode", envelope({ user: undefined, bot_id: "BOTHER", text: "<@UBOT> ping", thread_ts: thread }));
    for (let i = 0; i < MAX_BOT_STREAK; i++) expect(await bot()).toBe("delivered");
    expect(await bot()).toBe("paused");
    expect(slack.named("chat.postMessage").at(-1)!.args.text).toMatch(/^Paused/);
    expect(await bot()).toBe("paused");
    expect(await core.handleEvent("claudecode", envelope({ text: "carry on", thread_ts: thread }))).toBe("delivered");
    expect(await bot()).toBe("delivered");
  });
  it("pauses a bot loop in the main channel until a person posts, tagged or not", async () => {
    const { core, slack, sockets, personId } = await setup();
    await hello(core, sockets.connect(personId), "S1");
    core.setBinding("claudecode", "C1", "project-a", "S1");
    core.setAllow("claudecode", "bot", "BOTHER", "other-agent", true);
    const bot = () => core.handleEvent("claudecode", envelope({ user: undefined, bot_id: "BOTHER", text: "<@UBOT> ping" }));
    for (let i = 0; i < MAX_BOT_STREAK; i++) expect(await bot()).toBe("delivered");
    expect(await bot()).toBe("paused");
    const notice = slack.named("chat.postMessage").at(-1)!.args;
    expect(notice.text).toMatch(/in a row in this channel/);
    expect(notice.thread_ts).toBeUndefined();
    expect(await core.handleEvent("claudecode", envelope({ text: "ok, stop for a moment" }))).toBe("not_addressed");
    expect(await bot()).toBe("delivered");
  });
});

describe("session tools", () => {
  it("replies in the main channel when no thread is given", async () => {
    const { core, slack, sockets, personId } = await setup();
    const conn = sockets.connect(personId);
    await hello(core, conn, "S1");
    core.setBinding("claudecode", "C1", "project-a", "S1");
    await core.onClientMessage(conn, { type: "reply", id: "r1", chat_id: "C1", text: "hello channel" });
    expect(conn.sent.at(-1)).toMatchObject({ type: "result", id: "r1", ok: true });
    expect(slack.named("chat.postMessage").at(-1)!.args.thread_ts).toBeUndefined();
  });

  it("replies only in bound channels, with the session label as the name", async () => {
    const { core, slack, sockets, personId } = await setup();
    const conn = sockets.connect(personId);
    await hello(core, conn, "S1");
    core.setBinding("claudecode", "C1", "project-a", "S1");
    await core.onClientMessage(conn, { type: "reply", id: "r1", chat_id: "C1", text: "**done**", thread_ts: "5.0" });
    expect(conn.sent.at(-1)).toMatchObject({ type: "result", id: "r1", ok: true });
    const post = slack.named("chat.postMessage")[0].args;
    expect(post).toMatchObject({ channel: "C1", text: "*done*", thread_ts: "5.0", username: "claudecode (project-a)", icon_url: "https://icons.example/BSELF_72.png" });
    await core.onClientMessage(conn, { type: "reply", id: "r2", chat_id: "C2", text: "sneaky" });
    expect(conn.sent.at(-1)).toMatchObject({ type: "result", id: "r2", ok: false });
  });

  it("a thread the session starts is followed without a tag", async () => {
    const { core, sockets, personId } = await setup();
    const conn = sockets.connect(personId);
    await hello(core, conn, "S1");
    core.setBinding("claudecode", "C1", "project-a", "S1");
    await core.onClientMessage(conn, { type: "reply", id: "r1", chat_id: "C1", text: "build finished" });
    const ts = (conn.sent.at(-1) as any).data.ts;
    expect(await core.handleEvent("claudecode", envelope({ text: "thanks, deploy it", thread_ts: ts }))).toBe("delivered");
  });

  it("reads a thread with names resolved", async () => {
    const { core, sockets, personId } = await setup();
    const conn = sockets.connect(personId);
    await hello(core, conn, "S1");
    core.setBinding("claudecode", "C1", "project-a", "S1");
    await core.onClientMessage(conn, { type: "read_thread", id: "t1", chat_id: "C1", thread_ts: "1.0" });
    expect((conn.sent.at(-1) as any).data).toBe("[ts 1.0 (thread start)] alex: hi @claudecode");
  });
});

describe("reactions", () => {
  async function bound() {
    const ctx = await setup();
    const conn = ctx.sockets.connect(ctx.personId);
    await hello(ctx.core, conn, "S1");
    ctx.core.setBinding("claudecode", "C1", "project-a", "S1");
    return { ...ctx, conn };
  }

  it("delivers a reaction to the bot's own message, with the message text", async () => {
    const { core, slack, conn } = await bound();
    expect(await core.handleEvent("claudecode", reaction({ reaction: "+1", ts: "30.0" }))).toBe("delivered");
    const m = conn.sent.at(-1) as any;
    expect(body(m)).toBe('alex reacted :+1: to your message: "Shall I deploy it?"');
    expect(m.content).toContain("this reaction is the answer");
    expect(m.meta).toMatchObject({ chat_id: "C1", ts: "30.0", kind: "reaction", reaction: "+1", sender: "human" });
    expect(m.meta).not.toHaveProperty("thread_ts");
    // No 👀 for a reaction.
    expect(slack.named("reactions.add")).toHaveLength(0);
  });

  it("gives the thread when the reacted message is inside one", async () => {
    const { core, conn } = await bound();
    expect(await core.handleEvent("claudecode", reaction({ ts: "T5.0" }))).toBe("delivered");
    expect((conn.sent.at(-1) as any).meta.thread_ts).toBe("40.0");
  });

  it("ignores reactions to other messages, its own reactions, strangers and repeats", async () => {
    const { core } = await bound();
    expect(await core.handleEvent("claudecode", reaction({ item_user: "UALEX" }))).toBe("not_addressed");
    expect(await core.handleEvent("claudecode", reaction({ user: "UBOT", reaction: "eyes" }))).toBe("own");
    expect(await core.handleEvent("claudecode", reaction({ user: "USTRANGER" }))).toBe("not_allowed");
    expect(await core.handleEvent("claudecode", reaction({ ts: "31.0" }))).toBe("delivered");
    expect(await core.handleEvent("claudecode", reaction({ ts: "31.0" }))).toBe("duplicate");
  });

  it("lets allowed bots react, and counts them in the loop guard", async () => {
    const { core, conn } = await bound();
    expect(await core.handleEvent("claudecode", reaction({ user: "UAGENT", ts: "32.0" }))).toBe("not_allowed");
    core.setAllow("claudecode", "bot", "BOTHER", "other-agent", true);
    expect(await core.handleEvent("claudecode", reaction({ user: "UAGENT", ts: "33.0" }))).toBe("delivered");
    expect((conn.sent.at(-1) as any).meta).toMatchObject({ sender: "bot", user_id: "BOTHER" });
    for (let i = 1; i < MAX_BOT_STREAK; i++) expect(await core.handleEvent("claudecode", reaction({ user: "UAGENT", ts: `${40 + i}.0` }))).toBe("delivered");
    expect(await core.handleEvent("claudecode", reaction({ user: "UAGENT", ts: "60.0" }))).toBe("paused");
  });

  it("queues a reaction while the session is offline, without marks", async () => {
    const { core, slack, sockets, personId } = await setup();
    const conn = sockets.connect(personId);
    await hello(core, conn, "S1");
    core.setBinding("claudecode", "C1", "project-a", "S1");
    sockets.drop(conn);
    core.onClose(conn);
    expect(await core.handleEvent("claudecode", reaction({ ts: "34.0" }))).toBe("queued");
    const again = sockets.connect(personId);
    await hello(core, again, "S1");
    expect(again.sent.some((m: any) => m.type === "message" && m.meta.kind === "reaction")).toBe(true);
    expect(slack.named("reactions.add")).toHaveLength(0);
    expect(slack.named("reactions.remove")).toHaveLength(0);
  });
});
