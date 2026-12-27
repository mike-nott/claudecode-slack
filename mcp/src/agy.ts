#!/usr/bin/env node
/** agy-slack: opens Antigravity in this terminal, with the conversation linked to Slack. */
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { antigravityAgent } from "./agents.js";
import { conversationLog, listen, MCP_NAME, sendHidden, writeWorkspace } from "./antigravity.js";
import { loadConfig } from "./config.js";
import { sleep } from "./codex.js";
import { cacheDir } from "./identity.js";
import { installHint, openLog, slackSession } from "./session.js";

const config = loadConfig("antigravity");
if (!config) {
  console.error(`Slack is not set up for Antigravity on this machine. Run: ${installHint("antigravity")}`);
  process.exit(1);
}

const log = openLog();
const cwd = process.cwd();
const dir = join(cacheDir, "agy");
mkdirSync(dir, { recursive: true, mode: 0o700 });
const workspace = writeWorkspace(join(dir, "workspace"), join(dirname(fileURLToPath(import.meta.url)), "agy-tools.js"));
const agyLog = join(dir, `terminal-${process.pid}.log`);
const closed = new AbortController();
let current = "";

const session = slackSession(
  antigravityAgent(
    {
      async send(conversation, text) {
        const opts = { cwd, dir, signal: closed.signal };
        try {
          await sendHidden(conversation, text, opts);
        } catch (e) {
          if (closed.signal.aborted) throw e;
          log("sending again", String(e));
          await sleep(3000);
          await sendHidden(conversation, text, opts);
        }
      },
      onConversation(handler) {
        const read = conversationLog(agyLog);
        setInterval(() => {
          for (const { id, previous } of read()) {
            current = id;
            handler(id, previous);
          }
        }, 500);
      },
    },
    MCP_NAME,
    log,
  ),
  config,
  cwd,
  log,
);

const sockets = listen(dir, (call) => (current && call.conversation === current ? session.callTool(call.name, call.args) : null));
session.start();

// Does nothing if the shared server is already running. agy reports any problem itself.
spawnSync("agy", ["server", "start"], { stdio: "ignore", timeout: 30_000 });
const agy = spawn("agy", ["--server", `--add-dir=${workspace}`, `--log-file=${agyLog}`, ...process.argv.slice(2)], { stdio: "inherit" });

let ending = false;
async function end(code: number) {
  if (ending) return;
  ending = true;
  const said = session.close();
  closed.abort();
  await said;
  sockets.close();
  rmSync(agyLog, { force: true });
  process.exit(code);
}
agy.on("error", (e: NodeJS.ErrnoException) => {
  console.error(e.code === "ENOENT" ? "The agy command was not found." : e.message);
  void end(1);
});
agy.on("exit", (code) => void end(code ?? 1));
// The keyboard belongs to agy, so Ctrl+C isn't for us.
process.on("SIGINT", () => {});
for (const s of ["SIGTERM", "SIGHUP"] as const) process.on(s, () => (agy.kill(s), void end(1)));
