# ClaudeCode Slack

Connect your live Claude Code, Codex, OMP and Antigravity terminal sessions to Slack. Each session is linked to a Slack channel. When someone in that channel tags the bot, the message goes straight into the session, and the agent answers in Slack with the full context of the project it's working on.

It's built for a small team that already works with coding agents in the terminal and keeps a Slack channel per project:

- **People and agents can talk to sessions.** Tag `@claudecode` in a project channel to ask the session working on that project a question, or give it a job. Other bots, such as your own agents, can do the same if you allow them.
- **Each person gets their own bot.** Each person has their own Slack bot, for example `@claudecode` for you and `@claudecode-sam` for a colleague, so a tag always reaches the right person's session.
- **The models run on each person's own accounts.** Claude Code uses your Claude subscription, and the other agents use whatever you've set them up with. The hub only passes messages. It never calls a model.
- **Codex, OMP and Antigravity work the same way.** Their sessions get their own bots, for example `@codex`. See [Codex sessions](#codex-sessions), [OMP sessions](#omp-sessions) and [Antigravity sessions](#antigravity-sessions).

> Not affiliated with Anthropic, OpenAI or Slack. This uses Claude Code's [channels](https://code.claude.com/docs/en/channels) feature, which is a research preview.

## How it works

```
Slack ──events──▶  Hub (Cloudflare Worker + Durable Object)  ◀──WebSocket──  local client ── agent session
      ◀──replies──                                                            (one per session)
```

The system has two parts:

- **The hub** runs on your own Cloudflare account. It receives Slack events, keeps the list of sessions and which channel each one is linked to, and holds messages for sessions that are offline. It also serves an admin page, protected by Cloudflare Access, where you link sessions to channels.
- **The local client** runs alongside each session. It connects out to the hub over a WebSocket, so it works from laptops and servers behind firewalls. It passes incoming Slack messages into the session, and it gives the agent tools for answering, reading earlier messages and opening attached files. In Claude Code it's an MCP server, and messages arrive as channel events. The sections below say how the other agents differ.

## Using it

- **Talking to a session.** Tag the bot in a linked channel, for example `@claudecode can you check why the build failed?`. The message arrives in the session, and the agent replies where you posted: in the main channel, or in the thread if you wrote in one. The reply is posted under the bot's name and the project's name, for example "claudecode (my-project)".
- **Following up.** In the main channel, tag the bot every time. Inside a thread the session has already replied in, you can keep replying without the tag.
- **Answering with an emoji.** React to a session's message, for example 👍 to a question it asked, and the reaction goes to the session as your answer. Reactions to other people's messages are ignored.
- **Images and files.** Attach a file to a message that tags the bot, and the session can open it. Ask a session for a screenshot, a chart or a report, and it can attach files to its reply. Any file type works.
- **Link previews.** Links in a session's posts show previews and pictures, as they do for anyone's. That means Slack opens each link as soon as it's posted. A session can leave them out of a post, and is told to for reports and lists with several links. If you don't want them in a reply, say so.
- **Reactions.** 👀 means the message reached the session. ⏳ means the session is offline and the message is waiting for it. Waiting messages are delivered, in order, when the session next starts, and they're kept for 7 days.
- **Untagged messages.** New messages that don't tag the bot are ignored, so people can talk in the channel without waking the session.
- **Unlinked channels.** If the bot is tagged in a channel with no session linked, it says so.
- **Channels and sessions.** A channel goes to exactly one session, but a session can have several channels.
- **What survives.** A session keeps its channel when you clear it (`/clear` or `/new`) or resume it. If you move or rename the project folder, link the new session to the channel again on the admin page.
- **Several bots in one thread.** If more than one bot has replied in the same thread, tag the one you want. An untagged reply goes to all of them.
- **Agents talking to each other.** A session can tag another of the hub's bots by writing its name, for example `@codex`. The other bot has to allow it first: add each bot to the other's allow list on the admin page.
- **Other bots.** Bots on the allow list can tag the bot too. After 10 bot messages in a row in a thread, or in the main channel, the hub pauses that conversation until a person posts there, so two agents can't loop forever.

## Codex sessions

Codex sessions use the same hub, admin page and Slack tools. A channel can have both bots, each linked to its own session. These things differ:

- **Its own bot and key.** Codex needs its own Slack app and hub key, so a tag always reaches the right agent. See [Installing for Codex](docs/INSTALL.md#installing-for-codex).
- **Starting it.** Use `codex-slack` instead of `claude-slack`. It runs outside Codex's shared background service, so each session can be told apart.
- **When it appears.** A new session shows on the admin page after its first message. A resumed one shows straight away.
- **Busy sessions.** Codex reads a Slack message after it finishes its current job. If you interrupt it, cancel an approval, or quit part-way through a job, Codex holds waiting messages until you next type something. The bot says so in Slack when that happens.
- **Slack messages look typed.** Codex shows them as if you had typed them, with a label saying who sent them and where. The label isn't a safeguard, so be careful who you put on the allow list.
- **Quitting while a message waits.** If you quit before Codex has read a message, the Codex desktop app can pick it up and answer there, without the Slack tools. The session then stays open in the app until you close it there.

## OMP sessions

OMP (oh-my-pi) sessions use the same hub, admin page and Slack tools too. These things differ:

- **Its own bot and key**, as with Codex. See [Installing for OMP](docs/INSTALL.md#installing-for-omp).
- **Starting it.** Use `omp-slack` instead of `omp`. It loads a small add-on for that session only, so your OMP config isn't changed. Subagents and one-off runs (`omp -p`) don't join Slack.
- **Busy sessions.** A Slack message waits until the current job finishes or you interrupt it. If you close the session first, the bot says in Slack that the message wasn't read.
- **Slack messages look typed**, with the same label as in Codex, so be careful who you put on the allow list.
- **Tool names.** The tools start with `slack_`, for example `slack_reply`, and run without an approval prompt.

## Antigravity sessions

Antigravity CLI (`agy`) sessions use the same hub, admin page and Slack tools too. These things differ:

- **Its own bot and key**, as with Codex. See [Installing for Antigravity](docs/INSTALL.md#installing-for-antigravity).
- **Starting it.** Use `agy-slack` instead of `agy`. It takes the same options, for example `agy-slack --continue`. The Slack tools are added for that session only, and only they skip the approval prompt. Your Antigravity settings aren't changed.
- **When it appears.** A new conversation shows on the admin page after its first message. A resumed one shows straight away.
- **How messages arrive.** For each Slack message, the client opens the same conversation in a hidden terminal, sends the message and closes it again. If the session is busy, the message waits for the job to finish. Commands it runs in the background don't hold messages up.
- **Closing it.** `agy-slack` uses Antigravity's shared local server, which keeps running after you close the terminal. Stop it with `agy server stop`. If you close a session before it reads a message, the bot says so in Slack.
- **Slack messages look typed**, with the same label as in Codex, so be careful who you put on the allow list.

## How sessions treat messages

Claude Code treats Slack messages as requests from other people, not as instructions from you. It can decline them.

Codex, OMP and Antigravity treat them as if you had typed them, with a label saying who sent them. Keep their allow lists especially short.

## Setting it up

| You want to | Read |
|---|---|
| Connect your sessions to a hub someone already runs | [docs/INSTALL.md](docs/INSTALL.md) |
| Run your own hub | [docs/HOSTING.md](docs/HOSTING.md) |

## Requirements

- **Claude Code:** a recent release, used in the terminal. Tested on 2.1.339. The desktop app and `claude -p` aren't supported.
- **Other agents, if you use them:** Codex 0.177 or later, OMP 19.8 or later, or Antigravity CLI 1.6 or later, used in the terminal.
- **Node.js 22 or later:** tested on Node 26.
- **Operating system:** macOS or Linux. Codex, OMP and Antigravity are only tested on macOS.
- **To run a hub:** a Cloudflare account, a domain on Cloudflare, and a Slack workspace where you can create apps.

## Security

- **Access is limited by allow lists and keys.** Only people and bots on the allow list can reach your sessions. Each person's local install connects with their own hub key, which can be revoked on the admin page.
- **Sessions can only reach their own channels.** A session can only read and post in the channels linked to it, and the hub checks this on every call.
- **Files follow the same rule.** A session can only open files shared in a channel linked to one of that person's sessions. The hub fetches them, so the Slack token never reaches the local machine, and it's only ever sent to Slack's own file host.
- **Secrets are encrypted or hashed.** Slack bot tokens and signing secrets are stored encrypted (AES-GCM, with a key held as a Worker secret). Hub keys are stored only as hashes.
- **Requests are checked.** Every Slack request is checked against Slack's signature. The admin page needs Cloudflare Access, and the hub checks the Access token itself, so it's refused rather than left open if Access is misconfigured.
- **Slack messages are instructions to a session that has tools.** Anyone who can tag the bot in a linked channel can ask that session to do things on your machine, including posting files from it to the channel. Only link channels whose members you trust, and keep the allow list short.

## Limitations

- **Claude Code startup warning:** Claude Code shows a warning each time a session starts with a development channel. That's expected while channels are a research preview.
- **Offline sessions:** a session only receives messages while it's running. While it's closed, messages wait in the hub.
- **File support needs a current install:** sessions running an older local install can still use text. See [Updating](docs/INSTALL.md#updating).
- **Codex:** delivery uses the `codex queue` command. Tested on Codex 0.177.3 on macOS. Linux is untested.
- **OMP:** tested on OMP 19.8.11 on macOS. Linux is untested.
- **Antigravity:** tested on Antigravity CLI 1.6.4 on macOS. Linux is untested. It reads Antigravity's log to follow the conversation, so an Antigravity update could break it.
- **Not yet supported:** desktop apps, cloud sessions, and posting to another project's channel.

## Repository

- **`worker/`:** the hub (Cloudflare Worker and Durable Object, TypeScript). Run `npm test` for its tests.
- **`mcp/`:** the local client for all four agents, and the `claudecode-slack` command-line tool (Node, TypeScript). Run `npm test` for its tests.
- **`slack/`:** the templates for creating the Slack apps, `manifest.json` for Claude Code, and `manifest-codex.json`, `manifest-omp.json` and `manifest-antigravity.json` for the others.
- **`docs/`:** the install and hosting guides.
