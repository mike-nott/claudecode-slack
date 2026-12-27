#!/usr/bin/env node
/**
 * The Slack tools for Antigravity, which starts one of these for all its conversations. Each call
 * goes to the agy-slack that has the conversation open.
 * With "approve", it's the hook that lets these tools run without a prompt.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ListToolsRequestSchema, CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { approval, callSession, MCP_NAME } from "./antigravity.js";
import { cacheDir } from "./identity.js";
import { VERSION } from "./session.js";
import { TOOLS } from "./tools.js";

if (process.argv[2] === "approve") {
  let input: unknown;
  try {
    input = JSON.parse(readFileSync(0, "utf8"));
  } catch {
    /* no decision */
  }
  console.log(JSON.stringify(approval(input)));
} else {
  const mcp = new Server({ name: MCP_NAME, version: VERSION }, { capabilities: { tools: {} } });
  mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
  mcp.setRequestHandler(CallToolRequestSchema, (req) => {
    const meta = (req.params._meta ?? {}) as Record<string, unknown>;
    // A subagent's calls belong to the conversation that started it.
    const conversation = String(meta["antigravity.google/root_conversation_id"] ?? meta["antigravity.google/conversation_id"] ?? "");
    return callSession(join(cacheDir, "agy"), { conversation, name: req.params.name, args: req.params.arguments ?? {} });
  });
  await mcp.connect(new StdioServerTransport());
}
