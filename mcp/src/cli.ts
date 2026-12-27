#!/usr/bin/env node
/**
 * claudecode-slack CLI.
 *   install --hub <url> --key <key> [--yes]   set up this machine
 *   uninstall [--yes]                         remove the MCP and hook (keeps config)
 *   status                                    show config and check the hub answers
 *   Add --agent codex, omp or antigravity to any of these for that agent instead of Claude Code.
 *   hook                                      SessionStart hook (called by Claude Code)
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync, copyFileSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline/promises";
import type { AgentName } from "./agents.js";
import { loadConfig, saveConfig, configPath } from "./config.js";
import { findClaudePid, writeHookRecord } from "./identity.js";
import { codexProfile, isOurProfile } from "./codex-profile.js";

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
const wanted = flag("agent") ?? "claude";
if (wanted !== "claude" && wanted !== "codex" && wanted !== "omp" && wanted !== "antigravity") {
  console.error(`Unknown agent "${wanted}". Use claude, codex, omp or antigravity.`);
  process.exit(1);
}
const agent: AgentName = wanted;
const profilePath = join(process.env.CODEX_HOME || join(homedir(), ".codex"), `${MCP_NAME}.config.toml`);
const OMP_ALIAS = `alias omp-slack='omp -e "${resolve(here, "omp-extension.js")}"'`;
const AGY_ALIAS = `alias agy-slack='node "${resolve(here, "agy.js")}"'`;
const CODEX_ALIAS = `alias codex-slack='codex --no-daemon --profile ${MCP_NAME}'`;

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

/** Asks for a key without showing it, so it stays out of the shell history. */
async function askKey(): Promise<string | undefined> {
  if (!process.stdin.isTTY) return undefined;
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  process.stdout.write("Paste your hub key (it won't be shown), then press Enter: ");
  (rl as any)._writeToOutput = () => {};
  const key = (await rl.question("")).trim();
  rl.close();
  process.stdout.write("\n");
  return key || undefined;
}

async function install() {
  const saved = loadConfig(agent);
  // Every agent on this machine uses the same hub, but each has its own key.
  const hub_url = flag("hub") ?? saved?.hub_url ?? loadConfig()?.hub_url;
  const key = flag("key") ?? saved?.key ?? (hub_url ? await askKey() : undefined);
  if (!hub_url || !key) {
    console.error("Usage: claudecode-slack install --hub https://your-hub.example.com --key ccs_... [--agent codex|omp|antigravity]");
    process.exit(1);
  }
  if (!key.startsWith("ccs_")) {
    console.error("That isn't a hub key. Hub keys start with ccs_.");
    process.exit(1);
  }

  console.log(`1. Save hub address and key to ${configPath(agent)} (readable only by you).`);
  if (await confirm("   Go ahead?")) saveConfig({ hub_url: hub_url.replace(/\/$/, ""), key }, agent);
  if (agent === "codex") return installCodex();
  if (agent === "antigravity") {
    console.log(`2. Add this line to your shell profile (e.g. ~/.zshrc). Your Antigravity settings aren't changed, and plain "agy" stays off Slack:\n\n   ${AGY_ALIAS}\n`);
    console.log("Then open a new terminal and run `agy-slack` or `agy-slack --continue`. A new conversation appears on the hub's admin page after its first message.");
    return;
  }
  if (agent === "omp") {
    console.log(`2. Add this line to your shell profile (e.g. ~/.zshrc). Your OMP config isn't changed, and plain "omp" stays off Slack:\n\n   ${OMP_ALIAS}\n`);
    console.log("Then open a new terminal and run `omp-slack` or `omp-slack --resume`. It will appear on the hub's admin page.");
    return;
  }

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

async function installCodex() {
  console.log(`2. Write a Codex profile to ${profilePath}. It adds the Slack tools, and lets them run without asking each time.\n   Your main Codex config isn't changed, and plain "codex" stays off Slack.`);
  const current = existsSync(profilePath) ? readFileSync(profilePath, "utf8") : undefined;
  if (current !== undefined && !isOurProfile(current)) {
    console.error(`   You already have a Codex profile called "${MCP_NAME}", so nothing was changed. Rename it and run this again.`);
    process.exit(1);
  }
  if (await confirm("   Go ahead?")) writeFileSync(profilePath, codexProfile(MCP_NAME, serverJs), { mode: 0o600 });
  console.log(`3. Add this line to your shell profile (e.g. ~/.zshrc):\n\n   ${CODEX_ALIAS}\n`);
  console.log("Then open a new terminal and run `codex-slack` or `codex-slack resume`. A new session appears on the hub's admin page after its first message.");
}

async function uninstallCodex() {
  if (existsSync(profilePath) && isOurProfile(readFileSync(profilePath, "utf8")) && (await confirm(`Remove the Codex profile ${profilePath}?`))) unlinkSync(profilePath);
  console.log(`Remove the alias from your shell profile by hand:\n   ${CODEX_ALIAS}\nConfig kept at ${configPath(agent)}.`);
}

async function uninstall() {
  if (agent === "codex") return uninstallCodex();
  if (agent === "omp" || agent === "antigravity") {
    console.log(`Remove the alias from your shell profile by hand:\n   ${agent === "omp" ? OMP_ALIAS : AGY_ALIAS}\nConfig kept at ${configPath(agent)}.`);
    return;
  }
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
  const cfg = loadConfig(agent);
  console.log(`config: ${cfg ? `${configPath(agent)} (hub ${cfg.hub_url}, key …${cfg.key.slice(-4)})` : "missing"}`);
  if (agent === "codex") {
    console.log(`profile: ${existsSync(profilePath) ? profilePath : "missing"}`);
  } else if (agent === "claude") {
    console.log(`mcp:    ${mcpInstalled() ? "registered" : "not registered"}`);
    console.log(`hook:   ${hookInstalled(readSettings()) ? "installed" : "missing"}`);
  }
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
  console.log("Usage: claudecode-slack <install|uninstall|status> [--hub URL] [--key KEY] [--agent codex|omp|antigravity] [--yes]");
  process.exit(argv[0] ? 1 : 0);
}
await cmd();
