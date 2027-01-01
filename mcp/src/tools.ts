/** The Slack tools every agent gets. */
export interface Tool {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, { type: "string" | "number" | "array" | "boolean"; items?: { type: "string" }; description?: string }>;
    required?: string[];
  };
}

export const TOOLS: Tool[] = [
  {
    name: "reply",
    description: "Post a message in a Slack channel this session is connected to. Pass thread_ts only when answering a message that has one; without it the message goes in the main channel. Attach images or other files from this computer with files.",
    inputSchema: {
      type: "object",
      properties: {
        chat_id: { type: "string", description: "Channel id, from the chat_id attribute of the incoming message" },
        text: { type: "string", description: "Message text (markdown is converted for Slack). May be left out when files are attached." },
        files: { type: "array", items: { type: "string" }, description: "Paths of local files to attach, of any type. Images show as pictures. Everyone in the channel can open them." },
        previews: { type: "boolean", description: "Whether Slack shows previews under links. On unless you pass false. Pass false for reports, updates and lists with several links. Attached images always show." },
        thread_ts: { type: "string", description: "Thread to reply in, from the message's thread_ts attribute. Leave out for messages in the main channel." },
      },
      required: ["chat_id"],
    },
  },
  {
    name: "read_thread",
    description: "Read the messages in a Slack thread in a connected channel.",
    inputSchema: {
      type: "object",
      properties: { chat_id: { type: "string" }, thread_ts: { type: "string" } },
      required: ["chat_id", "thread_ts"],
    },
  },
  {
    name: "read_channel",
    description: "Read recent messages in a connected Slack channel, oldest first.",
    inputSchema: {
      type: "object",
      properties: { chat_id: { type: "string" }, limit: { type: "number", description: "1-100, default 20" } },
      required: ["chat_id"],
    },
  },
  {
    name: "get_file",
    description: "Open a file attached to a Slack message, using the file_id shown with it. Saves it on this computer and gives the path. Images are also shown.",
    inputSchema: {
      type: "object",
      properties: { file_id: { type: "string", description: "The file_id shown in the message, for example F0123ABCD" } },
      required: ["file_id"],
    },
  },
  {
    name: "status",
    description: "Show whether this session is connected to Slack, and which channels it is bound to.",
    inputSchema: { type: "object", properties: {} },
  },
];
