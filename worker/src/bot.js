// tg-story-downloader — Telegram bot webhook handler
//
// Reached only via POST /tg/webhook (and the legacy POST / alias) from
// src/index.js. If the message contains a Telegram Story link
// (https://t.me/<username>/s/<id>), trigger the GitHub Actions workflow
// (same repo) via workflow_dispatch. The Action does the actual download
// (Telethon/MTProto — required for stories, Bot API cannot access story
// media) and sends the file straight back to the chat. No
// storage/presigned-link chain needed — story videos are short, so direct
// bot upload is well within limits.
//
// The dashboard is the primary control surface now; the bot stays as a
// thin ops channel (help text points people at the dashboard).
//
// Admins: ADMIN_ID secret holds one or more "seed" admins (comma-
// separated), who can never be removed except by editing the secret.
// Any current admin can add/remove *extra* admins at runtime via
// /addadmin and /removeadmin — those are stored in the ADMINS_KV
// namespace, since Worker secrets can't be changed from inside a request.
//
// UX rule: every admin message gets a reply. Nothing fails silently.
// Only non-admin senders are ignored (intentional — bot doesn't reveal
// itself to strangers).

import { dispatchDownload } from "./github.js";

const STORY_LINK_RE = /https?:\/\/t\.me\/([a-zA-Z0-9_]+)\/s\/(\d+)/i;
const NORMAL_LINK_RE = /https?:\/\/t\.me\/([a-zA-Z0-9_]+)\/(\d+)/i; // post link, no "/s/"
const WORKFLOW_FILE = "download-story.yml";
const KV_KEY = "extra_admins";

export { KV_KEY };

export function botHelpChatId() {
  return null;
}

const HELP_TEXT = `👋 *Story Downloader Bot*

Job: Telegram Story link ပေးရင် download လုပ်ပြီး ဒီ chat ဆီ ပြန်ပို့ပေးမယ်။

*Usage:*
https://t.me/username/s/123

*Commands:*
/start, /help — ဒီ message
/status — နောက်ဆုံး GitHub Actions run status ကြည့်
/admins — admin list ကြည့်
/addadmin <telegram_user_id> — admin အသစ်ထည့်
/removeadmin <telegram_user_id> — admin ဖြုတ်

*Note:*
• Dashboard က sources / queue / schedule ကို ပြဿနာတွေ သတိပေးတဲ့ overview ပါ — Web UI ကို bot command အစား သုံးပါ
• Public / friend-list ဖြစ်ထားတဲ့ story ချည်းပဲ ရနိုင်တယ် (Telegram-side privacy limit)
• Download → send ~30s–2min ကြာနိုင်တယ် (video length အလိုက်)
• Admin ဖြစ်သူတိုင်း admin အသစ် ထည့်/ဖြုတ် လုပ်နိုင်တယ် — ယုံကြည်ရသူချည်းပဲ ထည့်ပါ`;

export async function handleTelegram(request, env) {
  if (request.method !== "POST") {
    return new Response("ok", { status: 200 });
  }

    let update;
    try {
      update = await request.json();
    } catch {
      update = null;
    }
    // A bare POST / with no JSON body is not a Telegram update: acknowledge it.
    if (!update || typeof update !== "object") {
      return new Response("ok", { status: 200 });
    }

    const message = update.message;
    if (!message || !message.chat) {
      return new Response("ok", { status: 200 }); // non-message update — nothing to reply to
    }

    const chatId = message.chat.id;
    const seedAdmins = getSeedAdmins(env);
    const extraAdmins = await getExtraAdmins(env);
    const isAdmin = seedAdmins.has(String(chatId)) || extraAdmins.has(String(chatId));

    // Only respond to admins. Silent here is intentional: the bot
    // shouldn't confirm its existence/purpose to random senders.
    if (!isAdmin) {
      return new Response("ok", { status: 200 });
    }

    // Non-text message (photo/video/sticker/document forwarded directly)
    if (!message.text) {
      await sendMessage(env, chatId,
        "⚠️ Text ထဲက Story link ပဲ လက်ခံပါတယ် — photo/video/file ကို တိုက်ရိုက် ပို့လို့ မရဘူး။\n\n/start ရိုက်ပြီး usage ကြည့်ပါ။");
      return new Response("ok", { status: 200 });
    }

    const text = message.text.trim();

    if (text === "/start" || text === "/help") {
      await sendMessage(env, chatId, HELP_TEXT);
      return new Response("ok", { status: 200 });
    }

    if (text === "/status") {
      await sendMessage(env, chatId, await getLatestRunStatus(env));
      return new Response("ok", { status: 200 });
    }

    if (text === "/admins") {
      const all = [...seedAdmins].map(id => `${id} (seed)`)
        .concat([...extraAdmins].map(id => `${id}`));
      await sendMessage(env, chatId, `👥 *Admins:*\n${all.join("\n")}`);
      return new Response("ok", { status: 200 });
    }

    if (text.startsWith("/addadmin")) {
      const newId = text.split(/\s+/)[1];
      if (!newId || !/^\d+$/.test(newId)) {
        await sendMessage(env, chatId,
          "❌ Usage: /addadmin <telegram_user_id>\n\nဥပမာ: /addadmin 123456789");
        return new Response("ok", { status: 200 });
      }
      if (seedAdmins.has(newId) || extraAdmins.has(newId)) {
        await sendMessage(env, chatId, `ℹ️ ${newId} က admin ဖြစ်နေပြီးသားပါ။`);
        return new Response("ok", { status: 200 });
      }
      extraAdmins.add(newId);
      await saveExtraAdmins(env, extraAdmins);
      await sendMessage(env, chatId, `✅ Admin added: ${newId}`);
      return new Response("ok", { status: 200 });
    }

    if (text.startsWith("/removeadmin")) {
      const targetId = text.split(/\s+/)[1];
      if (!targetId || !/^\d+$/.test(targetId)) {
        await sendMessage(env, chatId,
          "❌ Usage: /removeadmin <telegram_user_id>\n\nဥပမာ: /removeadmin 123456789");
        return new Response("ok", { status: 200 });
      }
      if (seedAdmins.has(targetId)) {
        await sendMessage(env, chatId,
          `❌ ${targetId} က seed admin ဖြစ်နေတယ် — ဒါကို command နဲ့ ဖြုတ်လို့ မရဘူး။ Cloudflare Worker Settings → ADMIN_ID secret ကို တိုက်ရိုက် ပြင်ရမယ်။`);
        return new Response("ok", { status: 200 });
      }
      if (!extraAdmins.has(targetId)) {
        await sendMessage(env, chatId, `ℹ️ ${targetId} က admin list ထဲ မရှိပါ။`);
        return new Response("ok", { status: 200 });
      }
      extraAdmins.delete(targetId);
      await saveExtraAdmins(env, extraAdmins);
      await sendMessage(env, chatId, `✅ Admin removed: ${targetId}`);
      return new Response("ok", { status: 200 });
    }

    // Correct story-link format → proceed
    const storyMatch = text.match(STORY_LINK_RE);
    if (storyMatch) {
      const [, username, storyId] = storyMatch;
      await sendMessage(env, chatId, `📥 Story queued — @${username}/${storyId}`);

      const dispatched = await dispatchDownload(env, {
        storyLink: text,
        chatId: String(chatId),
        kind: "bot",
      });

      if (!dispatched.ok && !dispatched.queued) {
        await sendMessage(env, chatId,
          `❌ Dispatch failed — ${dispatched.detail}.\n` +
          `GH_PAT (repo+workflow scope) / GITHUB_REPO secret ကို check ပါ။`);
      } else if (dispatched.queued) {
        await sendMessage(env, chatId, "⏸️ Dispatch ပိတ်ထားတယ် — dashboard Queue မှာ မြင်ရမယ်။");
      }
      return new Response("ok", { status: 200 });
    }

    // Looks like a t.me link but missing "/s/" — specific error, not generic
    const normalMatch = text.match(NORMAL_LINK_RE);
    if (normalMatch) {
      await sendMessage(env, chatId,
        "❌ ဒါက Story link မဟုတ်ဘူး — ပုံမှန် post/channel link ဖြစ်နေတယ်။\n\n" +
        "Story link မှာ \"/s/\" ပါရမယ်: https://t.me/username/s/123");
      return new Response("ok", { status: 200 });
    }

    if (text.startsWith("/")) {
      await sendMessage(env, chatId,
        `❌ Unknown command: ${text}\n\n/start ရိုက်ပြီး usage ကြည့်ပါ။`);
      return new Response("ok", { status: 200 });
    }

    await sendMessage(env, chatId,
      "❌ Story link format မှားနေတယ်။\n\n" +
      "မှန်တဲ့ ပုံစံ: https://t.me/username/s/123\n" +
      "/start ရိုက်ပြီး usage ကြည့်ပါ။");
    return new Response("ok", { status: 200 });
}

function getSeedAdmins(env) {
  return new Set((env.ADMIN_ID || "").split(",").map(s => s.trim()).filter(Boolean));
}

async function getExtraAdmins(env) {
  try {
    const raw = await env.ADMINS_KV.get(KV_KEY);
    if (!raw) return new Set();
    return new Set(JSON.parse(raw));
  } catch {
    return new Set();
  }
}

async function saveExtraAdmins(env, set) {
  await env.ADMINS_KV.put(KV_KEY, JSON.stringify([...set]));
}

async function getLatestRunStatus(env) {
  const url = `https://api.github.com/repos/${env.GITHUB_REPO}/actions/workflows/${WORKFLOW_FILE}/runs?per_page=1`;
  let res;
  try {
    res = await fetch(url, {
      headers: {
        Authorization: `token ${env.GH_PAT}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "tg-story-downloader-worker",
      },
    });
  } catch (e) {
    return `❌ GitHub API ကို reach မရဘူး: ${e.message}`;
  }

  if (!res.ok) {
    return `❌ GitHub API error — HTTP ${res.status}. GH_PAT/GITHUB_REPO secret check ပါ။`;
  }

  const data = await res.json();
  const runs = data.workflow_runs || [];
  if (runs.length === 0) {
    return "ℹ️ Run history မရှိသေးဘူး — story link တစ်ခုမှ မပို့ရသေးဘူးထင်တယ်။";
  }

  const run = runs[0];
  if (run.status === "queued") return "⏳ Queued — runner spin up နေဆဲ";
  if (run.status === "in_progress") return "🔄 Running — download/send လုပ်နေဆဲ";
  if (run.status === "completed") {
    if (run.conclusion === "success") return "✅ Done — last run အောင်မြင်ခဲ့တယ်";
    if (run.conclusion === "failure") return "❌ Failed — last run error တက်ခဲ့တယ်";
    if (run.conclusion === "cancelled") return "🚫 Cancelled — last run ကို ရပ်ခဲ့တယ်";
    return `⚪ Completed — conclusion: ${run.conclusion}`;
  }
  return `⚪ Status: ${run.status}`;
}

// Dashboard-side notifications (e.g. "dispatch is off") go to the seed admin.
export async function notifyAdmin(env, text) {
  const admin = String(env.ADMIN_ID || "").split(",")[0].trim();
  if (!admin || !env.MASTER_BOT_TOKEN) return;
  try {
    // Plain text: error codes and usernames contain "_", which Markdown eats.
    await sendMessage(env, admin, text, null);
  } catch {
    // a failed notify must never fail the API call
  }
}

async function sendMessage(env, chatId, text, parseMode = "Markdown") {
  const url = `https://api.telegram.org/bot${env.MASTER_BOT_TOKEN}/sendMessage`;
  await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text, ...(parseMode && { parse_mode: parseMode }) }),
  });
}
