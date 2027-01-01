import { describe, expect, it } from "vitest";
import { envelope, hello, setup } from "./helpers";
import { downloadSlackFile, isSlackFileHost } from "../src/slack/files";
import { clientHasFiles, clientHasPreviews, withRules } from "../src/rules";
import type { SlackResponse } from "../src/slack/client";

const FILE = {
  id: "F1",
  name: "chart.png",
  mimetype: "image/png",
  channels: [],
  shares: { private: { C1: [{ ts: "77.0" }] } },
  url_private_download: "https://files.slack.com/files-pri/T1-F1/download/chart.png",
  thumb_720: "https://files.slack.com/files-tmb/T1-F1/chart_720.png",
};

async function ready(answers: Record<string, (args: any) => SlackResponse> = {}) {
  const s = await setup();
  const conn = s.sockets.connect(s.personId);
  await hello(s.core, conn, "S1");
  s.core.setBinding("claudecode", "C1", "project-a", "S1");
  const original = s.slack.call.bind(s.slack);
  s.slack.call = async (token, method, args) => {
    const normal = await original(token, method, args);
    return answers[method]?.(args) ?? normal;
  };
  s.slack.calls = [];
  conn.sent.length = 0;
  const person = (await s.core.authenticate(s.key))!;
  return { ...s, conn, person };
}
const last = (conn: { sent: any[] }) => conn.sent.filter((m) => m.type === "result").at(-1);

describe("posting files", () => {
  it("asks Slack for an upload address, only for a linked channel", async () => {
    const { core, conn, slack } = await ready({ "files.getUploadURLExternal": () => ({ ok: true, upload_url: "https://files.slack.com/upload/v1/x", file_id: "F1" }) });
    await core.onClientMessage(conn, { type: "upload_start", id: "1", chat_id: "C1", filename: "chart.png", length: 5 });
    expect(last(conn)).toMatchObject({ ok: true, data: { file_id: "F1", upload_url: "https://files.slack.com/upload/v1/x" } });
    expect(slack.named("files.getUploadURLExternal")[0].args).toEqual({ filename: "chart.png", length: "5" });
    await core.onClientMessage(conn, { type: "upload_start", id: "2", chat_id: "C9", filename: "chart.png", length: 5 });
    expect(last(conn).ok).toBe(false);
  });

  it("posts text and files as one message, with the session's name and icon", async () => {
    const { core, conn, slack } = await ready({ "files.info": () => ({ ok: true, file: FILE }) });
    await core.onClientMessage(conn, { type: "reply", id: "1", chat_id: "C1", text: "**Done**", files: [{ id: "F1", title: "chart.png" }] });
    expect(last(conn).ok).toBe(true);
    expect(slack.named("chat.postMessage")).toHaveLength(0);
    expect(slack.named("files.completeUploadExternal")[0].args).toMatchObject({
      channel_id: "C1",
      initial_comment: "*Done*",
      files: [{ id: "F1", title: "chart.png" }],
      username: "claudecode (project-a)",
      icon_url: "https://icons.example/BSELF_72.png",
    });
  });

  it("leaves out link previews when asked, with the text before the files", async () => {
    const { core, conn, slack } = await ready({ "files.info": () => ({ ok: true, file: FILE }) });
    await core.onClientMessage(conn, { type: "reply", id: "1", chat_id: "C1", text: "https://a.example", previews: false });
    await core.onClientMessage(conn, { type: "reply", id: "2", chat_id: "C1", text: "https://b.example", previews: false, files: [{ id: "F1", title: "a" }] });
    await core.onClientMessage(conn, { type: "reply", id: "3", chat_id: "C1", text: "https://c.example" });
    const posts = slack.named("chat.postMessage").map((c) => [c.args.text, c.args.unfurl_links, c.args.unfurl_media]);
    expect(posts).toEqual([["https://a.example", "false", "false"], ["https://b.example", "false", "false"], ["https://c.example", "true", "true"]]);
    expect(slack.named("files.completeUploadExternal")[0].args.initial_comment).toBeUndefined();
  });

  it("follows the thread of a file message without a tag, once Slack has posted it", async () => {
    let tries = 0;
    const { core, conn } = await ready({ "files.info": () => ({ ok: true, file: ++tries < 3 ? { ...FILE, shares: {} } : FILE }) });
    await core.onClientMessage(conn, { type: "reply", id: "1", chat_id: "C1", text: "", files: [{ id: "F1", title: "chart.png" }] });
    expect(tries).toBe(3);
    expect(await core.handleEvent("claudecode", envelope({ text: "nice", thread_ts: "77.0" }))).toBe("delivered");
  });

  it("replies with files inside a thread, and posts long text before the files", async () => {
    const { core, conn, slack } = await ready({ "files.info": () => ({ ok: true, file: FILE }) });
    await core.onClientMessage(conn, { type: "reply", id: "1", chat_id: "C1", thread_ts: "5.0", text: "word ".repeat(1500), files: [{ id: "F1", title: "a" }] });
    expect(slack.named("chat.postMessage").length).toBeGreaterThan(1);
    const done = slack.named("files.completeUploadExternal")[0].args;
    expect(done.thread_ts).toBe("5.0");
    expect(done.initial_comment).toBeUndefined();
  });

  it("names the missing permission, and refuses an empty reply", async () => {
    const { core, conn } = await ready({ "files.getUploadURLExternal": () => ({ ok: false, error: "missing_scope", needed: "files:write" }) });
    await core.onClientMessage(conn, { type: "upload_start", id: "1", chat_id: "C1", filename: "a", length: 1 });
    expect(last(conn).error).toContain("files:write");
    await core.onClientMessage(conn, { type: "reply", id: "2", chat_id: "C1", text: " " });
    expect(last(conn).error).toContain("nothing to post");
  });
});

describe("showing attached files", () => {
  const files = [{ id: "F1", name: "chart.png", mimetype: "image/png" }];
  it("lists files with their id in delivered messages and when reading back", async () => {
    const { core, conn } = await ready({ "conversations.history": () => ({ ok: true, messages: [{ ts: "1.0", user: "UALEX", text: "look", files }] }) });
    await core.handleEvent("claudecode", envelope({ text: "<@UBOT> look", subtype: "file_share", files }));
    const msg = conn.sent.find((m: any) => m.type === "message") as any;
    expect(msg.content).toContain("[attached file: chart.png (image/png), file_id F1]");
    expect(msg.content).toContain("get_file");
    await core.onClientMessage(conn, { type: "read_channel", id: "1", chat_id: "C1" });
    expect(last(conn).data).toContain("file_id F1");
  });

  it("looks files up when the mention event leaves them out", async () => {
    const { core, conn } = await ready({ "conversations.replies": (a) => ({ ok: true, messages: [{ ts: a.ts, text: "x", files }] }) });
    await core.handleEvent("claudecode", envelope({ type: "app_mention" }));
    expect((conn.sent.find((m: any) => m.type === "message") as any).content).toContain("file_id F1");
  });
});

describe("telling sessions they can attach files", () => {
  it("only when their client can", () => {
    expect(["0.1.0", "test", "", undefined].map(clientHasFiles)).toEqual([false, false, false, false]);
    expect(["0.2.0", "0.10.1", "1.0.0"].map(clientHasFiles)).toEqual([true, true, true]);
    expect(withRules("hi", "message", true)).toContain("files list");
    expect(withRules("hi", "message")).not.toContain("files list");
    expect(["0.5.0", "test", undefined, "0.6.0", "1.0.0"].map(clientHasPreviews)).toEqual([false, false, false, true, true]);
    expect(withRules("hi", "message", true, true)).toMatch(/files list[\s\S]*previews to false/);
    expect(withRules("hi", "message", true)).not.toContain("previews");
  });
});

describe("opening files", () => {
  const info = (file: any) => ({ "files.info": () => ({ ok: true, file }) }) as any;

  it("gives the original or the smaller copy to someone with a linked channel", async () => {
    const { core, person } = await ready(info(FILE));
    expect(await core.fileForPerson(person, "F1", false)).toMatchObject({ ok: true, url: FILE.url_private_download, name: "chart.png" });
    expect(await core.fileForPerson(person, "F1", true)).toMatchObject({ ok: true, url: FILE.thumb_720 });
  });

  it("refuses files from other channels, and another person's", async () => {
    const { core, person } = await ready(info({ ...FILE, shares: { private: { C2: [{ ts: "1" }] } } }));
    expect(await core.fileForPerson(person, "F1", false)).toMatchObject({ ok: false, status: 403 });
    const b = await ready(info(FILE));
    const other = (await b.core.authenticate((await b.core.createPerson("Sam", "claudecode")).key))!;
    expect(await b.core.fileForPerson(other, "F1", false)).toMatchObject({ ok: false, status: 403 });
  });

  it("refuses files stored outside Slack, bad ids, and names a missing permission", async () => {
    const ext = await ready(info({ ...FILE, is_external: true, mode: "external", url_private: "https://evil.example/x" }));
    expect((await ext.core.fileForPerson(ext.person, "F1", false)).ok).toBe(false);
    const odd = await ready(info({ ...FILE, url_private_download: "https://files.slack.com.evil.example/x" }));
    expect((await odd.core.fileForPerson(odd.person, "F1", false)).ok).toBe(false);
    expect(await odd.core.fileForPerson(odd.person, "../x", false)).toMatchObject({ ok: false, status: 400 });
    const scope = await ready({ "files.info": () => ({ ok: false, error: "missing_scope", needed: "files:read" }) });
    expect(await scope.core.fileForPerson(scope.person, "F1", false)).toMatchObject({ ok: false, error: expect.stringContaining("files:read") });
  });

  it("sends the token to Slack's file host only, and never follows redirects", async () => {
    const seen: any[] = [];
    const fake = (answer: Response) => (async (url: any, init: any) => (seen.push([url, init]), answer)) as unknown as typeof fetch;
    const file = { url: FILE.url_private_download, token: "xoxb-t", name: "Été.png", mimetype: "image/png", width: 10, height: 20 };
    const res = await downloadSlackFile(file, fake(new Response("bytes", { headers: { "Content-Type": "image/png" } })));
    expect(await res.text()).toBe("bytes");
    expect(decodeURIComponent(res.headers.get("X-File-Name")!)).toBe("Été.png");
    expect(seen[0][1]).toMatchObject({ redirect: "manual", headers: { Authorization: "Bearer xoxb-t" } });
    expect((await downloadSlackFile({ ...file, url: "https://evil.example/x" }, fake(new Response("x")))).status).toBe(400);
    expect(seen).toHaveLength(1);
    expect((await downloadSlackFile(file, fake(new Response("<html>", { headers: { "Content-Type": "text/html" } })))).status).toBe(502);
    expect((await downloadSlackFile(file, fake(new Response(null, { status: 302, headers: { Location: "https://evil.example" } })))).status).toBe(502);
    expect(isSlackFileHost("http://files.slack.com/x")).toBe(false);
  });
});
