/** The admin page: one self-contained HTML document talking to /api/*. */

export interface Sibling { name: string; url: string }

/** Parses SIBLING_ADMINS: comma-separated Name=URL pairs; entries that aren't http(s) are dropped. */
export function parseSiblings(v: string | undefined): Sibling[] {
  return (v ?? "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => {
      const i = p.indexOf("=");
      return i > 0 ? { name: p.slice(0, i).trim(), url: p.slice(i + 1).trim() } : null;
    })
    .filter((x): x is Sibling => Boolean(x?.name && /^https?:\/\//.test(x.url)));
}

const escHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** Tab bar linking sibling admin pages; the current page (self) is marked "on". Empty when none are set. */
function tabs(siblings: Sibling[], self: string): string {
  if (!siblings.length) return "";
  const norm = (u: string) => u.replace(/\/+$/, "");
  return `<nav class="tabs">${siblings
    .map((s) => `<a href="${escHtml(s.url)}"${norm(s.url) === norm(self) ? ' class="on"' : ""}>${escHtml(s.name)}</a>`)
    .join("")}</nav>`;
}

export function adminPage(origin: string, siblings: Sibling[] = []): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ClaudeCode Slack Hub</title>
<style>
  :root {
    color-scheme: light dark;
    --bg: #f6f5f1; --card: #ffffff; --text: #1f1e1c; --muted: #7a766e; --line: #e8e5de; --soft: #f3f1ec;
    --accent: #d97757; --accent-hover: #c4663f; --ok: #2f9e5b; --ok-bg: #e2f3e8; --off-bg: #efede8;
    --danger: #c2412d; --input: #ffffff; --shadow: 0 1px 2px rgba(0,0,0,.04), 0 6px 20px rgba(0,0,0,.04);
  }
  @media (prefers-color-scheme: dark) {
    :root { --bg: #151413; --card: #1e1d1b; --text: #ecebe6; --muted: #9b978f; --line: #2e2c29; --soft: #252321;
      --ok: #4cc27c; --ok-bg: #1b3124; --off-bg: #2a2826; --input: #232220; --shadow: none; }
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--text); font: 14px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
  header { background: var(--card); border-bottom: 1px solid var(--line); }
  .bar { max-width: 1120px; margin: 0 auto; padding: 18px 28px; display: flex; align-items: center; gap: 14px; }
  .logo { width: 34px; height: 34px; border-radius: 9px; background: var(--accent); color: #fff; display: grid; place-items: center; font-weight: 700; font-size: 15px; letter-spacing: -.5px; }
  h1 { font-size: 18px; margin: 0; font-weight: 650; letter-spacing: -.2px; }
  .sub { color: var(--muted); font-size: 13px; }
  .live-count { margin-left: auto; }
  main { max-width: 1120px; margin: 0 auto; padding: 24px 28px 60px; display: grid; gap: 20px; }
  .card { background: var(--card); border: 1px solid var(--line); border-radius: 12px; box-shadow: var(--shadow); overflow: hidden; }
  .card-head { padding: 16px 20px 12px; }
  h2 { font-size: 15px; margin: 0; font-weight: 650; }
  .hint { color: var(--muted); font-size: 13px; margin-top: 2px; }
  .card-foot { padding: 14px 20px; background: var(--soft); border-top: 1px solid var(--line); }
  table { width: 100%; border-collapse: collapse; }
  th { text-align: left; font-size: 11.5px; font-weight: 600; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); padding: 8px 20px; border-top: 1px solid var(--line); border-bottom: 1px solid var(--line); background: var(--soft); }
  td { padding: 12px 20px; border-bottom: 1px solid var(--line); vertical-align: middle; }
  tbody tr:last-child td { border-bottom: 0; }
  tbody tr:hover td { background: color-mix(in srgb, var(--soft) 60%, transparent); }
  td.empty { color: var(--muted); text-align: center; padding: 28px 20px; }
  .muted { color: var(--muted); } .small { font-size: 12.5px; }
  code { font: 12px/1.4 ui-monospace, "SF Mono", Menlo, monospace; background: var(--soft); border: 1px solid var(--line); padding: 1px 6px; border-radius: 5px; }
  .pill { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; font-weight: 600; padding: 2px 10px 2px 8px; border-radius: 999px; background: var(--off-bg); color: var(--muted); white-space: nowrap; }
  .pill::before { content: ""; width: 7px; height: 7px; border-radius: 50%; background: currentColor; opacity: .7; }
  .pill.live { background: var(--ok-bg); color: var(--ok); }
  .pill.live::before { opacity: 1; box-shadow: 0 0 0 3px color-mix(in srgb, var(--ok) 25%, transparent); }
  .badge { font-size: 12px; font-weight: 600; color: var(--accent); }
  input, select { font: inherit; color: var(--text); background: var(--input); border: 1px solid var(--line); border-radius: 8px; padding: 7px 10px; min-width: 0; }
  input:focus, select:focus { outline: none; border-color: var(--accent); box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 20%, transparent); }
  td select { width: 100%; max-width: 260px; }
  .btn { font: inherit; font-weight: 600; border-radius: 8px; padding: 7px 14px; cursor: pointer; border: 1px solid transparent; background: var(--accent); color: #fff; white-space: nowrap; }
  .btn:hover { background: var(--accent-hover); }
  .btn.ghost { background: transparent; color: var(--muted); border-color: var(--line); padding: 5px 11px; font-size: 13px; }
  .btn.ghost:hover { color: var(--text); background: var(--soft); }
  .btn.danger:hover { color: var(--danger); border-color: color-mix(in srgb, var(--danger) 40%, transparent); }
  form { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; margin: 0; }
  form input { flex: 1 1 180px; } form select { flex: 0 1 220px; }
  .key { margin-top: 12px; padding: 14px 16px; border: 1px solid var(--accent); background: color-mix(in srgb, var(--accent) 8%, var(--card)); border-radius: 10px; display: flex; gap: 12px; align-items: center; justify-content: space-between; flex-wrap: wrap; }
  .key code { word-break: break-all; font-size: 12.5px; }
  .key b { margin-right: 8px; }
  .copy { margin-left: 8px; }
  #err { display: none; background: color-mix(in srgb, var(--danger) 10%, var(--card)); color: var(--danger); border: 1px solid color-mix(in srgb, var(--danger) 35%, transparent); border-radius: 10px; padding: 12px 16px; white-space: pre-wrap; }
  #err:not(:empty) { display: block; }
  .tabs { max-width: 1120px; margin: 0 auto; padding: 0 28px; display: flex; gap: 4px; }
  .tabs a { padding: 8px 14px; color: var(--muted); text-decoration: none; font-weight: 600; border-bottom: 2px solid transparent; }
  .tabs a:hover { color: var(--text); }
  .tabs a.on { color: var(--text); border-bottom-color: var(--accent); }
  @media (max-width: 760px) { .bar, .tabs, main { padding-left: 16px; padding-right: 16px; } td, th { padding-left: 12px; padding-right: 12px; } }
</style>
</head>
<body>
<header><div class="bar">
  <div class="logo">CC</div>
  <div><h1>ClaudeCode Slack Hub</h1><div class="sub">Connect live ClaudeCode, Codex, OMP and Antigravity sessions to Slack channels</div></div>
  <div class="live-count" id="liveCount"></div>
</div>${tabs(siblings, origin + "/")}</header>

<main>
<div id="err"></div>

<section class="card">
  <div class="card-head"><h2>Sessions</h2><div class="hint">Pick a channel for each session. Tagging the app in that channel reaches the session.</div></div>
  <table id="sessions"><thead><tr><th>Status</th><th>Session</th><th>Person</th><th>Machine / folder</th><th>Last seen</th><th>Slack channel</th><th></th></tr></thead><tbody></tbody></table>
</section>

<section class="card">
  <div class="card-head"><h2>Who can message each app</h2><div class="hint">Only these people and bots can reach your sessions.</div></div>
  <table id="allow"><thead><tr><th>App</th><th>Kind</th><th>Name</th><th>Slack ID</th><th></th></tr></thead><tbody></tbody></table>
  <div class="card-foot"><form id="allowForm"><select name="app"></select><select name="who"><option value="">Choose a person or bot…</option></select><button class="btn">Allow</button></form></div>
</section>

<section class="card">
  <div class="card-head"><h2>People and hub keys</h2><div class="hint">Each install uses its key to connect. ClaudeCode, Codex, OMP and Antigravity each have their own app and key.</div></div>
  <table id="people"><thead><tr><th>Name</th><th>App</th><th>Key</th><th>Created</th><th></th></tr></thead><tbody></tbody></table>
  <div class="card-foot"><form id="personForm"><input name="name" placeholder="Name" required><select name="app"></select><button class="btn">Create key</button></form><div id="newKey"></div></div>
</section>

<section class="card">
  <div class="card-head"><h2>Slack apps</h2><div class="hint">Paste the bot token and signing secret from api.slack.com/apps.</div></div>
  <table id="apps"><thead><tr><th>Slug</th><th>Shown as</th><th>Workspace</th><th>Events URL</th></tr></thead><tbody></tbody></table>
  <div class="card-foot"><form id="appForm">
    <input name="slug" placeholder="Slug, e.g. claudecode" required pattern="[a-z0-9-]+">
    <input name="display_name" placeholder="Shown as, e.g. claudecode">
    <input name="token" placeholder="Bot token (xoxb-…)" required>
    <input name="signing_secret" type="password" placeholder="Signing secret" required autocomplete="off">
    <button class="btn">Save app</button>
  </form></div>
</section>
</main>

<script>
const ORIGIN = ${JSON.stringify(origin)};
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const ago = (t) => { if (!t) return ""; const s = Math.round((Date.now() - t) / 1000); return s < 90 ? s + "s ago" : s < 5400 ? Math.round(s / 60) + "m ago" : s < 129600 ? Math.round(s / 3600) + "h ago" : Math.round(s / 86400) + "d ago"; };
async function api(path, body) {
  const res = await fetch(path, body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {});
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}
const channelsByApp = {};
async function channels(app) {
  if (!channelsByApp[app]) channelsByApp[app] = await api("/api/channels?app=" + encodeURIComponent(app)).catch(() => []);
  return channelsByApp[app];
}
function showError(e) { $("#err").textContent = e ? String(e.message || e) : ""; }

async function load() {
  try {
    const s = await api("/api/state");
    showError();
    const appOpts = s.apps.map((a) => '<option value="' + esc(a.slug) + '">' + esc(a.slug) + "</option>").join("");
    $("#personForm [name=app]").innerHTML = appOpts;
    $("#allowForm [name=app]").innerHTML = appOpts;
    $("#apps tbody").innerHTML = s.apps.map((a) => "<tr><td>" + esc(a.slug) + "</td><td>@" + esc(a.display_name) + "</td><td>" + esc(a.team_name) +
      "</td><td><code>" + esc(ORIGIN + "/slack/" + a.slug) + '</code><button class="btn ghost copy" data-copy="' + esc(ORIGIN + "/slack/" + a.slug) + '">Copy</button></td></tr>').join("") || '<tr><td colspan="4" class="empty">No Slack app yet. Add one below.</td></tr>';
    $("#people tbody").innerHTML = s.people.map((p) => "<tr><td>" + esc(p.name) + "</td><td>" + esc(p.app_slug) + "</td><td><code>…" + esc(p.key_hint) +
      "</code></td><td>" + ago(p.created_at) + "</td><td>" + (p.revoked_at ? '<span class="muted">revoked</span>' : '<button class="btn ghost danger" data-revoke="' + esc(p.id) + '">Revoke</button>') + "</td></tr>").join("") || '<tr><td colspan="5" class="empty">No keys yet.</td></tr>';
    $("#allow tbody").innerHTML = s.allow.map((a) => "<tr><td>" + esc(a.app_slug) + "</td><td>" + esc(a.kind) + "</td><td>" + esc(a.label) + "</td><td><code>" + esc(a.slack_id) +
      '</code></td><td><button class="btn ghost danger" data-unallow=\\'' + esc(JSON.stringify(a)) + "'>Remove</button></td></tr>").join("") || '<tr><td colspan="5" class="empty">Nobody yet. Add yourself below.</td></tr>';

    const queued = Object.fromEntries(s.queued.map((q) => [q.session_id, q.n]));
    const rows = [];
    for (const x of s.sessions) {
      const app = x.app_slug || (s.apps[0] && s.apps[0].slug);
      const bound = s.bindings.filter((b) => b.session_id === x.session_id && b.app_slug === app);
      const list = await channels(app);
      const current = bound[0] ? bound[0].channel_id : "";
      const opts = '<option value="">— none —</option>' + list.map((c) => '<option value="' + esc(c.id) + '"' + (c.id === current ? " selected" : "") + ">" +
        (c.is_private ? "🔒 " : "#") + esc(c.name) + (s.bindings.some((b) => b.channel_id === c.id && b.app_slug === app && b.session_id !== x.session_id) ? " (in use)" : "") + "</option>").join("");
      rows.push('<tr><td><span class="pill' + (x.live ? ' live">live' : '">offline') + "</span></td><td><b>" + esc(x.label) + "</b><br><span class=muted>" + ({ codex: "Codex", omp: "OMP", antigravity: "Antigravity" }[x.agent] || "ClaudeCode") + "</span> <code class=muted>" + esc(x.session_id.slice(0, 8)) +
        "</code>" + (queued[x.session_id] ? ' <span class="badge">' + queued[x.session_id] + " waiting</span>" : "") + "</td><td>" + esc(x.person) + "</td><td>" + esc(x.host) + "<br><span class=muted>" + esc(x.cwd) +
        "</span></td><td>" + (x.live ? "now" : ago(x.last_seen)) + '</td><td><select data-bind="' + esc(x.session_id) + '" data-app="' + esc(app) + '" data-current="' + esc(current) + '">' + opts +
        "</select></td><td>" + (x.live ? "" : '<button class="btn ghost danger" data-forget="' + esc(x.session_id) + '">Forget</button>') + "</td></tr>");
    }
    $("#sessions tbody").innerHTML = rows.join("") || '<tr><td colspan="7" class="empty">No sessions have connected yet.</td></tr>';
    const n = s.sessions.filter((x) => x.live).length;
    $("#liveCount").innerHTML = '<span class="pill' + (n ? " live" : "") + '">' + n + " live</span>";
  } catch (e) { showError(e); }
}

document.addEventListener("change", async (ev) => {
  const sel = ev.target.closest("select[data-bind]");
  if (!sel) return;
  try {
    const app = sel.dataset.app;
    if (sel.dataset.current && sel.dataset.current !== sel.value) await api("/api/bindings", { app_slug: app, channel_id: sel.dataset.current, session_id: null });
    if (sel.value) await api("/api/bindings", { app_slug: app, channel_id: sel.value, channel_name: sel.selectedOptions[0].textContent.replace(/^(🔒 |#)/, "").replace(/ \\(in use\\)$/, ""), session_id: sel.dataset.bind });
    load();
  } catch (e) { showError(e); }
});

document.addEventListener("click", async (ev) => {
  const b = ev.target.closest("button[data-revoke],button[data-unallow],button[data-forget],button[data-copy]");
  if (!b) return;
  if (b.dataset.copy) { await navigator.clipboard.writeText(b.dataset.copy); b.textContent = "Copied"; setTimeout(() => (b.textContent = "Copy"), 1500); return; }
  try {
    if (b.dataset.revoke) await api("/api/people/revoke", { id: b.dataset.revoke });
    if (b.dataset.unallow) { const a = JSON.parse(b.dataset.unallow); await api("/api/allow", { ...a, allowed: false }); }
    if (b.dataset.forget) await api("/api/sessions/forget", { session_id: b.dataset.forget });
    load();
  } catch (e) { showError(e); }
});

$("#allowForm [name=who]").addEventListener("focus", async (ev) => {
  const app = $("#allowForm [name=app]").value;
  if (!app || ev.target.dataset.loaded === app) return;
  const users = await api("/api/users?app=" + encodeURIComponent(app)).catch((e) => (showError(e), []));
  ev.target.innerHTML = users.map((u) => '<option value=\\'' + esc(JSON.stringify(u)) + "'>" + (u.is_bot ? "🤖 " : "") + esc(u.name) + "</option>").join("");
  ev.target.dataset.loaded = app;
});

$("#allowForm").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  try {
    const f = new FormData(ev.target);
    const u = JSON.parse(f.get("who") || "null");
    if (!u) return;
    if (u.is_bot && !u.bot_id) throw new Error("That bot has no bot id in Slack.");
    await api("/api/allow", { app_slug: f.get("app"), kind: u.is_bot ? "bot" : "user", slack_id: u.is_bot ? u.bot_id : u.id, label: u.name, allowed: true });
    load();
  } catch (e) { showError(e); }
});

$("#personForm").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  try {
    const f = new FormData(ev.target);
    const r = await api("/api/people", { name: f.get("name"), app_slug: f.get("app") });
    $("#newKey").innerHTML = '<div class="key"><div><b>Hub key for ' + esc(f.get("name")) + '</b><span class="muted small">Shown once. Copy it now.</span><br><code>' + esc(r.key) + '</code></div><button class="btn" data-copy="' + esc(r.key) + '">Copy</button></div>';
    ev.target.reset();
    load();
  } catch (e) { showError(e); }
});

$("#appForm").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  try {
    await api("/api/apps", Object.fromEntries(new FormData(ev.target)));
    ev.target.reset();
    load();
  } catch (e) { showError(e); }
});

load();
setInterval(() => { if (document.activeElement?.tagName !== "SELECT") load(); }, 15000);
</script>
</body>
</html>`;
}
