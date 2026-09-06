// tg-story-downloader — Worker
//
// Job: receive Telegram bot webhook updates. If the message contains a
// Telegram Story link (https://t.me/<username>/s/<id>), trigger the
// GitHub Actions workflow (same repo) via workflow_dispatch. The Action
// does the actual download (Telethon/MTProto — required for stories,
// Bot API cannot access story media) and sends the file straight back
// to the chat. No storage/presigned-link chain needed — story videos
// are short, so direct bot upload is well within limits.

const STORY_LINK_RE = /https?:\/\/t\.me\/([a-zA-Z0-9_]+)\/s\/(\d+)/i;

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
    if (!message || !message.text) {
      return new Response("ok", { status: 200 });
    }

    const chatId = message.chat.id;
    const text = message.text.trim();

    // Only respond to the configured admin — same pattern as the other bots.
    if (String(chatId) !== String(env.ADMIN_ID)) {
      return new Response("ok", { status: 200 });
    }

    const match = text.match(STORY_LINK_RE);
    if (!match) {
      await sendMessage(env, chatId,
        "Story link ပို့ပါ — ဥပမာ: https://t.me/username/s/123");
      return new Response("ok", { status: 200 });
    }

    const [, username, storyId] = match;

    await sendMessage(env, chatId, `📥 Story queued — @${username}/${storyId}`);

    const dispatched = await dispatchWorkflow(env, {
      story_link: text,
      chat_id: String(chatId),
    });

    if (!dispatched.ok) {
      await sendMessage(env, chatId,
        `❌ Dispatch failed: HTTP ${dispatched.status}`);
    }

    return new Response("ok", { status: 200 });
  },
};

async function dispatchWorkflow(env, inputs) {
  const url = `https://api.github.com/repos/${env.GITHUB_REPO}/actions/workflows/download-story.yml/dispatches`;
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

async function sendMessage(env, chatId, text) {
  const url = `https://api.telegram.org/bot${env.MASTER_BOT_TOKEN}/sendMessage`;
  await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text }),
  });
}
