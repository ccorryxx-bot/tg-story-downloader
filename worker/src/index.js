// tg-story-downloader — Worker
//
// Job: receive Telegram bot webhook updates. If the message contains a
// Telegram Story link (https://t.me/<username>/s/<id>), trigger the
// GitHub Actions workflow (same repo) via workflow_dispatch. The Action
// does the actual download (Telethon/MTProto — required for stories,
// Bot API cannot access story media) and sends the file straight back
// to the chat. No storage/presigned-link chain needed — story videos
// are short, so direct bot upload is well within limits.
//
// UX rule: every admin message gets a reply. Nothing fails silently.
// Only non-admin senders are ignored (intentional — bot doesn't reveal
// itself to strangers).

const STORY_LINK_RE = /https?:\/\/t\.me\/([a-zA-Z0-9_]+)\/s\/(\d+)/i;
const NORMAL_LINK_RE = /https?:\/\/t\.me\/([a-zA-Z0-9_]+)\/(\d+)/i; // post link, no "/s/"
const WORKFLOW_FILE = "download-story.yml";

const HELP_TEXT = `👋 *Story Downloader Bot*

Job: Telegram Story link ပေးရင် download လုပ်ပြီး ဒီ chat ဆီ ပြန်ပို့ပေးမယ်။

*Usage:*
https://t.me/username/s/123

*Commands:*
/start, /help — ဒီ message
/status — နောက်ဆုံး GitHub Actions run status ကြည့်

*Note:*
• Public / friend-list ဖြစ်ထားတဲ့ story ချည်းပဲ ရနိုင်တယ် (Telegram-side privacy limit)
• Download → send ~30s–2min ကြာနိုင်တယ် (video length အလိုက်)
• Progress message တွေ step-by-step ပို့ပေးမယ်`;

export default {
  async fetch(request, env) {
    if (request.method !== "POST") {
      return new Response("ok", { status: 200 });
    }

    let update;
    try {
      update = await request.json();
    } catch {
      return new Response("bad request", { status: 400 });
    }

    const message = update.message;
    if (!message || !message.chat) {
      return new Response("ok", { status: 200 }); // non-message update (edited_message, etc.) — nothing to reply to
    }

    const chatId = message.chat.id;

    // Only respond to the configured admin. Silent here is intentional:
    // the bot shouldn't confirm its existence/purpose to random senders.
    if (String(chatId) !== String(env.ADMIN_ID)) {
      return new Response("ok", { status: 200 });
    }

    // Non-text message (photo/video/sticker/document forwarded directly) —
    // used to be silently dropped. Now: tell the admin why it won't work.
    if (!message.text) {
      await sendMessage(env, chatId,
        "⚠️ Text ထဲက Story link ပဲ လက်ခံပါတယ် — photo/video/file ကို တိုက်ရိုက် ပို့လို့ မရဘူး။\n\n/start ရိုက်ပြီး usage ကြည့်ပါ။");
      return new Response("ok", { status: 200 });
    }

    const text = message.text.trim();

    // Commands
    if (text === "/start" || text === "/help") {
      await sendMessage(env, chatId, HELP_TEXT);
      return new Response("ok", { status: 200 });
    }

    if (text === "/status") {
      const status = await getLatestRunStatus(env);
      await sendMessage(env, chatId, status);
      return new Response("ok", { status: 200 });
    }

    // Correct story-link format → proceed
    const storyMatch = text.match(STORY_LINK_RE);
    if (storyMatch) {
      const [, username, storyId] = storyMatch;
      await sendMessage(env, chatId, `📥 Story queued — @${username}/${storyId}`);

      const dispatched = await dispatchWorkflow(env, {
        story_link: text,
        chat_id: String(chatId),
      });

      if (!dispatched.ok) {
        await sendMessage(env, chatId,
          `❌ Dispatch failed — HTTP ${dispatched.status}.\n` +
          `GH_PAT (repo+workflow scope) / GITHUB_REPO secret ကို check ပါ။`);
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

    // Unknown slash-command
    if (text.startsWith("/")) {
      await sendMessage(env, chatId,
        `❌ Unknown command: ${text}\n\n/start ရိုက်ပြီး usage ကြည့်ပါ။`);
      return new Response("ok", { status: 200 });
    }

    // Anything else (random text, broken link, typo) — explicit "you did it wrong"
    await sendMessage(env, chatId,
      "❌ Story link format မှားနေတယ်။\n\n" +
      "မှန်တဲ့ ပုံစံ: https://t.me/username/s/123\n" +
      "/start ရိုက်ပြီး usage ကြည့်ပါ။");
    return new Response("ok", { status: 200 });
  },
};

async function dispatchWorkflow(env, inputs) {
  const url = `https://api.github.com/repos/${env.GITHUB_REPO}/actions/workflows/${WORKFLOW_FILE}/dispatches`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `token ${env.GH_PAT}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "tg-story-downloader-worker",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ ref: "main", inputs }),
  });
  return { ok: res.status === 204, status: res.status };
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

async function sendMessage(env, chatId, text) {
  const url = `https://api.telegram.org/bot${env.MASTER_BOT_TOKEN}/sendMessage`;
  await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text, parse_mode: "Markdown" }),
  });
}
