import { DatabaseSync } from "node:sqlite";
import { HubCore, type Conn, type Sql } from "../src/core";
import type { SlackApi, SlackResponse } from "../src/slack/client";
import type { ServerMessage } from "../src/protocol";
import type { SlackEnvelope, SlackEvent } from "../src/slack/events";

/** node:sqlite with the same exec() shape as Durable Object SqlStorage. */
export function memorySql(): Sql {
  const db = new DatabaseSync(":memory:");
  return {
    exec(query: string, ...bindings: unknown[]) {
      const stmt = db.prepare(query);
      const rows = stmt.columns().length ? (stmt.all(...(bindings as any[])) as any[]) : (stmt.run(...(bindings as any[])), []);
      return { toArray: () => rows };
    },
  };
}

export class FakeSlack implements SlackApi {
  calls: Array<{ method: string; args: Record<string, any> }> = [];
  private ts = 1000;
  async call(_token: string, method: string, args: Record<string, unknown>): Promise<SlackResponse> {
    this.calls.push({ method, args: args as Record<string, any> });
    switch (method) {
      case "auth.test":
        return { ok: true, user_id: "UBOT", bot_id: "BSELF", team_id: "T1", team: "Test team" };
      case "bots.info":
        return { ok: true, bot: { app_id: "A1", name: args.bot === "BOTHER" ? "other-agent" : "bot", icons: { image_72: "https://icons.example/" + args.bot + "_72.png" } } };
      case "users.info":
        return { ok: true, user: { profile: { display_name: args.user === "UALEX" ? "alex" : "someone" } } };
      case "chat.postMessage":
        return { ok: true, ts: `${++this.ts}.000100` };
      case "conversations.replies":
        return { ok: true, messages: [{ ts: "1.0", user: "UALEX", text: "hi <@UBOT>", thread_ts: "1.0" }] };
      default:
        return { ok: true };
    }
  }
  named(method: string) {
    return this.calls.filter((c) => c.method === method);
  }
}

export class FakeSockets {
  conns: Array<Conn & { sent: ServerMessage[] }> = [];
  all = () => this.conns;
  save = () => {};
  connect(person_id: string, connected_at = Date.now()) {
    const sent: ServerMessage[] = [];
    const conn = { id: crypto.randomUUID(), person_id, connected_at, sent, send: (m: ServerMessage) => sent.push(m) };
    this.conns.push(conn);
    return conn;
  }
  drop(conn: Conn) {
    this.conns = this.conns.filter((c) => c !== conn);
  }
}

export const KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));

export async function setup() {
  const slack = new FakeSlack();
  const sockets = new FakeSockets();
  let now = 1_700_000_000_000;
  const core = new HubCore({ sql: memorySql(), slack, sockets, encryptionKey: KEY, now: () => now });
  await core.setupApp({ slug: "claudecode", token: "xoxb-test", signing_secret: "shh" });
  const person = await core.createPerson("Alex", "claudecode");
  const personId = (await core.authenticate(person.key))!.id;
  core.setAllow("claudecode", "user", "UALEX", "alex", true);
  slack.calls = [];
  return { core, slack, sockets, personId, key: person.key, advance: (ms: number) => (now += ms) };
}

export async function hello(core: HubCore, conn: Conn, session_id: string, previous_session_id?: string) {
  await core.onClientMessage(conn, {
    type: "hello",
    protocol: 1,
    session_id,
    previous_session_id,
    host: "laptop",
    cwd: "/work/project-a",
    label: "project-a",
    client_version: "test",
  });
}

let tsCounter = 0;
export function envelope(e: Partial<SlackEvent>): SlackEnvelope {
  return {
    type: "event_callback",
    event: { type: "message", channel: "C1", ts: `${++tsCounter}.0001`, user: "UALEX", text: "<@UBOT> hello", ...e } as SlackEvent,
  };
}
