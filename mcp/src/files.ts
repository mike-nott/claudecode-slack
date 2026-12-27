/** Sending local files to Slack, and saving Slack files on this machine. */
import { openAsBlob, createWriteStream } from "node:fs";
import { mkdir, readFile, rename, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { UploadTicket, UploadedFile } from "./protocol.js";

/** Formats, bytes and pixels Claude accepts in a picture; anything else is shown from Slack's smaller copy. */
const VIEWABLE = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const MAX_VIEW_BYTES = 3_500_000;
const MAX_VIEW_PIXELS = 8000;

export interface Picture {
  data: string;
  mimeType: string;
}

export interface SavedFile {
  path: string;
  name: string;
  mimetype: string;
  picture?: Picture;
  note?: string;
}

export function localPath(p: string, cwd: string): string {
  const expanded = p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(1)) : p;
  return isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
}

/** Check every file before any is sent, so a wrong path posts nothing. */
export async function checkFiles(paths: string[], cwd: string): Promise<Array<{ path: string; size: number }>> {
  return Promise.all(
    paths.map(async (p) => {
      const path = localPath(p, cwd);
      const s = await stat(path).catch(() => null);
      if (!s) throw new Error(`file not found: ${path}`);
      if (!s.isFile()) throw new Error(`not a file: ${path}`);
      if (!s.size) throw new Error(`the file is empty: ${path}`);
      return { path, size: s.size };
    }),
  );
}

/** Send one file's bytes straight to the address Slack gave the hub. */
export async function uploadFile(file: { path: string; size: number }, start: (filename: string, length: number) => Promise<UploadTicket>): Promise<UploadedFile> {
  const name = basename(file.path);
  const ticket = await start(name, file.size);
  const res = await fetch(ticket.upload_url, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: await openAsBlob(file.path) });
  if (!res.ok) throw new Error(`Slack refused the upload of ${name} (HTTP ${res.status})`);
  return { id: ticket.file_id, title: name };
}

/** A file name that can't leave its folder or hide itself. */
export function safeName(name: string): string {
  const clean = name.replace(/[/\\\u0000-\u001f\u007f]/g, "_").replace(/^\.+/, "_");
  return clean.slice(-150) || "file";
}

export async function getFile(opts: { hubUrl: string; key: string; id: string; dir: string }): Promise<SavedFile> {
  const { hubUrl, key, id, dir } = opts;
  if (!/^F[A-Z0-9]+$/.test(id)) throw new Error(`not a Slack file id: ${id}`);
  const request = async (small: boolean) => {
    const res = await fetch(`${hubUrl.replace(/\/$/, "")}/ws/files/${id}${small ? "?size=small" : ""}`, { headers: { Authorization: `Bearer ${key}` }, redirect: "manual" });
    if (res.ok && res.body) return res;
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error ?? `the hub did not send the file (HTTP ${res.status})`);
  };

  const res = await request(false);
  const name = decodeURIComponent(res.headers.get("X-File-Name") ?? id);
  const mimetype = res.headers.get("X-File-Type") ?? "application/octet-stream";
  const folder = join(dir, id);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const path = join(folder, safeName(name));
  // Written under a temporary name first, so a broken download never looks like the real file.
  const partial = `${path}.${process.pid}.partial`;
  await pipeline(Readable.fromWeb(res.body as any), createWriteStream(partial, { mode: 0o600 }));
  await rename(partial, path);

  const saved: SavedFile = { path, name, mimetype };
  if (!mimetype.startsWith("image/")) return saved;

  const { size } = await stat(path);
  const pixels = Math.max(Number(res.headers.get("X-Image-Width") ?? 0), Number(res.headers.get("X-Image-Height") ?? 0));
  if (VIEWABLE.has(mimetype) && size <= MAX_VIEW_BYTES && pixels <= MAX_VIEW_PIXELS) {
    saved.picture = { data: (await readFile(path)).toString("base64"), mimeType: mimetype };
    return saved;
  }
  try {
    const small = await request(true);
    const mimeType = (small.headers.get("Content-Type") ?? "").split(";")[0].trim();
    const data = Buffer.from(await small.arrayBuffer());
    if (!VIEWABLE.has(mimeType) || data.length > MAX_VIEW_BYTES) throw new Error("the smaller copy can't be shown either");
    saved.picture = { data: data.toString("base64"), mimeType };
    saved.note = "The picture shown is Slack's smaller copy. The saved file is the original.";
  } catch (e) {
    saved.note = `This image can't be shown here (${e instanceof Error ? e.message : e}). The saved file is the original.`;
  }
  return saved;
}
