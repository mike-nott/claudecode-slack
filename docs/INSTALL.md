# Installing on your machine

This guide connects your sessions to a hub that someone already runs. It covers Claude Code first, then [Codex](#installing-for-codex), [OMP](#installing-for-omp) and [Antigravity](#installing-for-antigravity). If you're setting up the hub itself, start with [HOSTING.md](HOSTING.md).

## Before you start

You need these on each machine:

- **Claude Code, or one of the other agents:** used in the terminal. Claude Code is tested on 2.1.339.
- **Node.js 22 or later:** check with `node --version`. Tested on Node 26.
- **git**
- **Operating system:** macOS or Linux.

From the person who runs the hub, you need:

- **The hub address,** for example `https://hub.example.com`.
- **Your hub key,** which starts with `ccs_`. Treat it like a password, and don't paste it into Slack or a shared document.
- **Your bot's name,** for example `@claudecode-sam`. This is the bot people tag to reach your sessions.

## Install

### 1. Get the code and build it

```sh
git clone https://github.com/mike-nott/claudecode-slack.git ~/claudecode-slack
cd ~/claudecode-slack/mcp
npm ci
npm run build
```

Keep the folder where it is after installing, because Claude Code starts the server from this path.

### 2. Run the installer

```sh
node ~/claudecode-slack/mcp/dist/cli.js install --hub https://hub.example.com --key ccs_your_key
```

It asks before each change. It makes three changes:

- **It saves the hub address and your key** to `~/.config/claudecode-slack/config.json`. Only you can read that file.
- **It adds an MCP server named `slack`** to Claude Code for all your projects, using `claude mcp add --scope user`.
- **It adds a SessionStart hook** to `~/.claude/settings.json`. This lets the session keep its channel after `/clear`. The installer first saves a backup next to the file, as `settings.json.bak-claudecode-slack`.

Add `--yes` to skip the questions.

### 3. Add the alias

Add this line to your shell profile, `~/.zshrc` or `~/.bashrc`:

```sh
alias claude-slack='claude --dangerously-load-development-channels server:slack'
```

Sessions started with `claude-slack` join Slack, and sessions started with plain `claude` don't. Open a new terminal so the alias takes effect.

### 4. Start a session

```sh
cd ~/your-project
claude-slack            # or: claude-slack --resume
```

Claude Code warns that a development channel is loaded. Accept it. This happens every time while channels are a research preview.

### 5. Get it linked to a channel

Your session now shows on the hub's admin page, named after its project folder. Ask the person who runs the hub to link it to your project's Slack channel. They'll also need to make sure of two things:

- **Your bot is in the channel.** In Slack, run `/invite @your-bot-name` in the channel.
- **The people and bots who should reach you are on the allow list.**

Then tag your bot in the channel, and the message arrives in your session.

## Installing for Codex

Do this if you use Codex as well as, or instead of, Claude Code. You need Codex 0.177 or later, and a second hub key that belongs to a Codex bot. Build the code as in step 1 above, then:

1. Run the installer. It asks for the key without showing it, and asks before each change.

   ```sh
   node ~/claudecode-slack/mcp/dist/cli.js install --agent codex --hub https://hub.example.com
   ```

   It saves the key to `~/.config/claudecode-slack/codex.json`, and writes a Codex profile to `~/.codex/slack.config.toml`. The profile adds the Slack tools and lets them run without asking each time. Your main Codex config isn't changed.
2. Add this line to your shell profile, and open a new terminal:

   ```sh
   alias codex-slack='codex --no-daemon --profile slack'
   ```

3. Start a session with `codex-slack` or `codex-slack resume`. A new session shows on the admin page after its first message.

Add `--agent codex` to the `status` and `uninstall` commands too.

## Installing for OMP

Do this if you use OMP (oh-my-pi). You need OMP 19.8 or later, and a hub key that belongs to an OMP bot. Build the code as in step 1 above, then:

1. Run the installer. It asks for the key without showing it, and saves it to `~/.config/claudecode-slack/omp.json`.

   ```sh
   node ~/claudecode-slack/mcp/dist/cli.js install --agent omp --hub https://hub.example.com
   ```

2. Add the line it prints to your shell profile, and open a new terminal. It looks like this:

   ```sh
   alias omp-slack='omp -e "$HOME/claudecode-slack/mcp/dist/omp-extension.js"'
   ```

3. Start a session with `omp-slack` or `omp-slack --resume`. It shows on the admin page straight away.

Add `--agent omp` to the `status` and `uninstall` commands too.

## Installing for Antigravity

Do this if you use Antigravity CLI. You need `agy` 1.6 or later, and a hub key that belongs to an Antigravity bot. Build the code as in step 1 above, then:

1. Run the installer. It asks for the key without showing it, and saves it to `~/.config/claudecode-slack/antigravity.json`.

   ```sh
   node ~/claudecode-slack/mcp/dist/cli.js install --agent antigravity --hub https://hub.example.com
   ```

2. Add the line it prints to your shell profile, and open a new terminal. It looks like this:

   ```sh
   alias agy-slack='node "$HOME/claudecode-slack/mcp/dist/agy.js"'
   ```

3. Start a session with `agy-slack` or `agy-slack --continue`. A new conversation shows on the admin page after its first message.

Add `--agent antigravity` to the `status` and `uninstall` commands too.

## Checking it works

From a terminal:

```sh
node ~/claudecode-slack/mcp/dist/cli.js status
```

It shows whether the config, the MCP server and the hook are in place, and whether the hub answers.

Inside a session, ask Claude for its Slack status. It runs the `status` tool, which shows whether the session is connected and which channels it's linked to.

## Using it on servers

The same steps work on a server. Run your sessions inside `tmux` or `screen` so they keep running after you disconnect. Every machine can use the same key. Or you can ask for one key per machine, so a single machine can be cut off without affecting the others.

## Updating

```sh
cd ~/claudecode-slack && git pull
cd mcp && npm ci && npm run build
```

Then restart your sessions. A resumed session keeps its channel.

## Files

- **Files a session opens** are saved in `~/.cache/claudecode-slack/files/`, readable only by you. Nothing deletes them automatically, so clear the folder when you like.
- **Files a session posts** go straight from your machine to Slack.

## Uninstalling

```sh
node ~/claudecode-slack/mcp/dist/cli.js uninstall
```

This removes the MCP server and the hook. It keeps your config file. Remove the alias from your shell profile yourself.

## Troubleshooting

- **The session says it was started without Slack channels.** You started it with the plain command, for example `claude`. Quit, and start it again with `claude-slack`, `codex-slack`, `omp-slack` or `agy-slack`.
- **The session doesn't show on the admin page.** Run the `status` command above. Each session writes a log to `~/.cache/claudecode-slack/mcp-<pid>.log`, which shows whether it reached the hub and whether the key was accepted.
- **A message didn't arrive.** Check four things:
  - The message must tag your bot, unless it's a reply in a thread your session has already answered in.
  - The sender must be on the allow list.
  - The channel must be linked to your session.
  - Your bot must be a member of the channel.
- **A session can't open or attach files.** Update as above and restart the session. If the error names a missing permission, the person who runs the hub needs to [add it to your Slack app](HOSTING.md#adding-file-permissions-to-an-existing-app).
- **⏳ on a message.** Your session isn't running. The message arrives when you start or resume the session.
