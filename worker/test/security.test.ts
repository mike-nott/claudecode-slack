import { describe, it, expect } from "vitest";
import { verifyAccess } from "../src/access";
import { verifySlackSignature } from "../src/slack/verify";
import { encrypt, decrypt } from "../src/crypto";
import { KEY } from "./helpers";

const b64url = (data: Uint8Array | string) =>
  btoa(typeof data === "string" ? data : String.fromCharCode(...data)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

async function makeToken(payload: Record<string, unknown>) {
  const { privateKey, publicKey } = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const jwk = { ...(await crypto.subtle.exportKey("jwk", publicKey)), kid: "k1" } as JsonWebKey & { kid: string };
  const head = b64url(JSON.stringify({ alg: "RS256", kid: "k1" }));
  const body = b64url(JSON.stringify(payload));
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, new TextEncoder().encode(`${head}.${body}`)));
  return { token: `${head}.${body}.${b64url(sig)}`, keys: async () => [jwk] };
}

const cfg = { teamDomain: "team.cloudflareaccess.com", aud: "aud1" };
const good = { aud: ["aud1"], iss: "https://team.cloudflareaccess.com", exp: 2_000_000_000, email: "alex@example.com" };
const req = (token?: string) => new Request("https://hub/", { headers: token ? { "Cf-Access-Jwt-Assertion": token } : {} });

describe("Cloudflare Access check", () => {
  it("accepts a valid token", async () => {
    const t = await makeToken(good);
    expect(await verifyAccess(req(t.token), cfg, t.keys, 1_900_000_000)).toBe("alex@example.com");
  });
  it("rejects missing, expired, wrong-audience and tampered tokens", async () => {
    const t = await makeToken(good);
    expect(await verifyAccess(req(), cfg, t.keys)).toBeNull();
    expect(await verifyAccess(req(t.token), cfg, t.keys, 2_100_000_000)).toBeNull();
    const wrongAud = await makeToken({ ...good, aud: ["other"] });
    expect(await verifyAccess(req(wrongAud.token), cfg, wrongAud.keys, 1_900_000_000)).toBeNull();
    const [h, , s] = t.token.split(".");
    const forged = `${h}.${b64url(JSON.stringify({ ...good, email: "evil@example.com" }))}.${s}`;
    expect(await verifyAccess(req(forged), cfg, t.keys, 1_900_000_000)).toBeNull();
  });
  it("refuses service tokens, which carry no email", async () => {
    const { email: _e, ...noEmail } = good;
    const t = await makeToken({ ...noEmail, common_name: "abc.access" });
    expect(await verifyAccess(req(t.token), cfg, t.keys, 1_900_000_000)).toBeNull();
  });
  it("fails closed when Access is not configured", async () => {
    const t = await makeToken(good);
    expect(await verifyAccess(req(t.token), { teamDomain: "", aud: "" }, t.keys, 1_900_000_000)).toBeNull();
  });
});

describe("Slack signature", () => {
  it("accepts a correct signature and rejects a wrong or stale one", async () => {
    const secret = "s3cret";
    const body = '{"type":"event_callback"}';
    const ts = "1700000000";
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`v0:${ts}:${body}`)));
    const sig = "v0=" + [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
    expect(await verifySlackSignature(secret, ts, body, sig, 1700000010)).toBe(true);
    expect(await verifySlackSignature("wrong", ts, body, sig, 1700000010)).toBe(false);
    expect(await verifySlackSignature(secret, ts, body, sig, 1700009999)).toBe(false);
  });
});

describe("secret encryption", () => {
  it("round-trips and uses a fresh IV each time", async () => {
    const a = await encrypt(KEY, "xoxb-123");
    const b = await encrypt(KEY, "xoxb-123");
    expect(a).not.toBe(b);
    expect(await decrypt(KEY, a)).toBe("xoxb-123");
  });
});
