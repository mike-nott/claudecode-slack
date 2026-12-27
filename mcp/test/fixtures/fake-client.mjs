// Stands in for server.js: logs what the add-on sends, and does what the test asks through tool calls.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const log = (o) => appendFileSync(process.env.FAKE_LOG, JSON.stringify(o) + "\n");
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\n");
log({ started: process.argv.slice(2) });
createInterface({ input: process.stdin }).on("line", (l) => {
  const m = JSON.parse(l);
  log(m);
  if (m.method === "initialize") return send({ id: m.id, result: {} });
  if (m.method !== "tools/call") return;
  const text = m.params.arguments.text ?? "";
  if (text === "crash") process.exit(1);
  if (text.startsWith("push ")) for (const t of text.slice(5).split(",")) send({ id: `d-${t}`, method: "slack/deliver", params: { text: t } });
  send({ id: m.id, result: { content: [{ type: "text", text: `ok ${m.params.name}` }], isError: false } });
}).on("close", () => { log({ closed: true }); process.exit(0); });
