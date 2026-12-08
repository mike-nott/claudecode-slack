/**
 * Markdown → Slack mrkdwn conversion + safe chunking.
 * - post limit 8,000 chars; we chunk at ≤3,900 to stay well clear of edit limits
 * - never split inside a code fence — close and reopen when forced
 * - break preference: paragraph → newline → hard
 */

const CHUNK_LIMIT = 3900;

/** Convert common markdown the model emits into Slack mrkdwn. */
export function toMrkdwn(text: string): string {
  let out = text;

  // Links: [title](url) → <url|title>  (before bold, so link titles keep formatting)
  out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, "<$2|$1>");

  // Bold: **text** → *text*  (mrkdwn uses single asterisks). Non-greedy and
  // single-line so an inner * (italics inside bold) can't break the pair; any
  // stray unpaired ** then degrades to * instead of reaching Slack as literal
  // asterisks (seen live 2026-07-28 — one stray marker broke every later pair).
  out = out.replace(/\*\*([^\n]+?)\*\*/g, "*$1*");
  out = out.replace(/\*\*/g, "*");

  // Headings: ## Title → *Title*. If the title is already fully bold
  // (### *Title* — the model often emits mrkdwn inside markdown headings),
  // strip its asterisks first — naive wrapping produced literal **Title**
  // (seen live 2026-07-30; this runs after the ** cleanup, so nothing saved it).
  out = out.replace(/^#{1,6}\s+(.+)$/gm, (_, t: string) => {
    const title = t.trim();
    const wrapped = title.match(/^\*+(.*?)\*+$/);
    return wrapped && !wrapped[1].includes("*") ? `*${wrapped[1]}*` : `*${title}*`;
  });

  // Horizontal rules (---, ***, ___): Slack has no divider in mrkdwn — the
  // raw dashes just leak through as text. Drop the line and collapse the
  // blank-line pile-up it leaves behind.
  out = out.replace(/^[ \t]*([-*_])\1{2,}[ \t]*$\n?/gm, "");
  out = out.replace(/\n{3,}/g, "\n\n");

  // List markers: "- " / "* " at line start → "• "
  out = out.replace(/^(\s*)[-*]\s+/gm, "$1• ");

  // Markdown pipe tables: Slack renders them as pipe soup (banned in the
  // prompt since 17.2, still emitted under pressure — seen live 2026-08-12).
  // Mechanical fallback: wrap each table block in a code fence so it at least
  // reads as an aligned monospace table; drop the |---| separator rows.
  out = out.replace(
    /((?:^\s*\|.*\|\s*$\n?){2,})/gm,
    (block: string) => {
      const rows = block
        .trimEnd()
        .split("\n")
        .filter((l) => !/^\s*\|[\s\-:|]+\|\s*$/.test(l))
        .map((l) => l.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim().replace(/\*+/g, "")).join("  |  "));
      return "```\n" + rows.join("\n") + "\n```\n";
    }
  );

  return out;
}

/**
 * Split mrkdwn into Slack-safe chunks, preferring paragraph breaks and never
 * splitting inside a triple-backtick fence (close + reopen instead).
 */
export function chunkMrkdwn(text: string, limit = CHUNK_LIMIT): string[] {
  if (text.length <= limit) return [text];

  const chunks: string[] = [];
  let remaining = text;

  while (remaining.length > limit) {
    let cut = findCut(remaining, limit);
    let piece = remaining.slice(0, cut);
    remaining = remaining.slice(cut).replace(/^\n+/, "");

    // If we cut inside an open code fence, close it and reopen in the next chunk.
    if (countFences(piece) % 2 === 1) {
      piece += "\n```";
      remaining = "```\n" + remaining;
    }
    chunks.push(piece.trimEnd());
  }
  if (remaining.trim().length) chunks.push(remaining.trimEnd());
  return chunks;
}

function findCut(text: string, limit: number): number {
  const window = text.slice(0, limit);
  const paragraph = window.lastIndexOf("\n\n");
  if (paragraph > limit * 0.4) return paragraph;
  const newline = window.lastIndexOf("\n");
  if (newline > limit * 0.4) return newline;
  return limit;
}

function countFences(text: string): number {
  return (text.match(/```/g) ?? []).length;
}
