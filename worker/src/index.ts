/** Worker entry: Slack events, MCP sockets and the admin page. */
import { Hub, type Env } from "./hub";
import { verifyAccess } from "./access";
import { adminPage, parseSiblings } from "./admin/page";

export { Hub };

const hub = (env: Env) => env.HUB.get(env.HUB.idFromName("hub"));

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);

    // Slack Events API: one URL per Slack app, /slack/<app slug>.
    const slack = url.pathname.match(/^\/slack\/([a-z0-9-]+)$/);
    if (slack && req.method === "POST") {
      const raw = await req.text();
      const envelope = await hub(env).verifySlack(
        slack[1],
        req.headers.get("X-Slack-Request-Timestamp"),
        req.headers.get("X-Slack-Signature"),
        raw,
      );
      if (!envelope) return new Response("bad signature", { status: 401 });
      if (envelope.type === "url_verification") return Response.json({ challenge: envelope.challenge });
      // Answer Slack at once; the event is handled after the response.
      ctx.waitUntil(hub(env).handleSlackEvent(slack[1], envelope));
      return new Response("ok");
    }

    // Local MCP connections and their file downloads (authenticated by the person's hub key inside the DO).
    if (url.pathname === "/ws" || url.pathname.startsWith("/ws/files/")) return hub(env).fetch(req);

    // Everything else (the admin page at / and its API): Cloudflare Access only.
    const open = env.DEV_ADMIN_OPEN === "1" && url.hostname === "localhost";
    const who = open ? "local-dev" : await verifyAccess(req, { teamDomain: env.ACCESS_TEAM_DOMAIN, aud: env.ACCESS_AUD });
    if (!who) return new Response("forbidden: Cloudflare Access required", { status: 403 });
    if (url.pathname === "/") {
      return new Response(adminPage(url.origin, parseSiblings(env.SIBLING_ADMINS)), { headers: { "Content-Type": "text/html; charset=utf-8" } });
    }
    if (url.pathname.startsWith("/api/")) return hub(env).fetch(req);
    return new Response("not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
