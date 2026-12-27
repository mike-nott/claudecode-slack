# Running a hub

The hub is a Cloudflare Worker with one Durable Object. A single hub serves everyone on your team: one Slack app per person, and any number of sessions per person.

## What you need

- **A Cloudflare account,** with a domain on it, for example `hub.example.com`. The admin page needs Cloudflare Access, and that's simplest on your own domain.
- **A Slack workspace** where you can create and install apps.
- **On your own machine:** Node.js 22 or later, and git.

The Workers Free plan is enough for a small team. Durable Objects with SQLite storage are included in it.

## 1. Deploy the Worker

```sh
git clone https://github.com/mike-nott/claudecode-slack.git
cd claudecode-slack/worker
npm ci
cp wrangler.jsonc wrangler.local.jsonc
```

Edit `wrangler.local.jsonc`, which git ignores:

```jsonc
"workers_dev": false,
"routes": [{ "pattern": "hub.example.com", "custom_domain": true }],
"vars": {
  "ACCESS_TEAM_DOMAIN": "yourteam.cloudflareaccess.com",
  "ACCESS_AUD": ""            // filled in at step 2
}
```

Optional: if you run other admin pages behind the same Access login, set `SIBLING_ADMINS` to comma-separated `Name=URL` pairs (for example `"ClaudeCode=https://hub.example.com/,Other=https://hub.example.com/other/"`). The admin page then shows a tab for each one, and the current page is marked. Leave it empty for no tabs.

Deploy the Worker, then set the key that encrypts Slack secrets:

```sh
npx wrangler login
npx wrangler deploy -c wrangler.local.jsonc
openssl rand -base64 32 | npx wrangler secret put ENCRYPTION_KEY -c wrangler.local.jsonc
```

Cloudflare creates the DNS record for the custom domain. The key isn't stored anywhere else. If you lose or change it, re-enter the Slack app details on the admin page.

## 2. Protect the admin page with Cloudflare Access

The admin page is served at the hub's root. It refuses every visitor until Access is set up. Two paths must stay outside Access, because machines call them:

- **`/slack/…`:** Slack's events, checked with Slack's signature.
- **`/ws`:** the sessions' connections and file downloads, checked with the hub key.

Do the following in the Cloudflare dashboard, under **Zero Trust → Access → Applications**:

1. **Add the main app.** Add a self-hosted application for `hub.example.com`. Give it a policy with the action **Allow** that includes the email addresses of the people who run the hub. If you have no login provider set up, Access emails a one-time code.
2. **Add a bypass for `/slack`.** Add a second self-hosted application for `hub.example.com` with the path `slack`. Give it a policy with the action **Bypass**, for **Everyone**.
3. **Add a bypass for `/ws`.** Add a third application, the same as the second but with the path `ws`.
4. **Copy the audience tag.** Open the main app's settings and copy its **Application Audience (AUD) Tag**. Put it in `ACCESS_AUD` in `wrangler.local.jsonc`.
5. **Check the team domain.** Your team domain is under **Zero Trust → Settings**. It must match `ACCESS_TEAM_DOMAIN`.

Then deploy again:

```sh
npx wrangler deploy -c wrangler.local.jsonc
```

Open `https://hub.example.com/`. You should get the Access login, and then the admin page.

## 3. Create your Slack app

1. Open [api.slack.com/apps](https://api.slack.com/apps?new_app=1). Choose **Create New App → From a manifest**, and pick your workspace.
2. Paste the contents of [`slack/manifest.json`](../slack/manifest.json). First replace `HUB_URL` with your hub's address and `SLUG` with the bot's name, for example `https://hub.example.com/slack/claudecode`. Change the `name` and `display_name` too if you want a different bot name.
3. Install the app to the workspace. Copy the **Bot User OAuth Token**, which starts with `xoxb-`. Then go to **Basic Information** and copy the **Signing Secret**.
4. On the admin page, under **Slack apps**, enter the slug (the same name as in the URL), the name to show, the token and the secret. Then click **Save app**.
5. Back in Slack, open **Event Subscriptions**. If the request URL isn't marked **Verified**, click **Retry**. Slack can only verify it after the hub has the signing secret.

The slug names the bot, not a person. Use the bot's own name, for example `claudecode` or `claudecode-sam`.

## 4. Add people

For each person who will connect sessions, do these on the admin page:

1. **Create their key.** Under **People and hub keys**, enter their name, pick their Slack app, and click **Create key**. The key is shown once. Send it to them privately, along with the hub address.
2. **Allow who can reach them.** Under **Who can message each app**, pick their app, and add each person and bot that may reach their sessions. Messages from anyone else are ignored.

Then point them at [INSTALL.md](INSTALL.md).

## 5. Link sessions to channels

1. In Slack, invite the bot to each project channel. Run `/invite @claudecode` in the channel.
2. Once a person starts a session with `claude-slack`, it appears on the admin page under **Sessions**. Pick its channel from the drop-down. The bot's channels are listed, and a channel can go to only one session.

The link stays with the session through `/clear` and `--resume`. A session that's no longer used can be removed with **Forget**.

## Adding a colleague

Each person gets their own Slack app, so tagging `@claudecode-sam` only ever reaches Sam's sessions.

1. **Create their bot.** Create another app from the manifest, named for example `claudecode-sam`, with the request URL `https://hub.example.com/slack/claudecode-sam`.
2. **Add it to the hub.** Install the app, and add it on the admin page with the slug `claudecode-sam`.
3. **Give them a key.** Create a key for them with that app, and fill in its allow list.
4. **Let them into the channels.** Invite their bot to the channels they work in. If they're not in your workspace, add them as a guest in those channels.

Only the people allowed by Access can open the admin page. So unless you add your colleague to the Access policy, you link their sessions to channels for them.

## Adding a bot for Codex, OMP or Antigravity

Codex, OMP and Antigravity sessions each need their own Slack app, so tagging `@codex` never reaches a Claude Code session. The steps below are for Codex. For OMP, use [`slack/manifest-omp.json`](../slack/manifest-omp.json) and the slug `omp`. For Antigravity, use [`slack/manifest-antigravity.json`](../slack/manifest-antigravity.json) and the slug `antigravity`.

1. **Create the app** from [`slack/manifest-codex.json`](../slack/manifest-codex.json), with the request URL `https://hub.example.com/slack/codex`.
2. **Add it to the hub** on the admin page with the slug `codex`.
3. **Create a key** with that app selected, and fill in the app's allow list. These agents treat Slack messages as if their user had typed them, so start with only that person.
4. **Invite the bot** to the channels where you want it.

Then follow [Installing for Codex](INSTALL.md#installing-for-codex), [Installing for OMP](INSTALL.md#installing-for-omp) or [Installing for Antigravity](INSTALL.md#installing-for-antigravity).

## Adding file permissions to an existing app

Apps made before file support need two more permissions. Text messages keep working without them.

1. Open the app at [api.slack.com/apps](https://api.slack.com/apps), and go to **OAuth & Permissions → Scopes → Bot Token Scopes**.
2. Add `files:read` and `files:write`.
3. Click **reinstall your app** in the notice at the top of the page, and approve it.
4. Compare the **Bot User OAuth Token** with the one you saved. If it changed, enter the new one on the hub's admin page under **Slack apps**.

Do this for each person's app. Each person also needs to [update their local install](INSTALL.md#updating).

## Operating the hub

- **Logs:** run `npx wrangler tail -c wrangler.local.jsonc`. Each Slack event is logged with what the hub did with it, for example `delivered`, `queued`, `not_allowed` or `not_addressed`.
- **Updating:** run `git pull`, then `npm ci`, then `npx wrangler deploy -c wrangler.local.jsonc`. Connected sessions reconnect on their own after a deploy.
- **Revoking a key:** use **Revoke** next to the person. Their connected sessions are cut off straight away, and the key stops working.
- **Tests:** run `npm test` in `worker/` and in `mcp/`.
