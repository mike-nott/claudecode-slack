/**
 * Cloudflare Access check for admin routes. Verifies the Cf-Access-Jwt-Assertion
 * header (RS256) against the team's published keys, the audience tag and expiry.
 * Fails closed: with no Access settings configured, admin routes are refused.
 */

export interface AccessConfig {
  teamDomain: string; // e.g. "yourteam.cloudflareaccess.com"
  aud: string;
}

type Jwk = JsonWebKey & { kid: string };
type JwksFetcher = (teamDomain: string) => Promise<Jwk[]>;

let cache: { domain: string; keys: Jwk[]; at: number } | null = null;

const defaultFetcher: JwksFetcher = async (teamDomain) => {
  if (cache && cache.domain === teamDomain && Date.now() - cache.at < 10 * 60_000) return cache.keys;
  const res = await fetch(`https://${teamDomain}/cdn-cgi/access/certs`);
  if (!res.ok) throw new Error(`Access certs fetch failed: ${res.status}`);
  const { keys } = (await res.json()) as { keys: Jwk[] };
  cache = { domain: teamDomain, keys, at: Date.now() };
  return keys;
};

const unb64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

/** Returns the authenticated email, or null if the request is not allowed. Service tokens (no email) are refused: the admin is for people only. */
export async function verifyAccess(
  req: Request,
  cfg: AccessConfig,
  fetchKeys: JwksFetcher = defaultFetcher,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<string | null> {
  if (!cfg.teamDomain || !cfg.aud) return null;
  const token = req.headers.get("Cf-Access-Jwt-Assertion");
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(new TextDecoder().decode(unb64url(parts[0])));
    const payload = JSON.parse(new TextDecoder().decode(unb64url(parts[1])));
    if (header.alg !== "RS256") return null;
    const jwk = (await fetchKeys(cfg.teamDomain)).find((k) => k.kid === header.kid);
    if (!jwk) return null;
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    const ok = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      key,
      unb64url(parts[2]),
      new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
    );
    if (!ok) return null;
    const auds: string[] = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!auds.includes(cfg.aud)) return null;
    if (payload.iss !== `https://${cfg.teamDomain}`) return null;
    if (typeof payload.exp !== "number" || payload.exp < nowSeconds) return null;
    return typeof payload.email === "string" && payload.email ? payload.email : null;
  } catch {
    return null;
  }
}
