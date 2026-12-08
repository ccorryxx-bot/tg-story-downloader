// GitHub Actions dispatch. Gated by DISPATCH_ENABLED so the dashboard
// works before the follow-up workflows exist: when disabled the call is
// recorded and a "queued (dispatch disabled)" result comes back.

const WORKFLOW_FILE = "download-story.yml";
const POST_WORKFLOW_FILE = "post-story.yml";
const SYNC_WORKFLOW_FILE = "sync-uploaders.yml";

// Shared POST /workflows/<file>/dispatches. Both callers do their own
// DISPATCH_ENABLED / secret checks first, so this stays a plain request.
async function dispatch(env, workflowFile, inputs) {
  const url = `https://api.github.com/repos/${env.GITHUB_REPO}/actions/workflows/${workflowFile}/dispatches`;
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
    ? { ok: true, detail: `dispatched ${workflowFile}` }
    : { ok: false, detail: `HTTP ${res.status} from GitHub` };
}

// Longer than any job timeout (20 min). GitHub can leave a run "queued" forever
// with no jobs; without this cut-off one such ghost stops all polling.
export const STALE_RUN_MS = 25 * 60 * 1000;

export function isLiveRun(run, now = Date.now()) {
  const started = Date.parse(run.run_started_at || run.created_at);
  return Number.isNaN(started) || now - started < STALE_RUN_MS;
}

// True while a run of this workflow is queued or running. The scheduler uses it
// so a slow run is never piled on by the next poll (Actions minutes are finite).
export async function hasActiveRun(env, workflowFile = WORKFLOW_FILE) {
  if (!env.GH_PAT || !env.GITHUB_REPO) return false;
  for (const status of ["in_progress", "queued"]) {
    try {
      const res = await fetch(
        `https://api.github.com/repos/${env.GITHUB_REPO}/actions/workflows/${workflowFile}/runs?status=${status}&per_page=20`,
        { headers: { Authorization: `token ${env.GH_PAT}`, Accept: "application/vnd.github+json", "User-Agent": "tg-story-downloader-worker" } },
      );
      if (res.ok && ((await res.json()).workflow_runs || []).some((run) => isLiveRun(run))) return true;
    } catch {
      /* unknown => don't block */
    }
  }
  return false;
}

export async function dispatchDownload(env, { storyLink, chatId, kind, refId, peerId, quiet }) {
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
  if (quiet) inputs.quiet = "1";

  return dispatch(env, WORKFLOW_FILE, inputs);
}

// Post one stored story from the uploader account whose label (uploader,
// uploader1, ... or a JSON-map key) the runner finds in the UPLOADER*_ secrets.
export async function dispatchPost(env, { postId, storyId, label, mediaType, chatId, visibility, periodHours }) {
  if (env.DISPATCH_ENABLED !== "true") {
    return {
      ok: false,
      queued: true,
      detail: `dispatch disabled (post #${postId} approved, uploader ${label})`,
    };
  }
  if (!env.GH_PAT || !env.GITHUB_REPO) {
    return { ok: false, detail: "GH_PAT / GITHUB_REPO secret missing" };
  }

  return dispatch(env, POST_WORKFLOW_FILE, {
    post_id: String(postId),
    story_id: String(storyId),
    label,
    media_type: mediaType || "photo",
    chat_id: chatId || "",
    visibility: visibility || "public",
    period_hours: String(periodHours || 12),
  });
}

// Ask the runner to check every session in the UPLOADER*_ secrets and report who
// each account is back to /api/ingest/uploaders. No inputs, no secrets sent.
export async function dispatchSync(env) {
  if (env.DISPATCH_ENABLED !== "true") {
    return { ok: false, queued: true, detail: "dispatch disabled (sync recorded)" };
  }
  if (!env.GH_PAT || !env.GITHUB_REPO) {
    return { ok: false, detail: "GH_PAT / GITHUB_REPO secret missing" };
  }
  return dispatch(env, SYNC_WORKFLOW_FILE, {});
}
