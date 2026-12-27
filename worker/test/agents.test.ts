import { describe, expect, it } from "vitest";
import { HubCore } from "../src/core";
import { tagBots } from "../src/slack/events";
import { FakeSlack, FakeSockets, KEY, envelope, hello, memorySql, reaction, setup } from "./helpers";

const info = (session_id: string, agent?: string) => ({ session_id, host: "h", cwd: "/p", label: "project-a", client_version: "0.3.0", ...(agent ? { agent } : {}) });

/** The usual claudecode app, plus a codex app with its own bot user, both linked to channel C1. */
async function both() {
  const s = await setup();
  const original = s.slack.call.bind(s.slack);
  s.slack.call = async (token, method, args) => (token === "xoxb-codex" && method === "auth.test" ? { ok: true, user_id: "UCODEX", bot_id: "BCODEX", team_id: "T1", team: "Test team" } : original(token, method, args));
  await s.core.setupApp({ slug: "codex", token: "xoxb-codex", signing_secret: "shh2" });
  const key = (await s.core.createPerson("Alex", "codex")).key;
  const codexPerson = (await s.core.authenticate(key))!;
  s.core.setAllow("codex", "user", "UALEX", "alex", true);
  const claude = s.sockets.connect(s.personId);
  await hello(s.core, claude, "S1");
  const codex = s.sockets.connect(codexPerson.id);
  await s.core.onHello(codex, info("X1", "codex"));
  s.core.setBinding("claudecode", "C1", "project-a", "S1");
  s.core.setBinding("codex", "C1", "project-a", "X1");
  claude.sent.length = codex.sent.length = 0;
  return { ...s, claude, codex };
}
const got = (c: { sent: any[] }) => c.sent.filter((m) => m.type === "message").length;

describe("Claude Code and Codex side by side", () => {
  it("records which agent a session is, and treats older clients as Claude Code", async () => {
    const { core } = await both();
    const sessions = Object.fromEntries(core.state().sessions.map((x: any) => [x.session_id, [x.agent, x.app_slug]]));
    expect(sessions).toEqual({ S1: ["claude", "claudecode"], X1: ["codex", "codex"] });
  });

  it("records OMP sessions", async () => {
    const { core, codex } = await both();
    await core.onHello(codex, info("O1", "omp"));
    expect(core.state().sessions.find((x: any) => x.session_id === "O1").agent).toBe("omp");
  });

  it("sends a message only to the bot that was tagged", async () => {
    const { core, claude, codex } = await both();
    const text = (id: string, ts: string) => envelope({ type: "message", channel: "C1", ts, user: "UALEX", text: `<@${id}> hi` });
    // Slack sends every channel message to both apps.
    for (const app of ["claudecode", "codex"]) await core.handleEvent(app, text("UCODEX", "50.0"));
    expect([got(claude), got(codex)]).toEqual([0, 1]);
    for (const app of ["claudecode", "codex"]) await core.handleEvent(app, text("UBOT", "51.0"));
    expect([got(claude), got(codex)]).toEqual([1, 1]);
  });

  it("doesn't let one agent's key take over the other's session", async () => {
    const { core, claude, codex } = await both();
    await core.onHello(codex, info("S1", "codex"));
    expect(codex.sent.at(-1)).toMatchObject({ type: "error" });
    await core.onHello(codex, { ...info("X2", "codex"), previous_session_id: "S1" });
    expect(core.state().bindings.find((b: any) => b.app_slug === "claudecode")!.session_id).toBe("S1");
    expect(claude.sent).toHaveLength(0);
  });

  it("names the right bot when no session is linked", async () => {
    const { core, slack } = await both();
    await core.handleEvent("codex", envelope({ type: "message", channel: "C2", ts: "52.0", user: "UALEX", text: "<@UCODEX> hi" }));
    expect(slack.named("chat.postMessage").at(-1)!.args.text).toBe("No codex session is connected to this channel.");
  });

  it("turns another bot's name into a real tag, but not its own", async () => {
    const { core, claude, slack } = await both();
    await core.onClientMessage(claude, { type: "reply", id: "1", chat_id: "C1", text: "**Hi** @codex, from @claudecode" });
    expect(slack.named("chat.postMessage").at(-1)!.args.text).toBe("*Hi* <@UCODEX>, from @claudecode");
  });

  it("lets agents talk once allowed, and pauses them after 10 messages in a row", async () => {
    const { core, codex, slack } = await both();
    const from = (ts: string, extra = {}) => envelope({ type: "message", subtype: "bot_message", channel: "C1", ts, user: undefined, bot_id: "BSELF", username: "claudecode (project-a)", text: "<@UCODEX> hi", ...extra });
    expect(await core.handleEvent("codex", from("60.0"))).toBe("not_allowed");
    core.setAllow("codex", "bot", "BSELF", "claudecode", true);
    expect(await core.handleEvent("codex", from("61.0"))).toBe("delivered");
    expect((codex.sent.at(-1) as any).meta).toMatchObject({ sender: "bot", user: "claudecode (project-a)" });
    // A file post without a bot_id still counts as a bot.
    expect(await core.handleEvent("codex", from("62.0", { subtype: "file_share", bot_id: undefined, user: "UBOT", username: undefined }))).toBe("delivered");
    expect((codex.sent.at(-1) as any).meta.sender).toBe("bot");
    for (let i = 3; i <= 10; i++) expect(await core.handleEvent("codex", from(`6${i}.5`))).toBe("delivered");
    expect(await core.handleEvent("codex", from("80.0"))).toBe("paused");
    expect(slack.named("chat.postMessage").at(-1)!.args.text).toContain("Paused");
  });

  it("doesn't pass on the hub's own delivery marks as reactions", async () => {
    const { core, claude } = await both();
    core.setAllow("claudecode", "bot", "BCODEX", "codex", true);
    core.setAllow("claudecode", "user", "UCODEX", "codex", true);
    for (const mark of ["eyes", "hourglass_flowing_sand"]) expect(await core.handleEvent("claudecode", reaction({ user: "UCODEX", reaction: mark }))).toBe("ignored");
    expect(got(claude)).toBe(0);
    expect(await core.handleEvent("claudecode", reaction({ user: "UCODEX", reaction: "+1" }))).toBe("delivered");
    expect(await core.handleEvent("claudecode", reaction({ user: "UALEX", reaction: "eyes" }))).toBe("delivered");
  });

  it("passes on & < > as they were typed, and never turns typed text into a tag", async () => {
    const { core, codex } = await both();
    await core.handleEvent("codex", envelope({ type: "message", channel: "C1", ts: "90.0", user: "UALEX", text: "<@UCODEX> if (a &lt; b &amp;&amp; c &gt; d) see <https://x.y/?a=1&amp;b=2> &amp;lt; &lt;@UBOT&gt;" }));
    const text = (codex.sent.at(-1) as any).content.split("\n")[0];
    expect(text).toBe("@codex if (a < b && c > d) see <https://x.y/?a=1&b=2> &lt; <@UBOT>");
  });

  it("only tags whole names in ordinary text", () => {
    const bots = [{ names: ["claudecode"], user_id: "U1" }, { names: ["claudecode-sam"], user_id: "U2" }];
    const same = ["`@claudecode`", "```\n@claudecode\n```", "me@claudecode.com", "@claudecode/cli", "@claudecoder", "@claudecode-jo", "<https://x.y/@claudecode|a>", "@claudecode.com"];
    for (const t of same) expect(tagBots(t, bots)).toBe(t);
    expect(tagBots("@claudecode-sam and @ClaudeCode. (@claudecode)", bots)).toBe("<@U2> and <@U1>. (<@U1>)");
    expect(tagBots("@codex", [])).toBe("@codex");
  });

  it("upgrades a hub that already has sessions", () => {
    const sql = memorySql();
    sql.exec(`CREATE TABLE sessions (session_id TEXT PRIMARY KEY, person_id TEXT, host TEXT, cwd TEXT, git_remote TEXT, label TEXT, claude_pid INTEGER, client_version TEXT, first_seen INTEGER, last_seen INTEGER)`);
    sql.exec(`INSERT INTO sessions (session_id, label) VALUES ('OLD', 'project-a')`);
    const make = () => new HubCore({ sql, slack: new FakeSlack(), sockets: new FakeSockets(), encryptionKey: KEY });
    make();
    expect(make().state().sessions[0]).toMatchObject({ session_id: "OLD", agent: "claude" });
  });
});
