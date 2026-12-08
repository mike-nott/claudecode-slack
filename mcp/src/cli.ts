#!/usr/bin/env node
/**
 * claudecode-slack CLI.
 *   install --hub <url> --key <key> [--yes]   set up this machine
 *   uninstall [--yes]                         remove the MCP and hook (keeps config)
 *   status                                    show config and check the hub answers
 *   hook                                      SessionStart hook (called by Claude Code)
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync, copyFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline/promises";
import { loadConfig, saveConfig, configPath } from "./config.js";
import { findClaudePid, writeHookRecord } from "./identity.js";

const MCP_NAME = "slack";
const here = dirname(fileURLToPath(import.meta.url));
const serverJs = resolve(here, "server.js");
const cliJs = resolve(here, "cli.js");
const hookCommand = `node ${cliJs} hook`;
const settingsPath = join(homedir(), ".claude", "settings.json");
const ALIAS = `alias claude-slack='claude --dangerously-load-development-channels server:${MCP_NAME}'`;

const argv = process.argv.slice(2);
const flag = (name: string) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const yes = argv.includes("--yes");

async function confirm(question: string): Promise<boolean> {
  if (yes) return true;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(`${question} [y/N] `);
  rl.close();
  return /^y(es)?$/i.test(answer.trim());
}

function readSettings(): any {
  return existsSync(settingsPath) ? JSON.parse(readFileSync(settingsPath, "utf8")) : {};
}

function hookInstalled(settings: any): boolean {
  return (settings.hooks?.SessionStart ?? []).some((g: any) => (g.hooks ?? []).some((h: any) => h.command === hookCommand));
}

function mcpInstalled(): boolean {
  try {
    execFileSync("claude", ["mcp", "get", MCP_NAME], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

async function install() {
  const hub_url = flag("hub") ?? loadConfig()?.hub_url;
  const key = flag("key") ?? loadConfig()?.key;
  if (!hub_url || !key) {
    console.error("Usage: claudecode-slack install --hub https://your-hub.example.com --key ccs_...");
    process.exit(1);
  }

  console.log(`1. Save hub address and key to ${configPath()} (readable only by you).`);
  if (await confirm("   Go ahead?")) saveConfig({ hub_url: hub_url.replace(/\/$/, ""), key });

  if (mcpInstalled()) {
    console.log(`2. MCP server "${MCP_NAME}" is already registered. Leaving it.`);
  } else {
    console.log(`2. Register the MCP server for all your projects:\n   claude mcp add --scope user ${MCP_NAME} -- node ${serverJs}`);
    if (await confirm("   Go ahead?")) {
      execFileSync("claude", ["mcp", "add", "--scope", "user", MCP_NAME, "--", "node", serverJs], { stdio: "inherit" });
    }
  }

  const settings = readSettings();
  if (hookInstalled(settings)) {
    console.log("3. SessionStart hook already present. Leaving it.");
  } else {
    console.log(`3. Add a SessionStart hook to ${settingsPath} so the MCP can follow /clear:\n   ${hookCommand}`);
    if (await confirm("   Go ahead? (a backup is saved next to it first)")) {
      if (existsSync(settingsPath)) copyFileSync(settingsPath, `${settingsPath}.bak-claudecode-slack`);
      settings.hooks ??= {};
      settings.hooks.SessionStart ??= [];
      settings.hooks.SessionStart.push({ hooks: [{ type: "command", command: hookCommand }] });
      writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n");
    }
  }

  console.log(`4. Add this line to your shell profile (e.g. ~/.zshrc) so "claude-slack" starts a session that joins Slack (plain "claude" stays off Slack):\n\n   ${ALIAS}\n`);
  console.log("Then open a new terminal and run `claude-slack` or `claude-slack --resume`. It will appear on the hub's admin page.");
}

async function uninstall() {
  if (mcpInstalled() && (await confirm(`Remove the "${MCP_NAME}" MCP server?`))) {
    execFileSync("claude", ["mcp", "remove", "--scope", "user", MCP_NAME], { stdio: "inherit" });
  }
  const settings = readSettings();
  if (hookInstalled(settings) && (await confirm(`Remove the SessionStart hook from ${settingsPath}?`))) {
    copyFileSync(settingsPath, `${settingsPath}.bak-claudecode-slack`);
    for (const g of settings.hooks.SessionStart) g.hooks = (g.hooks ?? []).filter((h: any) => h.command !== hookCommand);
    settings.hooks.SessionStart = settings.hooks.SessionStart.filter((g: any) => g.hooks.length);
    writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n");
  }
  console.log(`Remove the alias from your shell profile by hand:\n   ${ALIAS}\nConfig kept at ${configPath()}.`);
}

async function status() {
  const cfg = loadConfig();
  console.log(`config: ${cfg ? `${configPath()} (hub ${cfg.hub_url}, key …${cfg.key.slice(-4)})` : "missing"}`);
  console.log(`mcp:    ${mcpInstalled() ? "registered" : "not registered"}`);
  console.log(`hook:   ${hookInstalled(readSettings()) ? "installed" : "missing"}`);
  if (cfg) {
    try {
      // /ws answers 426 (upgrade required) to a plain request, without needing the admin login.
      const res = await fetch(cfg.hub_url + "/ws", { redirect: "manual" });
      console.log(`hub:    ${res.status === 426 ? "reachable" : `unexpected answer (HTTP ${res.status})`}`);
    } catch (e) {
      console.log(`hub:    unreachable (${e instanceof Error ? e.message : e})`);
    }
  }
}

/** SessionStart hook: record the session id under the owning claude pid. */
async function hook() {
  let input: any = {};
  try {
    input = JSON.parse(readFileSync(0, "utf8") || "{}");
  } catch {
    /* ignore */
  }
  const claudePid = findClaudePid();
  if (claudePid && input.session_id) {
    writeHookRecord({ session_id: input.session_id, source: input.source, cwd: input.cwd, claude_pid: claudePid, at: new Date().toISOString() });
  }
}

const commands: Record<string, () => Promise<void>> = { install, uninstall, status, hook };
const cmd = commands[argv[0] ?? ""];
if (!cmd) {
  console.log("Usage: claudecode-slack <install|uninstall|status> [--hub URL] [--key KEY] [--yes]");
  process.exit(argv[0] ? 1 : 0);
}
await cmd();
