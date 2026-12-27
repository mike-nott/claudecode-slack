#!/usr/bin/env node
/**
 * claudecode-slack server. Claude Code starts one per session, as do Codex (--agent codex) and
 * the OMP add-on (--agent omp).
 * It connects to the hub, passes Slack messages into the session, and gives the agent tools
 * to reply and read Slack context.
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ListToolsRequestSchema, CallToolRequestSchema, EmptyResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { claudeAgent, codexAgent, ompAgent, type Agent } from "./agents.js";
import { loadConfig } from "./config.js";
import { cleanStaleHookFiles } from "./identity.js";
import { VERSION, openLog, slackSession } from "./session.js";
import { TOOLS } from "./tools.js";

const log = openLog();
cleanStaleHookFiles();
const wanted = process.argv[process.argv.indexOf("--agent") + 1];
const agent: Agent =
  wanted === "codex" ? codexAgent(log)
  : wanted === "omp" ? ompAgent({
      // The add-on answers once the session has the message, which can be much later if it's busy.
      send: async (text) => void (await mcp.request({ method: "slack/deliver", params: { text } } as any, EmptyResultSchema, { timeout: 7 * 86_400_000 })),
      onSession: (handler) => {
        mcp.fallbackNotificationHandler = async (n) => {
          if (n.method === "slack/session") handler(n.params as { id: string; previous?: string });
        };
      },
    }, log)
  : claudeAgent((m) => mcp.notification({ method: "notifications/claude/channel", params: { content: m.content, meta: m.meta } }), log);

const mcp: Server = new Server(
  { name: "claudecode-slack", version: VERSION },
  { capabilities: { ...(agent.name === "claude" ? { experimental: { "claude/channel": {} } } : {}), tools: {} }, instructions: agent.instructions },
);

const session = slackSession(agent, loadConfig(agent.name), process.env.CLAUDE_PROJECT_DIR || process.cwd(), log);

mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
mcp.setRequestHandler(CallToolRequestSchema, (req) => session.callTool(req.params.name, (req.params.arguments ?? {}) as Record<string, any>));

await mcp.connect(new StdioServerTransport());
log("mcp connected");
session.start();

const shutdown = () => void session.close().finally(() => process.exit(0));
process.stdin.on("close", shutdown);
process.on("SIGTERM", shutdown);
process.on("SIGHUP", shutdown);
