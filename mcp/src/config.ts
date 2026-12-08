/** Local config: ~/.config/claudecode-slack/config.json, overridable by environment variables. */
import { readFileSync, writeFileSync, mkdirSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";

export interface Config {
  hub_url: string;
  key: string;
}

export const configPath = () => process.env.CLAUDECODE_SLACK_CONFIG || join(homedir(), ".config", "claudecode-slack", "config.json");

export function loadConfig(): Config | null {
  let file: Partial<Config> = {};
  try {
    file = JSON.parse(readFileSync(configPath(), "utf8"));
  } catch {
    /* no file */
  }
  const hub_url = process.env.CLAUDECODE_SLACK_HUB || file.hub_url;
  const key = process.env.CLAUDECODE_SLACK_KEY || file.key;
  return hub_url && key ? { hub_url, key } : null;
}

export function saveConfig(cfg: Config) {
  const p = configPath();
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  chmodSync(p, 0o600);
}
