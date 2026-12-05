// Dashboard auth.
//
// Modes come from the AUTH_MODE var; default is "open" (first deploy, no
// credentials yet). /tg/webhook is exempt — Telegram can't send a cookie.
//   access — Cloudflare Access: verify CF-Access-Jwt-Assertion against
//            the team's JWKS, pin aud, allow only DASH_ALLOWED_EMAILS.
//   token  — x-dash-token header or dash_token cookie vs DASH_DEV_TOKEN.

const JWKS_TTL_MS = 60 * 60 * 1000;
let jwksCache = { url: null, keys: null, at: 0 };

export async function isAuthed(request, env) {
  const mode = env.AUTH_MODE || "open";
  if (mode === "open") return true;
  if (mode === "token") return checkToken(request, env);
  if (mode === "access") return checkAccess(request, env);
  return false;
}

function checkToken(request, env) {
  const expected = env.DASH_DEV_TOKEN;
  if (!expected) return false;
  const supplied =
    request.headers.get("x-dash-token") || readCookie(request, "dash_token");
  return !!supplied && timingSafeEqual(supplied, expected);
}

async function checkAccess(request, env) {
  const token = request.headers.get("CF-Access-Jwt-Assertion");
  if (!token) return false;

  const domain = env.ACCESS_TEAM_DOMAIN;
  if (!domain || !env.ACCESS_AUD) return false;

  const parts = token.split(".");
  if (parts.length !== 3) return false;

  let header, payload;
  try {
    header = JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[0])));
    payload = JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[1])));
  } catch {
    return false;
  }

  const keys = await getJwks(domain);
  const jwk = (keys || []).find(
    (k) => k.kid === header.kid && k.kty === "RSA" && (!k.alg || k.alg === header.alg),
  );
  if (!jwk) return false;

  let key;
  try {
    key = await crypto.subtle.importKey(
      "jwk",
      { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
  } catch {
    return false;
  }

  const sig = b64urlToBytes(parts[2]);
  const ok = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    sig,
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
  );
  if (!ok) return false;

  const now = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== "number" || payload.exp < now) return false;
  if (typeof payload.nbf === "number" && payload.nbf > now) return false;
  if (payload.aud !== env.ACCESS_AUD) return false;
  if (payload.iss && payload.iss !== `https://${domain}`) return false;

  const allowed = String(env.DASH_ALLOWED_EMAILS || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return allowed.includes(String(payload.email || "").toLowerCase());
}

async function getJwks(domain) {
  const url = `https://${domain}/cdn-cgi/access/certs`;
  const fresh = jwksCache.url === url && Date.now() - jwksCache.at < JWKS_TTL_MS;
  if (fresh) return jwksCache.keys;

  let res;
  try {
    res = await fetch(url);
  } catch {
    return jwksCache.keys;
  }
  if (!res.ok) return jwksCache.keys;

  const body = await res.json();
  jwksCache = { url, keys: body.keys || [], at: Date.now() };
  return jwksCache.keys;
}

export function readCookie(request, name) {
  const raw = request.headers.get("cookie") || "";
  for (const part of raw.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return null;
}

export function timingSafeEqual(a, b) {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  let diff = ab.length ^ bb.length;
  const len = Math.max(ab.length, bb.length);
  for (let i = 0; i < len; i++) diff |= (ab[i] || 0) ^ (bb[i] || 0);
  return diff === 0;
}

function b64urlToBytes(s) {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
