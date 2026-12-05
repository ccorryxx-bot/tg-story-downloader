// GitHub Actions dispatch. Gated by DISPATCH_ENABLED so the dashboard
// works before the follow-up workflows exist: when disabled the call is
// recorded and a "queued (dispatch disabled)" result comes back.

const WORKFLOW_FILE = "download-story.yml";

export async function dispatchDownload(env, { storyLink, chatId, kind, refId, peerId }) {
  if (env.DISPATCH_ENABLED !== "true") {
    return {
      ok: false,
      queued: true,
      detail: `dispatch disabled (${kind} #${refId} recorded, ${storyLink})`,
    };
  }
  if (!env.GH_PAT || !env.GITHUB_REPO) {
    return { ok: false, detail: "GH_PAT / GITHUB_REPO secret missing" };
  }

  const inputs = { story_link: storyLink, chat_id: chatId };
  if (peerId) inputs.peer_id = String(peerId);
  // Lets the runner push downloaded files back to /api/ingest/source/<id>.
  if (kind === "download-source" && refId) inputs.source_id = String(refId);

  const url = `https://api.github.com/repos/${env.GITHUB_REPO}/actions/workflows/${WORKFLOW_FILE}/dispatches`;
  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `token ${env.GH_PAT}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "tg-story-downloader-worker",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ref: "main", inputs }),
    });
  } catch (e) {
    return { ok: false, detail: `GitHub unreachable: ${e.message}` };
  }

  return res.status === 204
    ? { ok: true, detail: `dispatched ${WORKFLOW_FILE}` }
    : { ok: false, detail: `HTTP ${res.status} from GitHub` };
}
