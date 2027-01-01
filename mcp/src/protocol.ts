/**
 * WebSocket protocol between the local MCP (worker/src/protocol.ts is the original of this
 * file; keep them identical) and the hub. JSON text frames, plus raw "ping"/"pong".
 */

export const PROTOCOL_VERSION = 1;

export interface SessionInfo {
  session_id: string;
  /** Set after /clear: the id this terminal used before, so bindings can follow. */
  previous_session_id?: string;
  host: string;
  cwd: string;
  git_remote?: string;
  label: string;
  claude_pid?: number;
  /** Which coding agent this is, for example "codex". Left out by clients before 0.3, which are Claude Code. */
  agent?: string;
  client_version: string;
}

/** A file already sent to Slack's upload address, waiting to be posted with a reply. */
export interface UploadedFile {
  id: string;
  title: string;
}

/** Answer to upload_start: the client sends the bytes straight to upload_url. */
export interface UploadTicket {
  upload_url: string;
  file_id: string;
}

export type ClientMessage =
  | ({ type: "hello"; protocol: number } & SessionInfo)
  | { type: "reply"; id: string; chat_id: string; text: string; thread_ts?: string; files?: UploadedFile[]; previews?: boolean }
  | { type: "upload_start"; id: string; chat_id: string; filename: string; length: number }
  | { type: "read_thread"; id: string; chat_id: string; thread_ts: string }
  | { type: "read_channel"; id: string; chat_id: string; limit?: number }
  | { type: "status"; id: string };

export interface ChannelEvent {
  content: string;
  /** Becomes attributes on the <channel> tag. Keys: letters, digits, underscores. */
  meta: Record<string, string>;
}

export type ServerMessage =
  | { type: "welcome"; person: string; bindings: Array<{ chat_id: string; channel_name: string }> }
  | ({ type: "message" } & ChannelEvent)
  | { type: "result"; id: string; ok: boolean; data?: unknown; error?: string }
  | { type: "error"; error: string };
