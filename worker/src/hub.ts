/** The Durable Object: owns the WebSockets and SQLite storage, delegates logic to HubCore. */
import { DurableObject } from "cloudflare:workers";
import { HubCore, type Conn } from "./core";
import { slackApi } from "./slack/client";
import { downloadSlackFile } from "./slack/files";
import { verifySlackSignature } from "./slack/verify";
import type { SlackEnvelope } from "./slack/events";
import type { ClientMessage, ServerMessage } from "./protocol";

export interface Env {
  HUB: DurableObjectNamespace<Hub>;
  ENCRYPTION_KEY: string;
  ACCESS_TEAM_DOMAIN: string;
  ACCESS_AUD: string;
  DEV_ADMIN_OPEN?: string;
  SIBLING_ADMINS?: string;
}

interface Attachment {
  id: string;
  person_id: string;
  session_id?: string;
  connected_at: number;
}

export class Hub extends DurableObject<Env> {
  private core: HubCore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Keepalive pings are answered without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    this.core = new HubCore({
      sql: ctx.storage.sql,
      slack: slackApi,
      encryptionKey: env.ENCRYPTION_KEY,
      sockets: {
        all: () => ctx.getWebSockets().map((ws) => this.conn(ws)).filter((c): c is Conn => c !== null),
        save: (conn) => {
          const ws = ctx.getWebSockets().find((w) => (w.deserializeAttachment() as Attachment | null)?.id === conn.id);
          ws?.serializeAttachment({ id: conn.id, person_id: conn.person_id, session_id: conn.session_id, connected_at: conn.connected_at });
        },
      },
    });
  }

  private conn(ws: WebSocket): Conn | null {
    const a = ws.deserializeAttachment() as Attachment | null;
    if (!a) return null;
    return { ...a, send: (msg: ServerMessage) => ws.send(JSON.stringify(msg)) };
  }

  /** Checks a Slack request. Returns the parsed envelope, or null if the signature is wrong. */
  async verifySlack(slug: string, timestamp: string | null, signature: string | null, raw: string): Promise<SlackEnvelope | null> {
    const env = JSON.parse(raw) as SlackEnvelope;
    const app = await this.core.getApp(slug);
    // Before the app is set up there is no secret yet: only the URL check may pass.
    if (!app) return env.type === "url_verification" ? env : null;
    return (await verifySlackSignature(app.signing_secret, timestamp, raw, signature)) ? env : null;
  }

  async handleSlackEvent(slug: string, envelope: SlackEnvelope) {
    const outcome = await this.core.handleEvent(slug, envelope);
    const e = envelope.event;
    console.log(`slack ${e?.type === "reaction_added" ? "reaction" : "event"} ${e?.channel ?? e?.item?.channel}:${e?.ts ?? e?.item?.ts} -> ${outcome}`);
    return outcome;
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/ws") return this.acceptSocket(req);
    const file = url.pathname.match(/^\/ws\/files\/([^/]+)$/);
    if (file && req.method === "GET") return this.file(req, file[1], url.searchParams.get("size") === "small");
    if (url.pathname.startsWith("/api/")) return this.api(req, url);
    return new Response("not found", { status: 404 });
  }

  /** Send a session a Slack file. The person's hub key is checked here; the Slack token stays in the hub. */
  private async file(req: Request, id: string, small: boolean): Promise<Response> {
    const person = await this.core.authenticate(req.headers.get("Authorization")?.replace(/^Bearer\s+/i, "") ?? null);
    if (!person) return Response.json({ error: "unauthorised" }, { status: 401 });
    const f = await this.core.fileForPerson(person, id, small);
    if (!f.ok) return Response.json({ error: f.error }, { status: f.status });
    return downloadSlackFile(f);
  }

  private async acceptSocket(req: Request): Promise<Response> {
    if (req.headers.get("Upgrade") !== "websocket") return new Response("expected websocket", { status: 426 });
    const key = req.headers.get("Authorization")?.replace(/^Bearer\s+/i, "") ?? null;
    const person = await this.core.authenticate(key);
    if (!person) return new Response("unauthorised", { status: 401 });
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    pair[1].serializeAttachment({ id: crypto.randomUUID(), person_id: person.id, connected_at: Date.now() } satisfies Attachment);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer) {
    const conn = this.conn(ws);
    if (!conn || typeof data !== "string") return;
    let msg: ClientMessage;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    // Refuse sockets whose key was revoked since they connected.
    const person = this.ctx.storage.sql.exec(`SELECT revoked_at FROM people WHERE id = ?`, conn.person_id).toArray()[0];
    if (!person || person.revoked_at) {
      ws.close(4001, "key revoked");
      return;
    }
    await this.core.onClientMessage(conn, msg);
  }

  async webSocketClose(ws: WebSocket) {
    const conn = this.conn(ws);
    if (conn) this.core.onClose(conn);
  }

  private async api(req: Request, url: URL): Promise<Response> {
    const body = req.method === "POST" ? ((await req.json()) as any) : {};
    const app = url.searchParams.get("app") ?? "";
    try {
      switch (`${req.method} ${url.pathname}`) {
        case "GET /api/state":
          return Response.json(this.core.state());
        case "POST /api/apps":
          return Response.json(await this.core.setupApp(body));
        case "POST /api/people":
          return Response.json(await this.core.createPerson(body.name, body.app_slug));
        case "POST /api/people/revoke":
          this.core.revokePerson(body.id);
          for (const ws of this.ctx.getWebSockets()) {
            if ((ws.deserializeAttachment() as Attachment | null)?.person_id === body.id) ws.close(4001, "key revoked");
          }
          return Response.json({ ok: true });
        case "GET /api/channels":
          return Response.json(await this.core.listChannels(app));
        case "GET /api/users":
          return Response.json(await this.core.listUsers(app));
        case "POST /api/bindings":
          this.core.setBinding(body.app_slug, body.channel_id, body.channel_name ?? "", body.session_id || null);
          return Response.json({ ok: true });
        case "POST /api/allow":
          this.core.setAllow(body.app_slug, body.kind, body.slack_id, body.label ?? "", Boolean(body.allowed));
          return Response.json({ ok: true });
        case "POST /api/sessions/forget":
          this.core.forgetSession(body.session_id);
          return Response.json({ ok: true });
      }
      return new Response("not found", { status: 404 });
    } catch (e) {
      return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 });
    }
  }
}
