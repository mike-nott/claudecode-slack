/**
 * Hub logic, independent of the Durable Object runtime so it can be tested in Node.
 * The DO (hub.ts) supplies SQL storage, the live sockets and the Slack client.
 */
import type { ClientMessage, ServerMessage, SessionInfo, ChannelEvent } from "./protocol";
import type { SlackApi, SlackResponse } from "./slack/client";
import { type SlackEnvelope, type SlackEvent, type SlackFile, isRoutableMessage, mentions, addressedToSomeoneElse, describeFiles, tagBots } from "./slack/events";
import { fileChannels, slackFileUrl } from "./slack/files";
import { toMrkdwn, chunkMrkdwn } from "./slack/format";
import { withRules, clientHasFiles, clientHasPreviews } from "./rules";
import { encrypt, decrypt, sha256Hex, newHubKey } from "./crypto";

export interface Sql {
  exec(query: string, ...bindings: unknown[]): { toArray(): any[] };
}

export interface Conn {
  id: string;
  person_id: string;
  session_id?: string;
  connected_at: number;
  send(msg: ServerMessage): void;
}

export interface Sockets {
  all(): Conn[];
  /** Persist changed fields on a connection (survives hibernation). */
  save(conn: Conn): void;
}

export interface Deps {
  sql: Sql;
  slack: SlackApi;
  sockets: Sockets;
  encryptionKey: string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export const MAX_BOT_STREAK = 10;
const QUEUE_TTL_MS = 7 * 24 * 3600_000;
const SEEN_TTL_MS = 2 * 24 * 3600_000;
const NAME_TTL_MS = 24 * 3600_000;
const REACT_QUEUED = "hourglass_flowing_sand";
const REACT_DELIVERED = "eyes";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS apps (slug TEXT PRIMARY KEY, display_name TEXT, app_id TEXT, team_id TEXT, team_name TEXT,
  bot_user_id TEXT, bot_id TEXT, token_enc TEXT, secret_enc TEXT, created_at INTEGER);
CREATE TABLE IF NOT EXISTS people (id TEXT PRIMARY KEY, name TEXT, app_slug TEXT, key_hash TEXT UNIQUE, key_hint TEXT,
  created_at INTEGER, revoked_at INTEGER);
CREATE TABLE IF NOT EXISTS sessions (session_id TEXT PRIMARY KEY, person_id TEXT, host TEXT, cwd TEXT, git_remote TEXT,
  label TEXT, claude_pid INTEGER, client_version TEXT, first_seen INTEGER, last_seen INTEGER);
CREATE TABLE IF NOT EXISTS bindings (app_slug TEXT, channel_id TEXT, channel_name TEXT, session_id TEXT, created_at INTEGER,
  PRIMARY KEY (app_slug, channel_id));
CREATE TABLE IF NOT EXISTS queue (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, app_slug TEXT, channel_id TEXT,
  ts TEXT, payload TEXT, created_at INTEGER);
CREATE TABLE IF NOT EXISTS seen (key TEXT PRIMARY KEY, at INTEGER);
CREATE TABLE IF NOT EXISTS threads (app_slug TEXT, channel_id TEXT, thread_ts TEXT, session_id TEXT,
  bot_streak INTEGER DEFAULT 0, paused INTEGER DEFAULT 0, updated_at INTEGER, PRIMARY KEY (app_slug, channel_id, thread_ts));
CREATE TABLE IF NOT EXISTS allow (app_slug TEXT, kind TEXT, slack_id TEXT, label TEXT, PRIMARY KEY (app_slug, kind, slack_id));
CREATE TABLE IF NOT EXISTS names (id TEXT PRIMARY KEY, name TEXT, at INTEGER);
`;

interface App {
  slug: string;
  display_name: string;
  app_id: string;
  team_id: string;
  team_name: string;
  bot_user_id: string;
  bot_id: string;
  token: string;
  signing_secret: string;
}

export type FileLookup =
  | { ok: true; url: string; token: string; name: string; mimetype: string; width?: number; height?: number }
  | { ok: false; status: number; error: string };

function slackError(app: App, r: SlackResponse): string {
  if (r.error !== "missing_scope") return `Slack error: ${r.error}`;
  return `the Slack app "${app.display_name}" needs the ${r.needed ?? "files:read and files:write"} permission: add it in the app's settings and reinstall the app`;
}

export type EventOutcome =
  | "ignored"
  | "duplicate"
  | "own"
  | "not_allowed"
  | "unbound"
  | "not_addressed"
  | "paused"
  | "delivered"
  | "queued";

export class HubCore {
  private sql: Sql;
  private slack: SlackApi;
  private sockets: Sockets;
  private encKey: string;
  private now: () => number;
  private sleep: (ms: number) => Promise<void>;
  private appCache = new Map<string, App>();
  private iconCache = new Map<string, { url: string; at: number }>();

  constructor(deps: Deps) {
    this.sql = deps.sql;
    this.slack = deps.slack;
    this.sockets = deps.sockets;
    this.encKey = deps.encryptionKey;
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    for (const stmt of SCHEMA.split(";").map((s) => s.trim()).filter(Boolean)) this.sql.exec(stmt);
    // Added after the first release. Sessions from before then are all Claude Code.
    if (!this.row(`SELECT 1 AS ok FROM pragma_table_info('sessions') WHERE name = 'agent'`)) {
      this.sql.exec(`ALTER TABLE sessions ADD COLUMN agent TEXT NOT NULL DEFAULT 'claude'`);
    }
  }

  private rows<T = any>(q: string, ...b: unknown[]): T[] {
    return this.sql.exec(q, ...b).toArray() as T[];
  }
  private row<T = any>(q: string, ...b: unknown[]): T | undefined {
    return this.rows<T>(q, ...b)[0];
  }

  // ---------- apps, people, allowlist (admin) ----------

  async setupApp(input: { slug: string; display_name?: string; token: string; signing_secret: string }) {
    if (!/^[a-z0-9-]{1,40}$/.test(input.slug)) throw new Error("slug must be lowercase letters, digits and hyphens");
    const auth = await this.slack.call(input.token, "auth.test", {});
    if (!auth.ok) throw new Error(`Slack rejected the token: ${auth.error}`);
    const bot = await this.slack.call(input.token, "bots.info", { bot: auth.bot_id });
    this.sql.exec(
      `INSERT INTO apps (slug, display_name, app_id, team_id, team_name, bot_user_id, bot_id, token_enc, secret_enc, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(slug) DO UPDATE SET display_name=excluded.display_name, app_id=excluded.app_id, team_id=excluded.team_id,
         team_name=excluded.team_name, bot_user_id=excluded.bot_user_id, bot_id=excluded.bot_id,
         token_enc=excluded.token_enc, secret_enc=excluded.secret_enc`,
      input.slug,
      input.display_name || input.slug,
      bot.bot?.app_id ?? "",
      auth.team_id ?? "",
      auth.team ?? "",
      auth.user_id ?? "",
      auth.bot_id ?? "",
      await encrypt(this.encKey, input.token),
      await encrypt(this.encKey, input.signing_secret),
      this.now(),
    );
    this.appCache.delete(input.slug);
    this.iconCache.delete(input.slug);
    return { slug: input.slug, team: auth.team, bot_user_id: auth.user_id };
  }

  async getApp(slug: string): Promise<App | null> {
    const cached = this.appCache.get(slug);
    if (cached) return cached;
    const r = this.row(`SELECT * FROM apps WHERE slug = ?`, slug);
    if (!r) return null;
    const app: App = {
      slug: r.slug,
      display_name: r.display_name,
      app_id: r.app_id,
      team_id: r.team_id,
      team_name: r.team_name,
      bot_user_id: r.bot_user_id,
      bot_id: r.bot_id,
      token: await decrypt(this.encKey, r.token_enc),
      signing_secret: await decrypt(this.encKey, r.secret_enc),
    };
    this.appCache.set(slug, app);
    return app;
  }

  /** The app's own icon. Slack drops it when a post sets a custom username, so replies pass it explicitly. */
  private async appIcon(app: App): Promise<string> {
    const hit = this.iconCache.get(app.slug);
    if (hit && this.now() - hit.at < 3_600_000) return hit.url;
    const r = await this.slack.call(app.token, "bots.info", { bot: app.bot_id }).catch(() => null);
    const icons = r?.ok ? r.bot?.icons ?? {} : {};
    const url: string = icons.image_72 ?? icons.image_48 ?? icons.image_36 ?? hit?.url ?? "";
    this.iconCache.set(app.slug, { url, at: this.now() });
    return url;
  }

  async createPerson(name: string, appSlug: string): Promise<{ id: string; key: string }> {
    if (!this.row(`SELECT slug FROM apps WHERE slug = ?`, appSlug)) throw new Error(`unknown app ${appSlug}`);
    const key = newHubKey();
    const id = crypto.randomUUID();
    this.sql.exec(
      `INSERT INTO people (id, name, app_slug, key_hash, key_hint, created_at) VALUES (?,?,?,?,?,?)`,
      id,
      name,
      appSlug,
      await sha256Hex(key),
      key.slice(-4),
      this.now(),
    );
    return { id, key };
  }

  revokePerson(id: string) {
    this.sql.exec(`UPDATE people SET revoked_at = ? WHERE id = ?`, this.now(), id);
    for (const c of this.sockets.all()) if (c.person_id === id) c.send({ type: "error", error: "key revoked" });
  }

  async authenticate(key: string | null): Promise<{ id: string; name: string; app_slug: string } | null> {
    if (!key) return null;
    return this.row(`SELECT id, name, app_slug FROM people WHERE key_hash = ? AND revoked_at IS NULL`, await sha256Hex(key)) ?? null;
  }

  setAllow(appSlug: string, kind: "user" | "bot", slackId: string, label: string, allowed: boolean) {
    if (allowed) {
      this.sql.exec(
        `INSERT INTO allow (app_slug, kind, slack_id, label) VALUES (?,?,?,?) ON CONFLICT DO UPDATE SET label = excluded.label`,
        appSlug,
        kind,
        slackId,
        label,
      );
    } else {
      this.sql.exec(`DELETE FROM allow WHERE app_slug = ? AND kind = ? AND slack_id = ?`, appSlug, kind, slackId);
    }
  }

  setBinding(appSlug: string, channelId: string, channelName: string, sessionId: string | null) {
    if (!sessionId) {
      this.sql.exec(`DELETE FROM bindings WHERE app_slug = ? AND channel_id = ?`, appSlug, channelId);
      return;
    }
    this.sql.exec(
      `INSERT INTO bindings (app_slug, channel_id, channel_name, session_id, created_at) VALUES (?,?,?,?,?)
       ON CONFLICT(app_slug, channel_id) DO UPDATE SET session_id = excluded.session_id, channel_name = excluded.channel_name`,
      appSlug,
      channelId,
      channelName,
      sessionId,
      this.now(),
    );
    const conn = this.liveConn(sessionId);
    if (conn) {
      conn.send(this.welcome(conn));
      void this.flushQueue(conn);
    }
  }

  forgetSession(sessionId: string) {
    this.sql.exec(`DELETE FROM bindings WHERE session_id = ?`, sessionId);
    this.sql.exec(`DELETE FROM queue WHERE session_id = ?`, sessionId);
    this.sql.exec(`DELETE FROM sessions WHERE session_id = ?`, sessionId);
  }

  state() {
    const live = new Set(this.sockets.all().map((c) => c.session_id).filter(Boolean));
    return {
      apps: this.rows(`SELECT slug, display_name, app_id, team_id, team_name, bot_user_id, bot_id, created_at FROM apps`),
      people: this.rows(`SELECT id, name, app_slug, key_hint, created_at, revoked_at FROM people ORDER BY created_at`),
      sessions: this.rows(`SELECT s.*, p.name AS person, p.app_slug FROM sessions s LEFT JOIN people p ON p.id = s.person_id ORDER BY last_seen DESC`).map(
        (s) => ({ ...s, live: live.has(s.session_id) }),
      ),
      bindings: this.rows(`SELECT * FROM bindings`),
      allow: this.rows(`SELECT * FROM allow ORDER BY app_slug, kind, label`),
      queued: this.rows(`SELECT session_id, COUNT(*) AS n FROM queue GROUP BY session_id`),
    };
  }

  async listChannels(appSlug: string) {
    const app = await this.requireApp(appSlug);
    const out: Array<{ id: string; name: string; is_private: boolean }> = [];
    let cursor: string | undefined;
    do {
      const r = await this.slack.call(app.token, "conversations.list", {
        types: "public_channel,private_channel",
        exclude_archived: "true",
        limit: "1000",
        cursor,
      });
      if (!r.ok) throw new Error(r.error);
      for (const c of r.channels ?? []) if (c.is_member) out.push({ id: c.id, name: c.name, is_private: c.is_private });
      cursor = r.response_metadata?.next_cursor || undefined;
    } while (cursor);
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  async listUsers(appSlug: string) {
    const app = await this.requireApp(appSlug);
    const r = await this.slack.call(app.token, "users.list", { limit: "1000" });
    if (!r.ok) throw new Error(r.error);
    return (r.members ?? [])
      .filter((m: any) => !m.deleted && m.id !== "USLACKBOT")
      .map((m: any) => ({
        id: m.id,
        name: m.profile?.display_name || m.real_name || m.name,
        is_bot: Boolean(m.is_bot),
        bot_id: m.profile?.bot_id ?? null,
      }));
  }

  private async requireApp(slug: string): Promise<App> {
    const app = await this.getApp(slug);
    if (!app) throw new Error(`unknown app ${slug}`);
    return app;
  }

  // ---------- sockets ----------

  private liveConn(sessionId: string): Conn | undefined {
    return this.sockets
      .all()
      .filter((c) => c.session_id === sessionId)
      .sort((a, b) => b.connected_at - a.connected_at)[0];
  }

  private personApp(personId: string): string | undefined {
    return this.row(`SELECT app_slug FROM people WHERE id = ?`, personId)?.app_slug;
  }

  private welcome(conn: Conn): ServerMessage {
    const person = this.row(`SELECT name, app_slug FROM people WHERE id = ?`, conn.person_id);
    const bindings = this.rows(`SELECT channel_id AS chat_id, channel_name FROM bindings WHERE session_id = ? AND app_slug = ?`, conn.session_id, person?.app_slug);
    return { type: "welcome", person: person?.name ?? "", bindings };
  }

  async onHello(conn: Conn, info: SessionInfo) {
    const now = this.now();
    const prev = info.previous_session_id;
    if (prev && prev !== info.session_id) {
      // /clear in the same terminal: carry bindings, threads and queued messages over.
      const owned = this.row(`SELECT session_id FROM sessions WHERE session_id = ? AND person_id = ?`, prev, conn.person_id);
      if (owned) {
        this.sql.exec(`UPDATE bindings SET session_id = ? WHERE session_id = ?`, info.session_id, prev);
        this.sql.exec(`UPDATE threads SET session_id = ? WHERE session_id = ?`, info.session_id, prev);
        this.sql.exec(`UPDATE queue SET session_id = ? WHERE session_id = ?`, info.session_id, prev);
      }
    }
    // A session id belongs to the person who first registered it.
    const existing = this.row(`SELECT person_id FROM sessions WHERE session_id = ?`, info.session_id);
    if (existing && existing.person_id !== conn.person_id) {
      conn.send({ type: "error", error: "session id belongs to another person" });
      return;
    }
    this.sql.exec(
      `INSERT INTO sessions (session_id, person_id, host, cwd, git_remote, label, claude_pid, client_version, agent, first_seen, last_seen)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(session_id) DO UPDATE SET host=excluded.host, cwd=excluded.cwd, git_remote=excluded.git_remote,
         label=excluded.label, claude_pid=excluded.claude_pid, client_version=excluded.client_version, agent=excluded.agent, last_seen=excluded.last_seen`,
      info.session_id,
      conn.person_id,
      info.host,
      info.cwd,
      info.git_remote ?? null,
      info.label,
      info.claude_pid ?? null,
      info.client_version,
      info.agent ?? "claude",
      now,
      now,
    );
    conn.session_id = info.session_id;
    this.sockets.save(conn);
    conn.send(this.welcome(conn));
    await this.flushQueue(conn);
  }

  onClose(conn: Conn) {
    if (conn.session_id) this.sql.exec(`UPDATE sessions SET last_seen = ? WHERE session_id = ?`, this.now(), conn.session_id);
  }

  private async flushQueue(conn: Conn) {
    if (!conn.session_id) return;
    this.sql.exec(`DELETE FROM queue WHERE created_at < ?`, this.now() - QUEUE_TTL_MS);
    const items = this.rows(`SELECT * FROM queue WHERE session_id = ? ORDER BY id`, conn.session_id);
    for (const item of items) {
      this.deliver(conn, JSON.parse(item.payload) as ChannelEvent);
      this.sql.exec(`DELETE FROM queue WHERE id = ?`, item.id);
      const app = await this.getApp(item.app_slug);
      // Queued reactions have no ⏳ to swap; their ts starts with "react:".
      if (app && !String(item.ts).startsWith("react:")) {
        await this.slack.call(app.token, "reactions.remove", { channel: item.channel_id, timestamp: item.ts, name: REACT_QUEUED });
        await this.slack.call(app.token, "reactions.add", { channel: item.channel_id, timestamp: item.ts, name: REACT_DELIVERED });
      }
    }
  }

  async onClientMessage(conn: Conn, msg: ClientMessage): Promise<void> {
    if (msg.type === "hello") return this.onHello(conn, msg);
    const result = (r: { ok: boolean; data?: unknown; error?: string }) => conn.send({ type: "result", id: msg.id, ...r });
    try {
      if (!conn.session_id) return result({ ok: false, error: "send hello first" });
      const appSlug = this.personApp(conn.person_id);
      const app = appSlug ? await this.getApp(appSlug) : null;
      if (!app) return result({ ok: false, error: "no Slack app configured for this person" });

      if (msg.type === "status") {
        const session = this.row(`SELECT * FROM sessions WHERE session_id = ?`, conn.session_id);
        const w = this.welcome(conn) as Extract<ServerMessage, { type: "welcome" }>;
        return result({ ok: true, data: { person: w.person, app: app.display_name, session, bindings: w.bindings } });
      }

      const binding = this.row(
        `SELECT * FROM bindings WHERE app_slug = ? AND channel_id = ? AND session_id = ?`,
        app.slug,
        msg.chat_id,
        conn.session_id,
      );
      if (!binding) return result({ ok: false, error: `this session is not connected to channel ${msg.chat_id}` });

      if (msg.type === "reply") {
        const session = this.row(`SELECT label FROM sessions WHERE session_id = ?`, conn.session_id);
        const files = msg.files ?? [];
        const chunks = msg.text?.trim() ? chunkMrkdwn(this.tagOtherBots(app, toMrkdwn(msg.text))) : [];
        if (!chunks.length && !files.length) return result({ ok: false, error: "nothing to post: give text, files or both" });
        // Short text goes on the same message as the files; longer text is posted before them.
        // Slack has no preview setting for text on a file, so without previews it goes before them too.
        const previews = msg.previews !== false;
        const comment = previews && files.length && chunks.length === 1 ? chunks.pop() : undefined;
        const icon = await this.appIcon(app);
        const identity = { username: `${app.display_name} (${session?.label ?? "session"})`, ...(icon ? { icon_url: icon } : {}) };
        let firstTs: string | undefined;
        for (const chunk of chunks) {
          const r = await this.slack.call(app.token, "chat.postMessage", {
            channel: msg.chat_id,
            text: chunk,
            thread_ts: msg.thread_ts,
            ...identity,
            unfurl_links: String(previews),
            unfurl_media: String(previews),
          });
          if (!r.ok) return result({ ok: false, error: slackError(app, r) });
          firstTs ??= r.ts;
        }
        // The session is now part of this thread, so replies there reach it without a tag.
        const thread = msg.thread_ts ?? firstTs;
        if (thread) this.touchThread(app.slug, msg.chat_id, thread, conn.session_id);
        if (files.length) {
          const r = await this.slack.call(app.token, "files.completeUploadExternal", {
            files: files.map((f) => ({ id: f.id, title: f.title })),
            channel_id: msg.chat_id,
            thread_ts: msg.thread_ts,
            initial_comment: comment,
            ...identity,
          });
          if (!r.ok) return result({ ok: false, error: `${firstTs ? "the text was posted, but not the files: " : ""}${slackError(app, r)}` });
        }
        result({ ok: true, data: { ts: firstTs, thread_ts: thread } });
        // Slack doesn't say which message the files became, so look it up to follow its thread too.
        if (files.length && !msg.thread_ts) await this.followFileMessage(app, msg.chat_id, files[0].id, conn.session_id);
        return;
      }

      if (msg.type === "upload_start") {
        const r = await this.slack.call(app.token, "files.getUploadURLExternal", { filename: msg.filename, length: String(msg.length) });
        if (!r.ok) return result({ ok: false, error: slackError(app, r) });
        return result({ ok: true, data: { upload_url: r.upload_url, file_id: r.file_id } });
      }

      if (msg.type === "read_thread") {
        const r = await this.slack.call(app.token, "conversations.replies", { channel: msg.chat_id, ts: msg.thread_ts, limit: "100" });
        if (!r.ok) return result({ ok: false, error: `Slack error: ${r.error}` });
        return result({ ok: true, data: await this.formatMessages(app, r.messages ?? []) });
      }

      if (msg.type === "read_channel") {
        const limit = Math.min(Math.max(msg.limit ?? 20, 1), 100);
        const r = await this.slack.call(app.token, "conversations.history", { channel: msg.chat_id, limit: String(limit) });
        if (!r.ok) return result({ ok: false, error: `Slack error: ${r.error}` });
        return result({ ok: true, data: await this.formatMessages(app, (r.messages ?? []).reverse()) });
      }
      return result({ ok: false, error: "unknown request" });
    } catch (e) {
      return result({ ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  }

  /** The hub's other bots in the same workspace can be tagged by name. */
  private tagOtherBots(app: App, text: string): string {
    const others = this.rows(`SELECT slug, display_name, bot_user_id FROM apps WHERE slug != ? AND team_id = ?`, app.slug, app.team_id);
    return tagBots(text, others.map((o) => ({ names: [o.slug, o.display_name], user_id: o.bot_user_id })));
  }

  /** Slack posts uploaded files a moment later; find that message so untagged replies in its thread arrive. */
  private async followFileMessage(app: App, channel: string, fileId: string, sessionId: string) {
    for (let attempt = 0; attempt < 10; attempt++) {
      if (attempt) await this.sleep(1000);
      const r = await this.slack.call(app.token, "files.info", { file: fileId });
      if (!r.ok) break;
      const shares = r.file?.shares ?? {};
      const ts = (shares.private?.[channel] ?? shares.public?.[channel])?.[0]?.ts;
      if (ts) {
        this.touchThread(app.slug, channel, ts, sessionId);
        return;
      }
    }
    console.error(`could not find the message for file ${fileId}: its thread needs a tag`);
  }

  /**
   * Where to download a file from, if this person may have it: it must be shared in a channel
   * linked to one of their sessions, and be stored by Slack itself.
   */
  async fileForPerson(person: { id: string; app_slug: string }, fileId: string, small: boolean): Promise<FileLookup> {
    if (!/^F[A-Z0-9]+$/.test(fileId)) return { ok: false, status: 400, error: "that is not a Slack file id" };
    const app = await this.getApp(person.app_slug);
    if (!app) return { ok: false, status: 400, error: "no Slack app configured for this person" };
    const r = await this.slack.call(app.token, "files.info", { file: fileId });
    if (!r.ok) return { ok: false, status: r.error === "file_not_found" ? 404 : 502, error: slackError(app, r) };
    const linked = this.rows<{ channel_id: string }>(
      `SELECT b.channel_id FROM bindings b JOIN sessions s ON s.session_id = b.session_id WHERE b.app_slug = ? AND s.person_id = ?`,
      app.slug,
      person.id,
    ).map((b) => b.channel_id);
    const shared = fileChannels(r.file);
    if (!linked.some((c) => shared.has(c))) return { ok: false, status: 403, error: "this file is not in a channel linked to your sessions" };
    if (r.file.is_external || r.file.mode === "external") return { ok: false, status: 400, error: "this file is stored outside Slack, so the hub can't fetch it" };
    const url = slackFileUrl(r.file, small);
    if (!url) return { ok: false, status: 404, error: small ? "Slack has no smaller copy of this file" : "Slack gave no download address for this file" };
    return {
      ok: true,
      url,
      token: app.token,
      name: r.file.name ?? r.file.title ?? fileId,
      mimetype: r.file.mimetype ?? "application/octet-stream",
      width: r.file.original_w,
      height: r.file.original_h,
    };
  }

  private async formatMessages(app: App, messages: SlackEvent[]): Promise<string> {
    const lines: string[] = [];
    for (const m of messages) {
      const who = m.bot_id ? (m.username ?? (await this.nameOf(app, m.bot_id, "bot"))) : await this.nameOf(app, m.user ?? "", "user");
      const reply = m.thread_ts && m.thread_ts !== m.ts ? " (in thread)" : m.thread_ts ? " (thread start)" : "";
      lines.push(`[ts ${m.ts}${reply}] ${who}: ${await this.readable(app, m.text ?? "")}${describeFiles(m.files)}`);
    }
    return lines.join("\n");
  }

  // ---------- Slack events ----------

  async handleEvent(appSlug: string, env: SlackEnvelope): Promise<EventOutcome> {
    const e = env.event;
    if (env.type === "event_callback" && e?.type === "reaction_added") return this.handleReaction(appSlug, e);
    if (env.type !== "event_callback" || !e || !isRoutableMessage(e)) return "ignored";
    const app = await this.getApp(appSlug);
    if (!app) return "ignored";

    const now = this.now();
    const key = `${appSlug}:${e.channel}:${e.ts}`;
    if (this.row(`SELECT key FROM seen WHERE key = ?`, key)) return "duplicate";
    this.sql.exec(`INSERT INTO seen (key, at) VALUES (?, ?)`, key, now);
    this.sql.exec(`DELETE FROM seen WHERE at < ?`, now - SEEN_TTL_MS);

    if (e.bot_id === app.bot_id || e.user === app.bot_user_id) return "own";

    // Slack can leave bot_id out of a bot's file posts. Without it, the hub's own bots would look like people.
    if (!e.bot_id && e.user) e.bot_id = this.row(`SELECT bot_id FROM apps WHERE bot_user_id = ?`, e.user)?.bot_id;

    const isBot = Boolean(e.bot_id);
    const senderId = isBot ? e.bot_id! : e.user!;
    const allowed = this.row(`SELECT 1 AS ok FROM allow WHERE app_slug = ? AND kind = ? AND slack_id = ?`, appSlug, isBot ? "bot" : "user", senderId);
    if (!allowed) return "not_allowed";

    // Each thread is its own conversation; the main channel is one more, keyed "".
    const stream = e.thread_ts ?? "";
    // Any message from a person resumes a paused conversation, tagged or not.
    if (!isBot) this.resetStreak(appSlug, e.channel, stream);

    const mentioned = mentions(e.text).includes(app.bot_user_id);
    const thread = e.thread_ts
      ? this.row(`SELECT * FROM threads WHERE app_slug = ? AND channel_id = ? AND thread_ts = ?`, appSlug, e.channel, e.thread_ts)
      : undefined;
    const addressed = mentioned || (thread !== undefined && !addressedToSomeoneElse(e.text, app.bot_user_id));
    if (!addressed) return "not_addressed";

    const binding = this.row(`SELECT * FROM bindings WHERE app_slug = ? AND channel_id = ?`, appSlug, e.channel);
    if (!binding) {
      if (mentioned && !isBot) {
        await this.slack.call(app.token, "chat.postMessage", {
          channel: e.channel,
          thread_ts: e.thread_ts,
          text: `No ${app.display_name} session is connected to this channel.`,
        });
      }
      return "unbound";
    }

    // Loop guard: count bot messages in a row per thread (or in the main channel).
    const t = this.touchThread(appSlug, e.channel, stream, binding.session_id);
    if (isBot) {
      if (t.paused) return "paused";
      const streak = t.bot_streak + 1;
      if (streak > MAX_BOT_STREAK) {
        this.sql.exec(`UPDATE threads SET paused = 1 WHERE app_slug = ? AND channel_id = ? AND thread_ts = ?`, appSlug, e.channel, stream);
        await this.slack.call(app.token, "chat.postMessage", {
          channel: e.channel,
          thread_ts: e.thread_ts,
          text: `Paused: ${MAX_BOT_STREAK} agent messages in a row in this ${e.thread_ts ? "thread" : "channel"}. A message from a person resumes it.`,
        });
        return "paused";
      }
      this.sql.exec(`UPDATE threads SET bot_streak = ? WHERE app_slug = ? AND channel_id = ? AND thread_ts = ?`, streak, appSlug, e.channel, stream);
    }

    const event = await this.toChannelEvent(app, e, binding.channel_name, isBot);
    const conn = this.liveConn(binding.session_id);
    if (conn) {
      this.deliver(conn, event);
      await this.slack.call(app.token, "reactions.add", { channel: e.channel, timestamp: e.ts, name: REACT_DELIVERED });
      return "delivered";
    }
    this.sql.exec(
      `INSERT INTO queue (session_id, app_slug, channel_id, ts, payload, created_at) VALUES (?,?,?,?,?,?)`,
      binding.session_id,
      appSlug,
      e.channel,
      e.ts,
      JSON.stringify(event),
      now,
    );
    await this.slack.call(app.token, "reactions.add", { channel: e.channel, timestamp: e.ts, name: REACT_QUEUED });
    return "queued";
  }

  /**
   * A reaction to one of the bot's own messages goes to the channel's session, so people can answer
   * a question with an emoji. Reactions to anyone else's messages are ignored.
   */
  private async handleReaction(appSlug: string, e: SlackEvent): Promise<EventOutcome> {
    const app = await this.getApp(appSlug);
    if (!app || !e.item || e.item.type !== "message" || !e.user || !e.reaction) return "ignored";
    const channel = e.item.channel;
    const now = this.now();
    const key = `${appSlug}:react:${channel}:${e.item.ts}:${e.user}:${e.reaction}`;
    if (this.row(`SELECT key FROM seen WHERE key = ?`, key)) return "duplicate";
    this.sql.exec(`INSERT INTO seen (key, at) VALUES (?, ?)`, key, now);

    if (e.user === app.bot_user_id) return "own";
    // The hub's 👀 and ⏳ on a message between two of its bots only say it was delivered.
    const receipt = e.reaction === REACT_DELIVERED || e.reaction === REACT_QUEUED;
    if (receipt && this.row(`SELECT 1 AS ok FROM apps WHERE bot_user_id = ?`, e.user)) return "ignored";
    if (e.item_user !== app.bot_user_id) return "not_addressed";

    // People are allowed by user id; bots by bot id, which a reaction doesn't carry.
    let isBot = false;
    let senderId = e.user;
    let allowed = this.row(`SELECT 1 AS ok FROM allow WHERE app_slug = ? AND kind = 'user' AND slack_id = ?`, appSlug, e.user);
    if (!allowed) {
      const botId = await this.botIdOfUser(app, e.user);
      if (botId) {
        isBot = true;
        senderId = botId;
        allowed = this.row(`SELECT 1 AS ok FROM allow WHERE app_slug = ? AND kind = 'bot' AND slack_id = ?`, appSlug, botId);
      }
    }
    if (!allowed) return "not_allowed";

    const binding = this.row(`SELECT * FROM bindings WHERE app_slug = ? AND channel_id = ?`, appSlug, channel);
    if (!binding) return "unbound";

    const target = await this.fetchMessage(app, channel, e.item.ts);
    const threadTs = target?.thread_ts && target.thread_ts !== target.ts ? target.thread_ts : undefined;
    const stream = threadTs ?? "";
    if (!isBot) this.resetStreak(appSlug, channel, stream);
    else {
      const t = this.touchThread(appSlug, channel, stream, binding.session_id);
      if (t.paused) return "paused";
      if (t.bot_streak + 1 > MAX_BOT_STREAK) return "paused";
      this.sql.exec(`UPDATE threads SET bot_streak = ? WHERE app_slug = ? AND channel_id = ? AND thread_ts = ?`, t.bot_streak + 1, appSlug, channel, stream);
    }

    const sender = await this.nameOf(app, e.user, "user");
    let excerpt = (await this.readable(app, target?.text ?? "")).replace(/\s+/g, " ").trim();
    if (excerpt.length > 200) excerpt = excerpt.slice(0, 200) + "…";
    const event: ChannelEvent = {
      content: `${sender} reacted :${e.reaction}: to your message${excerpt ? `: "${excerpt}"` : ""}`,
      meta: {
        chat_id: channel,
        channel_name: binding.channel_name,
        ...(threadTs ? { thread_ts: threadTs } : {}),
        ts: e.item.ts,
        user: sender,
        user_id: senderId,
        sender: isBot ? "bot" : "human",
        kind: "reaction",
        reaction: e.reaction,
      },
    };
    const conn = this.liveConn(binding.session_id);
    if (conn) {
      this.deliver(conn, event);
      return "delivered";
    }
    this.sql.exec(
      `INSERT INTO queue (session_id, app_slug, channel_id, ts, payload, created_at) VALUES (?,?,?,?,?,?)`,
      binding.session_id,
      appSlug,
      channel,
      `react:${e.item.ts}`,
      JSON.stringify(event),
      now,
    );
    return "queued";
  }

  /** The message with this ts, whether it's in the main channel or inside a thread. */
  private async fetchMessage(app: App, channel: string, ts: string): Promise<{ ts: string; text?: string; thread_ts?: string; files?: SlackFile[] } | null> {
    const r = await this.slack.call(app.token, "conversations.replies", { channel, ts, limit: "1", inclusive: "true" });
    const hit = r.ok ? (r.messages ?? []).find((m: any) => m.ts === ts) : undefined;
    if (hit) return hit;
    const h = await this.slack.call(app.token, "conversations.history", { channel, latest: ts, oldest: ts, inclusive: "true", limit: "1" });
    return (h.ok && (h.messages ?? []).find((m: any) => m.ts === ts)) || null;
  }

  private botIdCache = new Map<string, string | null>();
  private async botIdOfUser(app: App, userId: string): Promise<string | null> {
    if (this.botIdCache.has(userId)) return this.botIdCache.get(userId)!;
    const r = await this.slack.call(app.token, "users.info", { user: userId });
    const botId = r.ok && r.user?.is_bot ? (r.user.profile?.bot_id ?? null) : null;
    this.botIdCache.set(userId, botId);
    return botId;
  }

  /** Send an event to a session, with the current answering rules attached. */
  private deliver(conn: Conn, event: ChannelEvent) {
    const kind = event.meta.kind === "reaction" ? "reaction" : "message";
    const version = this.row(`SELECT client_version FROM sessions WHERE session_id = ?`, conn.session_id)?.client_version;
    conn.send({ type: "message", content: withRules(event.content, kind, clientHasFiles(version), clientHasPreviews(version)), meta: event.meta });
  }

  private resetStreak(appSlug: string, channel: string, stream: string) {
    this.sql.exec(`UPDATE threads SET bot_streak = 0, paused = 0 WHERE app_slug = ? AND channel_id = ? AND thread_ts = ?`, appSlug, channel, stream);
  }

  private touchThread(appSlug: string, channel: string, threadTs: string, sessionId: string): { bot_streak: number; paused: number } {
    this.sql.exec(
      `INSERT INTO threads (app_slug, channel_id, thread_ts, session_id, updated_at) VALUES (?,?,?,?,?)
       ON CONFLICT(app_slug, channel_id, thread_ts) DO UPDATE SET session_id = excluded.session_id, updated_at = excluded.updated_at`,
      appSlug,
      channel,
      threadTs,
      sessionId,
      this.now(),
    );
    return this.row(`SELECT bot_streak, paused FROM threads WHERE app_slug = ? AND channel_id = ? AND thread_ts = ?`, appSlug, channel, threadTs)!;
  }

  private async toChannelEvent(app: App, e: SlackEvent, channelName: string, isBot: boolean): Promise<ChannelEvent> {
    const sender = isBot ? (e.username ?? (await this.nameOf(app, e.bot_id!, "bot"))) : await this.nameOf(app, e.user!, "user");
    let content = await this.readable(app, e.text ?? "");
    // The app_mention copy of a message can arrive first, and may leave the files out.
    const files = e.files ?? (e.type === "app_mention" ? (await this.fetchMessage(app, e.channel, e.ts))?.files : undefined);
    if (files?.length) content += `${describeFiles(files)}\n(Open a file with the get_file tool. If you don't have that tool, this session needs an updated client and a restart.)`;
    return {
      content,
      meta: {
        chat_id: e.channel,
        channel_name: channelName,
        // Only for messages inside a thread: the reply goes where the message was.
        ...(e.thread_ts ? { thread_ts: e.thread_ts } : {}),
        ts: e.ts,
        user: sender,
        user_id: isBot ? e.bot_id! : e.user!,
        sender: isBot ? "bot" : "human",
      },
    };
  }

  /** Slack text as a person sees it: names for tags, and & < > instead of their codes. */
  private async readable(app: App, text: string): Promise<string> {
    let out = text;
    for (const id of new Set(mentions(text))) {
      const name = id === app.bot_user_id ? app.display_name : await this.nameOf(app, id, "user");
      out = out.replace(new RegExp(`<@${id}(\\|[^>]*)?>`, "g"), `@${name}`);
    }
    return out.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  }

  private async nameOf(app: App, id: string, kind: "user" | "bot"): Promise<string> {
    if (!id) return "unknown";
    const cached = this.row(`SELECT name, at FROM names WHERE id = ?`, id);
    if (cached && this.now() - cached.at < NAME_TTL_MS) return cached.name;
    let name = id;
    if (kind === "user") {
      const r = await this.slack.call(app.token, "users.info", { user: id });
      if (r.ok) name = r.user?.profile?.display_name || r.user?.real_name || r.user?.name || id;
    } else {
      const r = await this.slack.call(app.token, "bots.info", { bot: id });
      if (r.ok) name = r.bot?.name || id;
    }
    this.sql.exec(`INSERT INTO names (id, name, at) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, at = excluded.at`, id, name, this.now());
    return name;
  }
}
