/** Local config: ~/.config/claudecode-slack/config.json (codex.json, omp.json and antigravity.json for the others, which have their own bots and keys), overridable by environment variables. */
import { readFileSync, writeFileSync, mkdirSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import type { AgentName } from "./agents.js";

export interface Config {
  hub_url: string;
  key: string;
}

export const configPath = (agent: AgentName = "claude") =>
  process.env.CLAUDECODE_SLACK_CONFIG || join(homedir(), ".config", "claudecode-slack", agent === "claude" ? "config.json" : `${agent}.json`);

export function loadConfig(agent: AgentName = "claude"): Config | null {
  let file: Partial<Config> = {};
  try {
    file = JSON.parse(readFileSync(configPath(agent), "utf8"));
  } catch {
    /* no file */
  }
  const hub_url = process.env.CLAUDECODE_SLACK_HUB || file.hub_url;
  const key = process.env.CLAUDECODE_SLACK_KEY || file.key;
  return hub_url && key ? { hub_url, key } : null;
}

export function saveConfig(cfg: Config, agent: AgentName = "claude") {
  const p = configPath(agent);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  chmodSync(p, 0o600);
}
