// tg-story-downloader ? fetch router.
//
//   POST /tg/webhook   Telegram bot webhook (also POST / as a legacy alias)
//   /api/*             dashboard JSON API (auth-gated, see auth.js)
//   everything else    static dashboard files from the ASSETS binding

import { handleTelegram } from "./bot.js";
import { handleApi } from "./api.js";
import { isAuthed, readCookie, timingSafeEqual } from "./auth.js";
import { json } from "./http.js";
import { runScheduled } from "./scheduler.js";

export default {
  // Cron trigger (see wrangler.toml): polls sources and fires schedules.
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(runScheduled(env));
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/tg/webhook" || (request.method === "POST" && url.pathname === "/")) {
      return handleTelegram(request, env);
    }

    if (url.pathname === "/api/health") {
      return json({ ok: true, mode: env.AUTH_MODE || "open" });
    }

    // The Actions runner has no dashboard cookie — it authenticates with
    // X-Ingest-Secret instead. GET streams story media, POST reports back.
    if (url.pathname.startsWith("/api/ingest/")) {
      if (request.method !== "POST" && request.method !== "GET") {
        return json({ error: "method not allowed" }, 405);
      }
      if (!ingestAuthed(request, env)) return json({ error: "unauthorized" }, 401);
      return guarded((req, e, u) => handleApi(req, u, e))(request, env, url);
    }

    if (url.pathname.startsWith("/api/") || url.pathname === "/media/" || url.pathname.startsWith("/media/")) {
      // token mode can hand out the cookie from the sign-in form
      if (url.pathname === "/api/login" && request.method === "POST") {
        return login(request, env);
      }
      if (!(await isAuthed(request, env))) {
        return json({ error: "unauthorized" }, 401);
      }
      if (url.pathname.startsWith("/media/")) return media(url, env);
      return guarded((req, e, u) => handleApi(req, u, e))(request, env, url);
    }

    if (!env.ASSETS) return new Response("Dashboard assets not deployed", { status: 500 });
    const res = await env.ASSETS.fetch(request);
    // Assets are GET/HEAD only; other verbs get a 405 here, so re-serve over GET
    // and answer 404 when the path is a real miss.
    if (res.status === 405) {
      const asset = await env.ASSETS.fetch(new URL(request.url).pathname, { method: "GET" });
      if (asset.ok) return new Response(asset.body, { status: asset.status, headers: asset.headers });
      return new Response("Not found", { status: 404 });
    }
    return res;
  },
};

// API failures must come back as JSON with a sane status, never a bare 500 page.
function guarded(handler) {
  return async (request, env, url) => {
    try {
      return await handler(request, env, url);
    } catch (e) {
      // `bad()` returns a ready JSON Response and most call sites `throw` it.
      if (e instanceof Response) return e;
      const status = Number(e && e.status) || 500;
      if (status === 500) console.log("API ERROR", e && e.stack, "\nMESSAGE:", e && e.message);
      return json({ error: status === 500 ? String(e && e.message) : String(e.message) }, status);
    }
  };
}

function ingestAuthed(request, env) {
  const expected = env.INGEST_SECRET;
  if (!expected) return false;
  const supplied = request.headers.get("x-ingest-secret") || "";
  return !!supplied && timingSafeEqual(supplied, expected);
}

async function login(request, env) {
  if ((env.AUTH_MODE || "open") !== "token") return json({ ok: true, mode: "open" });
  let token = "";
  try {
    token = String((await request.json()).token || "");
  } catch {
    // fall through to the failure branch
  }
  if (!env.DASH_DEV_TOKEN || !token || !timingSafeEqual(token, env.DASH_DEV_TOKEN)) {
    return json({ error: "wrong token" }, 401);
  }
  return new Response(JSON.stringify({ ok: true, mode: "token" }), {
    status: 200,
    headers: {
      "content-type": "application/json",
      "set-cookie": `dash_token=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000`,
    },
  });
}

// GET /media/:key ? stream an R2 object inline so thumbs render.
async function media(url, env) {
  const key = decodeURIComponent(url.pathname.slice("/media/".length));
  if (!key || key.includes("..")) return json({ error: "bad key" }, 400);
  if (!env.MEDIA) return new Response("R2 not bound", { status: 500 });
  const obj = await env.MEDIA.get(key);
  if (!obj) return json({ error: "not found" }, 404);
  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set("etag", obj.httpEtag);
  headers.set("cache-control", "private, max-age=300");
  if (!headers.get("content-type")) headers.set("content-type", "application/octet-stream");
  headers.set("content-disposition", "inline");
  return new Response(obj.body, { headers });
}
