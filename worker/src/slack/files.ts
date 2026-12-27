/** Files stored by Slack: which channels they're in, and fetching them without leaking the token. */

const SMALL_COPIES = ["thumb_1024", "thumb_960", "thumb_800", "thumb_720", "thumb_480", "thumb_360"];

/** Every channel a file is shared in, from a files.info answer. */
export function fileChannels(file: any): Set<string> {
  return new Set<string>([
    ...(file?.channels ?? []),
    ...(file?.groups ?? []),
    ...Object.keys(file?.shares?.public ?? {}),
    ...Object.keys(file?.shares?.private ?? {}),
  ]);
}

/** The download address, only if it is on Slack's own file host: the token must go nowhere else. */
export function slackFileUrl(file: any, small: boolean): string | null {
  const raw = small ? SMALL_COPIES.map((k) => file?.[k]).find(Boolean) : (file?.url_private_download ?? file?.url_private);
  return raw && isSlackFileHost(raw) ? raw : null;
}

export function isSlackFileHost(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === "https:" && u.host === "files.slack.com";
  } catch {
    return false;
  }
}

export interface SlackDownload {
  url: string;
  token: string;
  name: string;
  mimetype: string;
  width?: number;
  height?: number;
}

export async function downloadSlackFile(f: SlackDownload, fetcher: typeof fetch = fetch): Promise<Response> {
  if (!isSlackFileHost(f.url)) return Response.json({ error: "refusing to fetch a file from outside Slack" }, { status: 400 });
  // Redirects are not followed, so the token can't be carried to another host.
  const res = await fetcher(f.url, { headers: { Authorization: `Bearer ${f.token}` }, redirect: "manual" });
  const type = res.headers.get("Content-Type") ?? "";
  // Slack answers with a sign-in page instead of an error when the app may not read files.
  const signIn = type.startsWith("text/html") && !f.mimetype.startsWith("text/html");
  if (!res.ok || signIn) {
    await res.body?.cancel();
    return Response.json({ error: `Slack did not send the file (HTTP ${res.status}). Check the app has the files:read permission.` }, { status: 502 });
  }
  const headers = new Headers({ "Content-Type": type || f.mimetype, "Cache-Control": "no-store", "X-File-Name": encodeURIComponent(f.name), "X-File-Type": f.mimetype });
  const length = res.headers.get("Content-Length");
  if (length) headers.set("Content-Length", length);
  if (f.width) headers.set("X-Image-Width", String(f.width));
  if (f.height) headers.set("X-Image-Height", String(f.height));
  return new Response(res.body, { headers });
}
