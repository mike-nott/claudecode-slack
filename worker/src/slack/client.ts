/**
 * Minimal Slack Web API client: raw fetch, form-encoded (accepted by every method).
 */

export type SlackResponse = { ok: boolean; error?: string } & Record<string, any>;

export interface SlackApi {
  call(token: string, method: string, args: Record<string, unknown>): Promise<SlackResponse>;
}

export const slackApi: SlackApi = {
  async call(token, method, args) {
    const body = new URLSearchParams();
    for (const [k, v] of Object.entries(args)) {
      if (v === undefined || v === null) continue;
      body.set(k, typeof v === "string" ? v : JSON.stringify(v));
    }
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(`https://slack.com/api/${method}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/x-www-form-urlencoded" },
        body,
      });
      // One retry on rate limit / server error, honouring Retry-After.
      if ((res.status === 429 || res.status >= 500) && attempt === 0) {
        const wait = Math.min(Number(res.headers.get("Retry-After") ?? 2), 10);
        await new Promise((r) => setTimeout(r, wait * 1000));
        continue;
      }
      const data = (await res.json()) as SlackResponse;
      if (!data.ok) console.error(`Slack API ${method} failed: ${data.error}`);
      return data;
    }
  },
};
