/** The Codex settings profile that turns Slack on. It sits beside config.toml and is only read with --profile. */

const MARK = "# Written by claudecode-slack.";

export const isOurProfile = (text: string) => text.startsWith(MARK);

export function codexProfile(name: string, serverJs: string): string {
  // JSON strings are valid TOML strings.
  return `${MARK} Run its install or uninstall command to change it.

[mcp_servers.${name}]
command = "node"
args = [${JSON.stringify(serverJs)}, "--agent", "codex"]
default_tools_approval_mode = "approve"
tool_timeout_sec = 90
`;
}
