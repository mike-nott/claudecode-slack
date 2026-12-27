/** Slack Events API types and small routing helpers. */

export interface SlackFile {
  id: string;
  name?: string;
  title?: string;
  mimetype?: string;
}

export interface SlackEvent {
  type: string;
  subtype?: string;
  bot_id?: string;
  app_id?: string;
  user?: string;
  username?: string;
  text?: string;
  ts: string;
  thread_ts?: string;
  channel: string;
  channel_type?: string;
  files?: SlackFile[];
  // reaction_added only (it has no channel or ts of its own; see item)
  reaction?: string;
  item_user?: string;
  item?: { type: string; channel: string; ts: string };
}

export interface SlackEnvelope {
  type: string; // event_callback | url_verification
  team_id?: string;
  api_app_id?: string;
  event_id?: string;
  challenge?: string;
  event?: SlackEvent;
}

/** Subtypes that still carry a real message. Everything else (edits, joins, deletes) is ignored. */
const MESSAGE_SUBTYPES = new Set([undefined, "bot_message", "file_share", "thread_broadcast"]);

export function isRoutableMessage(e: SlackEvent): boolean {
  if (e.type !== "message" && e.type !== "app_mention") return false;
  if (!MESSAGE_SUBTYPES.has(e.subtype)) return false;
  if (e.user === "USLACKBOT") return false;
  return Boolean((e.text ?? "").trim() || e.files?.length);
}

/** One line per attached file, with the id the get_file tool needs. */
export function describeFiles(files: SlackFile[] | undefined): string {
  return (files ?? []).map((f) => `\n[attached file: ${f.name ?? f.title ?? "unnamed"} (${f.mimetype || "unknown type"}), file_id ${f.id}]`).join("");
}

export function mentions(text: string | undefined): string[] {
  return [...(text ?? "").matchAll(/<@([A-Z0-9]+)(?:\|[^>]*)?>/g)].map((m) => m[1]);
}

/** True when the message tags at least one user, none of whom is the bot. */
export function addressedToSomeoneElse(text: string | undefined, botUserId: string): boolean {
  const m = mentions(text);
  return m.length > 0 && !m.includes(botUserId);
}
