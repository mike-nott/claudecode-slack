# ClaudeCode Slack

Connect your live Claude Code terminal sessions to Slack. Each session is linked to a Slack channel. When someone in that channel tags the bot, the message goes straight into the session, and Claude answers in the thread with the full context of the project it's working on.

It's built for a small team that already works with Claude Code in the terminal and keeps a Slack channel per project:

- **People and agents can talk to sessions.** Tag `@claudecode` in a project channel to ask the session working on that project a question, or give it a job. Other bots, such as your own agents, can do the same if you allow them.
- **Each person gets their own bot.** Each person has their own Slack bot, for example `@claudecode` for you and `@claudecode-sam` for a colleague, so a tag always reaches the right person's session.
- **The models run on each person's own Claude subscription.** The hub only passes messages. It never calls the Anthropic API.

> Not affiliated with Anthropic or Slack. This uses Claude Code's [channels](https://code.claude.com/docs/en/channels) feature, which is a research preview.

## How it works

```
Slack ──events──▶  Hub (Cloudflare Worker + Durable Object)  ◀──WebSocket──  local MCP server ── Claude Code session
      ◀──replies──                                                            (one per session)
```

The system has two parts:

- **The hub** runs on your own Cloudflare account. It receives Slack events, keeps the list of sessions and which channel each one is linked to, and holds messages for sessions that are offline. It also serves an admin page, protected by Cloudflare Access, where you link sessions to channels.
- **The local MCP server** runs inside each Claude Code session. It connects out to the hub over a WebSocket, so it works from laptops and servers behind firewalls. It pushes incoming Slack messages into the session as channel events, and it gives Claude tools for answering, reading earlier messages and opening attached files.

## Using it

- **Talking to a session.** Tag the bot in a linked channel, for example `@claudecode can you check why the build failed?`. The message arrives in the session, and Claude replies where you posted: in the main channel, or in the thread if you wrote in one. The reply is posted under the bot's name and the project's name, for example "claudecode (my-project)".
- **Following up.** In the main channel, tag the bot every time. Inside a thread the session has already replied in, you can keep replying without the tag.
- **Answering with an emoji.** React to a session's message, for example 👍 to a question it asked, and the reaction goes to the session as your answer. Reactions to other people's messages are ignored.
- **Images and files.** Attach a file to a message that tags the bot, and the session can open it. Ask a session for a screenshot, a chart or a report, and it can attach files to its reply. Any file type works.
- **Link previews.** Links in a session's posts show previews and pictures, as they do for anyone's. That means Slack opens each link as soon as it's posted.
- **Reactions.** 👀 means the message reached the session. ⏳ means the session is offline and the message is waiting for it. Waiting messages are delivered, in order, when the session next starts, and they're kept for 7 days.
- **Untagged messages.** New messages that don't tag the bot are ignored, so people can talk in the channel without waking the session.
- **Unlinked channels.** If the bot is tagged in a channel with no session linked, it says so.
- **Channels and sessions.** A channel goes to exactly one session, but a session can have several channels.
- **What survives.** A session keeps its channel through `/clear` and `claude --resume`. If you move or rename the project folder, link the new session to the channel again on the admin page.
- **Other bots.** Bots on the allow list can tag the bot too. After 10 bot messages in a row in a thread, or in the main channel, the hub pauses that conversation until a person posts there, so two agents can't loop forever.

Claude treats Slack messages as requests from other people, not as instructions from you. It can decline them.

## Setting it up

| You want to | Read |
|---|---|
| Connect your sessions to a hub someone already runs | [docs/INSTALL.md](docs/INSTALL.md) |
| Run your own hub | [docs/HOSTING.md](docs/HOSTING.md) |

## Requirements

- **Claude Code:** a recent release, used in the terminal. Tested on 2.1.339. The desktop app and `claude -p` aren't supported.
- **Node.js 22 or later:** tested on Node 26.
- **Operating system:** macOS or Linux.
- **To run a hub:** a Cloudflare account, a domain on Cloudflare, and a Slack workspace where you can create apps.

## Security

- **Access is limited by allow lists and keys.** Only people and bots on the allow list can reach your sessions. Each person's local install connects with their own hub key, which can be revoked on the admin page.
- **Sessions can only reach their own channels.** A session can only read and post in the channels linked to it, and the hub checks this on every call.
- **Files follow the same rule.** A session can only open files shared in a channel linked to one of that person's sessions. The hub fetches them, so the Slack token never reaches the local machine, and it's only ever sent to Slack's own file host.
- **Secrets are encrypted or hashed.** Slack bot tokens and signing secrets are stored encrypted (AES-GCM, with a key held as a Worker secret). Hub keys are stored only as hashes.
- **Requests are checked.** Every Slack request is checked against Slack's signature. The admin page needs Cloudflare Access, and the hub checks the Access token itself, so it's refused rather than left open if Access is misconfigured.
- **Slack messages are instructions to a session that has tools.** Anyone who can tag the bot in a linked channel can ask that session to do things on your machine, including posting files from it to the channel. Only link channels whose members you trust, and keep the allow list short.

## Limitations

- **Startup warning:** Claude Code shows a warning each time a session starts with a development channel. That's expected while channels are a research preview.
- **Offline sessions:** a session only receives messages while it's running. While it's closed, messages wait in the hub.
- **File support needs a current install:** sessions running an older local install can still use text. See [Updating](docs/INSTALL.md#updating).
- **Not yet supported:** the Claude Desktop app, and posting to another project's channel.

## Repository

- **`worker/`:** the hub (Cloudflare Worker and Durable Object, TypeScript). Run `npm test` for its tests.
- **`mcp/`:** the local MCP server and the `claudecode-slack` command-line tool (Node, TypeScript). Run `npm test` for its tests.
- **`slack/manifest.json`:** the template for creating the Slack app.
- **`docs/`:** the install and hosting guides.
