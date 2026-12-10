// Dashboard SPA. Hash routes -> views, all data through /api/*.
// No framework, no build step: everything is plain DOM.

const view = document.getElementById("view");
const sessionFoot = document.getElementById("session-foot");
let session = { mode: "open", dispatchEnabled: false };

// ── helpers ──────────────────────────────────────────────────────────

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function api(path, { method = "GET", body } = {}) {
  const res = await fetch(`/api${path}`, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: "same-origin",
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { error: text.slice(0, 200) };
  }
  if (!res.ok) throw new ApiError(res.status, (data && data.error) || `HTTP ${res.status}`);
  return data;
}

function el(tag, attrs = {}, ...kids) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (key === "html") node.innerHTML = value;
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (key === "value") node.value = value;
    else if (value === true) node.setAttribute(key, "");
    else node.setAttribute(key, value);
  }
  for (const kid of kids.flat()) {
    if (kid === null || kid === undefined || kid === false) continue;
    node.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return node;
}

function banner(kind, text) {
  return el("div", { class: `banner ${kind}`, role: kind === "error" ? "alert" : "status", text });
}

function showBanner(kind, text) {
  const existing = view.querySelector(".banner.live");
  if (existing) existing.remove();
  const node = banner(kind, text);
  node.classList.add("live");
  view.prepend(node);
  setTimeout(() => node.remove(), 6000);
}

// Short Myanmar explainer shown under a label.
function hint(text) {
  return el("small", { class: "hint", text });
}

// Label + Myanmar hint (returned as an array; el() flattens kids).
function lab(forId, text, mm) {
  return [el("label", forId ? { for: forId, text } : { text }), hint(mm)];
}

// Page lede: English line + Myanmar line.
function lede(en, mm) {
  return el("p", { class: "lede" }, en, el("br"), el("span", { class: "mm", text: mm }));
}

function empty(text) {
  return el("p", { class: "empty", text });
}

function toDate(value) {
  if (!value) return null;
  const d = new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(value) ? value : value.replace(" ", "T") + "Z");
  return Number.isNaN(d.getTime()) ? null : d;
}

function when(value) {
  if (!value) return "—";
  const d = toDate(value);
  if (!d) return value;
  const mins = Math.round((Date.now() - d.getTime()) / 60000);
  if (Math.abs(mins) < 60) return mins >= 0 ? `${mins}m ago` : `in ${-mins}m`;
  if (Math.abs(mins) < 1440) return mins >= 0 ? `${Math.round(mins / 60)}h ago` : `in ${Math.round(-mins / 60)}h`;
  return d.toLocaleDateString();
}

function pill(text, kind = "") {
  return el("span", { class: `pill ${kind}`, text });
}

function statusPill(status) {
  const kind = ["posted", "approved", "ready", "active", "success", "dispatched"].includes(status)
    ? "ok"
    : ["failed", "error"].includes(status)
      ? "bad"
      : ["pending", "cooldown", "paused", "queued", "posting"].includes(status)
        ? "warn"
        : "";
  return pill(status, kind);
}

function bytes(n) {
  if (!n) return "—";
  const units = ["B", "KB", "MB", "GB"];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(v < 10 && i > 0 ? 1 : 0)} ${units[i]}`;
}

function thumb(post) {
  const key = post.thumb_key || (post.media_type === "image" ? post.r2_key : null);
  if (!key) {
    return el("div", { class: "thumb fallback", text: post.media_type || "no media" });
  }
  const img = el("img", { class: "thumb", alt: post.caption || "story thumbnail", loading: "lazy", src: `/media/${key}` });
  img.addEventListener("error", () => img.replaceWith(el("div", { class: "thumb fallback", text: "preview unavailable" })), { once: true });
  return img;
}

// Runs an action with a disabled button + shared error banner.
async function busy(button, fn) {
  if (button) button.disabled = true;
  try {
    return await fn();
  } catch (err) {
    showBanner("error", err.message);
    return null;
  } finally {
    if (button) button.disabled = false;
  }
}

// ── views ────────────────────────────────────────────────────────────

const views = {};

views.overview = async () => {
  view.append(el("h1", { text: "Overview" }), lede("What needs a human right now.", "အခု လူက ဝင်ကြည့်ရမယ့် အရာတွေကို ဒီမှာ စုပြထားတယ်"));
  const holder = el("div", { class: "skeleton", text: "Loading stats…" });
  view.append(holder);

  let data;
  try {
    data = await api("/stats");
  } catch (err) {
    holder.replaceWith(banner("error", err.message));
    return;
  }
  holder.remove();

  const cards = [
    ["Sources", data.counts.sources, `${data.counts.sourcesActive} active`, "စောင့်ကြည့်နေတဲ့ account"],
    ["Stories", data.counts.stories, "in library", "ဆွဲထားပြီး စုစုပေါင်း"],
    ["Pending", data.counts.postsPending, "queued posts", "တင်ဖို့ စောင့်နေ"],
    ["Failed", data.counts.postsFailed, "posts", "မအောင်မြင်ခဲ့တာ"],
    ["Uploaders", data.counts.uploaders, `${data.counts.uploadersActive} active`, "တင်မယ့် account"],
    ["Runs (24h)", data.counts.runs24h, "downloads", "ဒီ ၂၄ နာရီ download"],
  ];
  view.append(
    el("div", { class: "counts" }, cards.map(([label, value, note, mm]) =>
      el("div", { class: "count" }, el("b", { text: String(value) }), el("small", { text: label }), el("small", { text: note }), el("small", { class: "hint", text: mm })))),
  );

  view.append(el("h2", { text: "Alerts" }), hint("သတိပေးချက်များ — လူက ဝင်ဖြေရှင်းရမယ့် ပြဿနာတွေ ဒီမှာပေါ်မယ်"));
  if (!data.alerts.length) {
    view.append(banner("good", "Nothing is on fire. Sources poll, the queue is moving, uploaders are active."));
  } else {
    const targets = { sources: "#/sources", queue: "#/queue", uploaders: "#/uploaders" };
    for (const alert of data.alerts) {
      view.append(el("div", { class: "banner alert" },
        el("span", { text: alert.message }),
        " ",
        el("a", { href: targets[alert.kind] || "#/overview", text: "Open →" })));
    }
  }

  if (!session.dispatchEnabled) {
    view.append(el("p", { class: "meta", text: "Workflow dispatch is off (DISPATCH_ENABLED=false) — actions are recorded but no GitHub run starts." }));
  }
};

views.sources = async () => {
  view.append(
    el("h1", { text: "Sources" }),
    lede("Telegram accounts whose stories get captured.", "စောင့်ကြည့်ပြီး story ဆွဲယူမယ့် Telegram account တွေ။ Download now=ချက်ချင်းဆွဲ၊ Pause=ခဏရပ်၊ Delete=ဖျက်"),
  );

  const form = el("form", { class: "card" },
    el("div", { class: "row" },
      el("div", { class: "field" }, lab("src-user", "Username", "စောင့်ကြည့်မယ့် Telegram account နာမည် (@ မထည့်ရ)"),
        el("input", { id: "src-user", name: "telegram_username", placeholder: "channelname", required: true, autocomplete: "off" })),
      el("div", { class: "field" }, lab("src-peer", "Peer id (optional)", "နံပါတ် ID (မဖြစ်မနေမလို)။ username ပြောင်းသွားလည်း ဆက်အလုပ်လုပ်တယ်"),
        el("input", { id: "src-peer", name: "peer_id", inputmode: "numeric", placeholder: "-1001234567890" })),
      el("div", { class: "field" }, lab("src-poll", "Poll (minutes)", "story အသစ်ရှိမရှိ ဘယ်နှမိနစ်တစ်ခါ စစ်မလဲ (အနည်းဆုံး ၃၀)။ Story က ၂၄ နာရီပဲ ခံတာမို့ ၁၈၀ (၃ နာရီ) လောက် လုံလောက်တယ်၊ စစ်တိုင်း Actions ~၁ မိနစ် ကုန်တယ်"),
        el("input", { id: "src-poll", name: "poll_minutes", type: "number", min: "30", max: "1440", value: "180" })),
      el("button", { class: "primary", type: "submit", text: "Add source" }),
    ),
  );
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const submit = form.querySelector("button");
    const body = {
      telegram_username: form.telegram_username.value.replace(/^@/, ""),
      peer_id: form.peer_id.value || null,
      poll_minutes: Number(form.poll_minutes.value) || 180,
    };
    const ok = await busy(submit, () => api("/sources", { method: "POST", body }).then(() => true));
    if (ok) {
      form.reset();
      form.poll_minutes.value = "180";
      showBanner("good", `Added @${body.telegram_username}`);
      render();
    }
  });
  view.append(form);

  let grid = el("div", { class: "skeleton", text: "Loading sources…" });
  view.append(grid);
  let timer = null;
  const paint = (items) => {
    const next = items.length
      ? el("div", { class: "grid" }, items.map((s) => sourceCard(s, refresh)))
      : empty("No sources yet — add the first Telegram account above.");
    grid.replaceWith(next);
    grid = next;
    // While any run is queued/downloading, re-check every 4 s (cards only — the add form
    // keeps what you typed). Stops by itself once this page is left.
    clearTimeout(timer);
    if (items.some(runActive)) timer = setTimeout(refresh, 4000);
  };
  async function refresh() {
    if (!grid.isConnected) return;
    try {
      const { items } = await api("/sources");
      if (grid.isConnected) paint(items);
    } catch (err) {
      if (err.status === 401) return renderLogin("Session expired.");
      clearTimeout(timer);
      if (grid.isConnected) timer = setTimeout(refresh, 8000); // network blip: try again
    }
  }
  try {
    paint((await api("/sources")).items);
  } catch (err) {
    grid.replaceWith(banner("error", err.message));
  }
};

// Latest download run of a source: queued -> downloading -> finished | failed.
const RUN_STALE_MS = 25 * 60 * 1000; // same window as the Worker: a lost runner never sticks

function runActive(s) {
  if (s.run_state !== "queued" && s.run_state !== "running") return false;
  const t = toDate(s.run_started_at);
  return !!t && Date.now() - t.getTime() < RUN_STALE_MS;
}

function fmtDur(ms) {
  const sec = Math.max(0, Math.round(ms / 1000));
  return sec < 60 ? `${sec}s` : `${Math.floor(sec / 60)}m ${sec % 60}s`;
}

function runLine(s) {
  const st = s.run_state;
  if (!st) return null;
  const started = toDate(s.run_started_at);
  const fin = toDate(s.run_finished_at);
  const row = (badge, text) => el("p", { class: "meta runline" }, badge, text ? ` ${text}` : "");
  if (st === "queued" || st === "running") {
    if (!runActive(s)) {
      return row(pill("⚠ No response", "warn"), `runner never reported back (${when(s.run_started_at)}) · check GitHub Actions`);
    }
    const age = started ? fmtDur(Date.now() - started.getTime()) : "";
    return st === "running"
      ? row(pill("⬇️ Downloading…", "warn busy"), `for ${age}`)
      : row(pill("⏳ Waiting for runner", "warn busy"), `queued ${age} ago`);
  }
  const took = started && fin && fin >= started ? `took ${fmtDur(fin - started)}` : "";
  const text = [s.run_detail, took, when(s.run_finished_at)].filter(Boolean).join(" · ");
  return st === "failed" ? row(pill("✖ Failed", "bad"), text) : row(pill("✔ Finished", "ok"), text);
}

// What the last whole-account run saw: up to date, or some stories still not stored.
function syncLine(s) {
  if (!s.last_synced_at) return el("p", { class: "meta", text: "Not checked yet · မစစ်ရသေးဘူး" });
  const checked = `checked ${when(s.last_synced_at)}`;
  if (s.last_missing_count > 0) {
    return el("p", { class: "meta" },
      pill(`⚠ ${s.last_missing_count} not stored`, "warn"),
      ` ${checked} · Download now နှိပ်ပါ`);
  }
  const parts = [`${s.last_seen_count} on Telegram`];
  if (s.last_new_count > 0) parts.push(`+${s.last_new_count} new last run`);
  parts.push(checked);
  return el("p", { class: "meta" }, pill("✅ Up to date", "ok"), ` ${parts.join(" · ")}`);
}

function sourceCard(s, onChange) {
  const card = el("div", { class: "card" });
  card.append(
    el("div", { class: "item-head" },
      el("strong", { text: `@${s.telegram_username}` }),
      s.active ? pill("active", "ok") : pill("paused")),
    el("p", { class: "meta", text: `${s.story_count} stories · every ${s.poll_minutes}m · last polled ${when(s.last_polled_at)}` }),
  );
  const rl = runLine(s);
  if (rl) card.append(rl);
  card.append(syncLine(s));
  if (s.fail_streak) card.append(el("p", { class: "meta", text: `⚠ fail streak ${s.fail_streak}` }));

  const toggle = el("button", { class: "sm", type: "button", text: s.active ? "Pause" : "Resume" });
  toggle.addEventListener("click", () =>
    busy(toggle, () => api(`/sources/${s.id}`, { method: "PATCH", body: { active: s.active ? 0 : 1 } }).then(render)));
  const active = runActive(s);
  const poll = el("button", { class: "sm", type: "button", text: active ? (s.run_state === "running" ? "Downloading…" : "Queued…") : "Download now" });
  if (active) poll.disabled = true;
  poll.addEventListener("click", () =>
    busy(poll, async () => {
      const res = await api(`/sources/${s.id}/download`, { method: "POST", body: {} });
      showBanner(res.dispatch.ok ? "good" : "error", res.dispatch.detail);
      onChange();
    }));
  const del = el("button", { class: "sm danger", type: "button", text: "Delete" });
  del.addEventListener("click", () => {
    if (!confirm(`Delete @${s.telegram_username} and its ${s.story_count} stories?`)) return;
    busy(del, () => api(`/sources/${s.id}`, { method: "DELETE" }).then(render));
  });
  card.append(el("div", { class: "actions" }, poll, toggle, del));
  return card;
}

views.pools = async () => {
  view.append(el("h1", { text: "Pools" }), lede("One pool = one source account's stories. Uploaders pick from these.", "Pool တစ်ခု = source account တစ်ခုရဲ့ story အားလုံး။ Source ထည့်ရင် pool အလိုအလျောက်ပေါ်ပြီး Uploader က ဒီနာမည်တွေကနေ ရွေးတင်မယ်"));

  let items;
  let sources = [];
  try {
    [{ items }, { items: sources }] = await Promise.all([api("/pools"), api("/sources")]);
  } catch (err) {
    view.append(banner("error", err.message));
    return;
  }

  // Sources always get a pool on creation; this only matters for one whose pool was deleted.
  const taken = new Set(items.map((p) => p.source_id));
  const free = sources.filter((s) => !taken.has(s.id));
  if (free.length) {
    const form = el("form", { class: "card" },
      el("div", { class: "row" },
        el("div", { class: "field" }, lab("pool-src", "Source", "Pool မရှိတဲ့ source — ရွေးပြီး Add pool နှိပ်ပါ"),
          el("select", { id: "pool-src", name: "source_id", required: true },
            free.map((s) => el("option", { value: String(s.id), text: s.display_name || `@${s.telegram_username}` })))),
        el("button", { class: "primary", type: "submit", text: "Add pool" })));
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const submit = form.querySelector("button");
      const ok = await busy(submit, () => api("/pools", { method: "POST", body: { source_id: Number(form.source_id.value) } }).then(() => true));
      if (ok) {
        showBanner("good", "Pool ထည့်ပြီးပြီ");
        render();
      }
    });
    view.append(form);
  }

  view.append(
    items.length
      ? el("div", { class: "grid" }, items.map((p) => {
          const meta = [p.telegram_username ? `@${p.telegram_username}` : "source မချိတ်ထားဘူး", `${p.story_count ?? 0} stories`].join(" · ");
          const card = el("div", { class: "card" },
            el("div", { class: "item-head" }, el("strong", { text: p.label || p.name }), pill(`${p.uploader_count} uploaders`)),
            el("p", { class: "meta", text: meta }));
          const del = el("button", { class: "sm danger", type: "button", text: "Delete" });
          del.addEventListener("click", () => {
            if (!confirm(`Delete pool ${p.label || p.name}?`)) return;
            busy(del, () => api(`/pools/${p.id}`, { method: "DELETE" }).then(render));
          });
          card.append(el("div", { class: "actions" }, del));
          return card;
        }))
      : empty("Pool မရှိသေးဘူး — Sources page မှာ source ထည့်ပါ၊ pool အလိုအလျောက်ပေါ်လာမယ်။"),
  );
};

views.uploaders = async () => {
  view.append(
    el("h1", { text: "Uploaders" }),
    lede(
      "Accounts that post stories out. They come from the UPLOADER_* / UPLOADER1_* ... GitHub secret groups.",
      "Story တင်မယ့် account တွေ။ GitHub secret (UPLOADER_*, UPLOADER1_* ...) ထဲက account တွေကို Sync နှိပ်ပြီး ဆွဲပြတာ၊ နာမည်ကို ကိုယ်တိုင် ရိုက်စရာ မလိုဘူး",
    ),
  );

  const sync = el("button", { class: "primary", type: "button", text: "Sync accounts" });
  sync.addEventListener("click", () =>
    busy(sync, async () => {
      const res = await api("/uploaders/sync", { method: "POST", body: {} });
      showBanner(res.dispatch.ok ? "good" : "error",
        res.dispatch.ok ? "Sync စတင်ပြီ — စက္ကန့် ၃၀ လောက်နေရင် Refresh နှိပ်ပါ" : res.dispatch.detail);
    }));
  const refresh = el("button", { type: "button", text: "Refresh" });
  refresh.addEventListener("click", () => render());
  view.append(
    el("div", { class: "actions" }, sync, refresh),
    hint("Account အသစ်ထည့်/ပြောင်းချင်ရင် GitHub secret (UPLOADER_*, UPLOADER1_* ...) ကို ပြင်ပြီး Sync နှိပ်ပါ။ Account အသစ်တွေက paused နဲ့ စပါမယ်၊ ပြင်ဆင်ပြီးမှ active လုပ်ပါ"),
  );

  let pools = [];
  let schedules = [];
  let items = [];
  try {
    [{ items: pools }, { items: schedules }, { items }] = await Promise.all([api("/pools"), api("/schedules"), api("/uploaders")]);
  } catch (err) {
    view.append(banner("error", err.message));
    return;
  }
  if (!items.length) {
    view.append(empty("Uploader မရှိသေးဘူး — Sync accounts နှိပ်ပါ။"));
    return;
  }
  const main = items.filter((u) => !u.secret_missing && !u.dup_of);
  const dups = items.filter((u) => !u.secret_missing && u.dup_of);
  const gone = items.filter((u) => u.secret_missing);

  if (dups.length) {
    view.append(banner("alert",
      `⚠ GitHub secret ထဲမှာ key ${dups.length + new Set(dups.map((d) => d.dup_of)).size} ခုက Telegram account ${new Set(dups.map((d) => d.dup_of)).size} ခုတည်းကို ညွှန်နေတယ် ` +
      `(ထပ်နေတဲ့ key: ${dups.map((d) => d.label).join(", ")})။ Secret ထဲက မလိုတဲ့ key ကို ဖယ်ပြီး Sync ပြန်နှိပ်ပါ။`));
  }
  if (!main.length) view.append(empty("အသုံးပြုလို့ရတဲ့ account မရှိသေးဘူး — secret ကို စစ်ပြီး Sync accounts နှိပ်ပါ။"));
  view.append(el("div", { class: "grid" },
    main.map((u) => uploaderCard(u, pools, schedules.find((s) => s.uploader_id === u.id), dups.filter((d) => d.dup_of === u.id)))));
  if (dups.length) view.append(sideSection(`Secret ထဲမှာ key ထပ်နေတာ (${dups.length})`, dups.map((u) => ghostCard(u, "dup", items.find((x) => x.id === u.dup_of)))));
  if (gone.length) view.append(sideSection(`Secret ထဲမှာ မရှိတော့တာ (${gone.length})`, gone.map((u) => ghostCard(u, "gone"))));
};

function sideSection(summaryText, nodes) {
  return el("details", { class: "side" }, el("summary", { text: summaryText }), el("div", { class: "grid" }, nodes));
}

// A row that is not a usable account: a duplicate key, or a key removed from the secret.
function ghostCard(u, kind, canonical) {
  const dup = kind === "dup";
  const card = el("div", { class: "card" });
  card.append(
    el("div", { class: "item-head" }, el("strong", { text: u.label }), pill(dup ? "key ထပ်နေ" : "secret ထဲမှာ မရှိ", dup ? "warn" : "bad")),
    el("p", { class: "meta", text: dup
      ? `Telegram account တူတူပဲ (${(canonical && (canonical.display_name || canonical.label)) || "?"}) — secret ထဲက "${u.label}" key ကို ဖယ်ပါ`
      : `GitHub secret ထဲမှာ "${u.label}" key မရှိတော့ဘူး` }),
  );
  const del = el("button", { class: "sm danger", type: "button", text: "Delete row" });
  del.addEventListener("click", () => {
    if (!confirm(`Delete row ${u.label}?${dup ? " (secret ထဲက key မဖယ်သရွေ့ Sync နှိပ်ရင် ပြန်ပေါ်လာမယ်)" : ""}`)) return;
    busy(del, () => api(`/uploaders/${u.id}`, { method: "DELETE" }).then(render));
  });
  card.append(el("div", { class: "actions" }, del));
  return card;
}

function sessionPill(u) {
  if (u.secret_missing) return pill("secret ထဲမှာ မရှိ", "bad");
  if (u.session_ok === 1) return pill("session ✓", "ok");
  if (u.session_ok === 0) return pill("session ✗", "bad");
  return pill("မစစ်ရသေး", "warn");
}

function uploaderCard(u, pools, sc, extra = []) {
  const title = u.display_name || (u.username ? `@${u.username}` : u.label);
  const card = el("div", { class: "card" });
  card.append(
    el("div", { class: "item-head" },
      el("strong", { text: title }),
      el("span", {}, statusPill(u.status), " ", sessionPill(u), u.is_premium === 1 ? el("span", {}, " ", pill("⭐ Premium", "ok")) : null)),
    el("p", { class: "meta", text: [u.username ? `@${u.username}` : "username မရှိ", u.tg_user_id ? `id ${u.tg_user_id}` : null].filter(Boolean).join(" · ") }),
    el("p", { class: "meta", text: `secret key: ${u.label} · ${u.checked_at ? `စစ်ထားတာ ${when(u.checked_at)}` : "Sync မလုပ်ရသေးဘူး"}` }),
  );
  if (extra.length) card.append(el("p", { class: "meta", text: `⚠ ဒီ account ကို key ထပ်ညွှန်နေတယ်: ${extra.map((x) => x.label).join(", ")}` }));
  if (u.is_premium === 0 && (u.story_hours ?? 12) !== 24) {
    card.append(el("p", { class: "meta", text: "⚠ Premium မဟုတ်တဲ့ account ဖြစ်နေတယ် — 24 နာရီမဟုတ်တဲ့ အချိန်တွေက Premium လိုနိုင်တယ်၊ post မအောင်ရင် 24 ပြန်ထားပါ" }));
  }
  if (u.session_ok === 0 && u.session_error) card.append(el("p", { class: "meta", text: `⚠ ${u.session_error}` }));
  if (sc && sc.last_error) card.append(el("p", { class: "meta", text: `⚠ schedule: ${sc.last_error}` }));
  if (sc && sc.last_fired_at) card.append(el("p", { class: "meta", text: `နောက်ဆုံး queue ထည့်ခဲ့တာ ${when(sc.last_fired_at)}` }));

  const field = (labelText, mm, input) => el("div", { class: "field" }, lab(null, labelText, mm), input);

  const status = el("select", {}, ["active", "cooldown", "paused"].map((v) =>
    el("option", { value: v, text: v, selected: v === u.status })));
  const cool = el("input", { type: "number", min: "0", max: "90", value: String(u.cooldown_days ?? 7) });
  const vis = el("select", {}, [["public", "public"], ["contacts", "contacts"], ["close_friends", "close friends"]].map(([v, t]) =>
    el("option", { value: v, text: t, selected: v === (u.post_visibility || "public") })));

  const hours = el("select", {}, [6, 12, 24, 48].map((h) =>
    el("option", { value: String(h), text: `${h} နာရီ`, selected: h === (u.story_hours ?? 12) })));

  // Pools are shown by their source account's name (Telegram name, else @username).
  const linked = new Set(String(u.pool_ids || "").split(",").filter(Boolean));
  const poolSel = el("select", { multiple: true, size: String(Math.min(4, Math.max(2, pools.length))) },
    pools.map((p) => el("option", { value: String(p.id), text: p.label || p.name, selected: linked.has(String(p.id)) })));

  const mode = el("select", {}, [["approve", "Approve first — အတည်ပြုမှ တင်"], ["auto", "Auto — အလိုအလျောက် တင်"]].map(([v, t]) =>
    el("option", { value: v, text: t, selected: v === (sc ? sc.mode : "approve") })));
  const tz = el("input", { value: sc ? sc.tz : "Asia/Yangon", autocomplete: "off" });

  // Posting times: tap-to-toggle presets (default 9 PM) + a custom time.
  const DEFAULT_TIME = "21:00";
  const PRESETS = ["06:00", "09:00", "12:00", "15:00", "18:00", "20:00", "21:00", "22:00"];
  const clock = (t) => {
    const [h, m] = t.split(":").map(Number);
    return `${h % 12 || 12}${m ? ":" + String(m).padStart(2, "0") : ""} ${h < 12 ? "AM" : "PM"}`;
  };
  const savedTimes = sc ? [...(sc.times || JSON.parse(sc.times_local_json || "[]"))] : [];
  let times = savedTimes.length ? savedTimes : [DEFAULT_TIME];
  const picker = el("div", { class: "slots" });
  const summary = el("p", { class: "meta" });
  const drawTimes = () => {
    const custom = times.filter((t) => !PRESETS.includes(t));
    picker.replaceChildren(...[...PRESETS, ...custom].map((t) => {
      const on = times.includes(t);
      const b = el("button", { class: `slot${on ? " on" : ""}`, type: "button", "aria-pressed": String(on), text: clock(t) });
      b.addEventListener("click", () => {
        times = on ? times.filter((x) => x !== t) : [...times, t].sort();
        drawTimes();
      });
      return b;
    }));
    const zone = tz.value.trim() || "Asia/Yangon";
    summary.textContent = times.length
      ? `ရွေးထားတာ: ${times.map(clock).join(" · ")} (${zone === "Asia/Yangon" ? "မြန်မာအချိန်" : zone})`
      : "အချိန် မရွေးရသေးဘူး — အလိုအလျောက် မတင်ဘူး";
  };
  tz.addEventListener("input", drawTimes);
  drawTimes();
  const timeIn = el("input", { type: "time", step: "300" });
  const addTime = el("button", { class: "sm", type: "button", text: "+ Custom time" });
  addTime.addEventListener("click", () => {
    if (!timeIn.value || times.includes(timeIn.value)) return;
    times = [...times, timeIn.value].sort();
    timeIn.value = "";
    drawTimes();
  });

  // Stories per day: "min-max"; equal ends = fixed, otherwise a random pick each day.
  const COUNTS = [["2-3", "2–3 random (default)"], ["1-2", "1–2 random"], ["3-5", "3–5 random"],
    ["1-1", "1 ပုဒ်"], ["2-2", "2 ပုဒ်"], ["3-3", "3 ပုဒ်"], ["4-4", "4 ပုဒ်"], ["5-5", "5 ပုဒ်"]];
  const curCount = `${sc ? sc.posts_min : 2}-${sc ? sc.posts_max : 3}`;
  const countOpts = COUNTS.some(([v]) => v === curCount) ? COUNTS : [...COUNTS, [curCount, curCount.replace("-", "–")]];
  const perDay = el("select", {}, countOpts.map(([v, t]) => el("option", { value: v, text: t, selected: v === curCount })));

  card.append(
    el("div", { class: "row" },
      field("Status", "active=တင်နေ · cooldown=ခဏနား · paused=ရပ်ထား", status),
      field("Cooldown (days)", "တင်ပြီးသား story ကို ဒီရက်အတွင်း ဒီ account က ပြန်မတင်ဘူး (0 = မတားဘူး)", cool),
      field("Post visibility", "တင်တဲ့ story ကို ဘယ်သူမြင်စေမလဲ — public=လူတိုင်း၊ contacts=ဆက်သွယ်ထားသူ၊ close friends=နီးစပ်သူ", vis),
      field("Story duration (hours)", "တင်ပြီး story ကို ဘယ်နနာရီ ထားမလဲ — 6 / 12 / 24 / 48 (default 12၊ Premium account ဖြစ်ရမယ်)", hours)),
    pools.length
      ? field("Pools (multi-select)", "ဒီ account က ဘယ် source account တွေရဲ့ story ကို ယူတင်မလဲ (တစ်ခုထက်ပိုရွေးလို့ရ)", poolSel)
      : hint("Pool မရှိသေးဘူး — Sources page မှာ source အရင်ထည့်ပါ၊ pool အလိုအလျောက်ပေါ်လာမယ်"),
    el("div", { class: "field" }, lab(null, "Posting times", "ဘယ်အချိန်မှာ တင်မလဲ — နှိပ်ပြီး ရွေး/ပြန်ဖြုတ် (default 9 PM)"),
      picker, summary, el("div", { class: "actions" }, timeIn, addTime)),
    el("div", { class: "row" },
      field("Stories per day", "တစ်ရက်ကို story ဘယ်နပုဒ်တင်မလဲ — random ဆိုရင် တစ်ရက်ချင်းစီ ကျပန်းရွေးမယ်၊ အချိန်တစ်ခုထဲဆိုရင် 5 မိနစ်ခြားပြီး ဆက်တိုက်တင်မယ်", perDay),
      field("Mode", "Approve first=Queue ထဲ ရောက်လာရင် ကိုယ်တိုင် Post now နှိပ်မှ တင်၊ Auto=အချိန်ရောက်ရင် ကိုယ်တိုင်တင်", mode),
      field("Timezone", "မြန်မာအချိန်ဆို Asia/Yangon အတိုင်းထားပါ", tz)),
  );

  const now = el("button", { class: "primary", type: "button", text: "⚡ Upload now" });
  now.addEventListener("click", () => {
    if (!confirm(`${title}: Save ထားတဲ့ setting အတိုင်း story တွေ အခု တင်မလား?`)) return;
    busy(now, async () => {
      const r = await api(`/schedules/${sc.id}/run`, { method: "POST" });
      showBanner("good", `${title}: ${r.queued} ပုဒ် queue ဝင်ပြီ — ၁ မိနစ်အတွင်း စတင်မယ်၊ ၃ မိနစ်ခြား ထွက်မယ်`);
      render();
    });
  });
  if (sc) {
    picker.after(el("div", { class: "actions" }, now));
  }

  const save = el("button", { class: "primary", type: "button", text: "Save" });
  save.addEventListener("click", () =>
    busy(save, async () => {
      await api(`/uploaders/${u.id}`, { method: "PATCH", body: {
        status: status.value,
        cooldown_days: Number(cool.value) || 0,
        post_visibility: vis.value,
        story_hours: Number(hours.value),
      } });
      if (pools.length) {
        await api(`/uploaders/${u.id}/pools`, { method: "PUT", body: { pools: [...poolSel.selectedOptions].map((o) => Number(o.value)) } });
      }
      const [postsMin, postsMax] = perDay.value.split("-").map(Number);
      const sbody = { times, mode: mode.value, tz: tz.value.trim() || "Asia/Yangon", active: times.length ? 1 : 0, posts_min: postsMin, posts_max: postsMax };
      if (sc) await api(`/schedules/${sc.id}`, { method: "PATCH", body: sbody });
      else if (times.length) await api("/schedules", { method: "POST", body: { uploader_id: u.id, ...sbody } });
      showBanner("good", `${title} သိမ်းပြီးပြီ`);
      render();
    }));
  const del = el("button", { class: "sm danger", type: "button", text: "Delete" });
  del.addEventListener("click", () => {
    if (!confirm(`Delete uploader ${u.label}? (secret ထဲမှာ ရှိနေသေးရင် Sync နှိပ်ရင် ပြန်ပေါ်လာမယ်)`)) return;
    busy(del, () => api(`/uploaders/${u.id}`, { method: "DELETE" }).then(render));
  });
  card.append(el("div", { class: "actions" }, save, del));
  return card;
}

views.queue = async () => {
  view.append(el("h1", { text: "Queue" }), lede("Posts waiting on you. Post now, retry a failure, or skip it.", "တင်ဖို့ စောင့်နေတဲ့ post တွေ။ Post now=ချက်ချင်းတင်၊ Retry=ပြန်စမ်း၊ Skip=ကျော်"));

  const statuses = ["pending", "approved", "posting", "posted", "failed", "skipped"];
  const seg = el("div", { class: "seg", role: "group", "aria-label": "Filter by status" });
  const current = location.hash.includes("status=") ? location.hash.split("status=")[1] : "pending";
  for (const status of statuses) {
    const btn = el("button", { type: "button", class: `sm ${status === current ? "on" : ""}`, text: status });
    btn.addEventListener("click", () => {
      location.hash = `#/queue?status=${status}`;
    });
    seg.append(btn);
  }
  view.append(el("div", { class: "filters" }, seg), hint("pending=အတည်ပြုဖို့စောင့် · approved=အတည်ပြုပြီး · posting=တင်နေ · posted=တင်ပြီး · failed=မအောင်မြင် · skipped=ကျော်ထား"));

  let items;
  try {
    ({ items } = await api(`/posts?status=${encodeURIComponent(current)}`));
  } catch (err) {
    view.append(banner("error", err.message));
    return;
  }
  if (!items.length) {
    view.append(empty(`Nothing ${current}.`));
    return;
  }

  view.append(el("div", { class: "grid" }, items.map((p) => {
    const card = el("div", { class: "card" }, thumb(p));
    card.append(
      el("div", { class: "item-head" }, el("strong", { text: p.uploader_label || "uploader" }), statusPill(p.status)),
      el("p", { class: "meta", text: `${when(p.scheduled_for)} · @${p.telegram_username || "?"} · ${p.media_type || "media"} ${bytes(p.size_bytes)}` }),
    );
    if (p.caption) card.append(el("p", { class: "meta", text: p.caption.slice(0, 120) }));
    if (p.error) card.append(el("p", { class: "meta", text: `⚠ ${p.error}` }));

    const post = el("button", { class: "sm primary", type: "button", text: "Post now" });
    post.addEventListener("click", () =>
      busy(post, async () => {
        const res = await api(`/posts/${p.id}/post-now`, { method: "POST", body: {} });
        showBanner("good", res.dispatch.detail);
        render();
      }));
    const retry = el("button", { class: "sm", type: "button", text: "Retry" });
    retry.addEventListener("click", () => busy(retry, () => api(`/posts/${p.id}/retry`, { method: "POST", body: {} }).then(render)));
    const skip = el("button", { class: "sm danger", type: "button", text: "Skip" });
    skip.addEventListener("click", () => {
      if (!confirm("Skip this post?")) return;
      busy(skip, () => api(`/posts/${p.id}/skip`, { method: "POST", body: {} }).then(render));
    });

    card.append(el("div", { class: "actions" }, post, retry, skip));
    return card;
  })));
};

views.runs = async () => {
  view.append(el("h1", { text: "Runs" }), lede("Latest download + post attempts.", "နောက်ဆုံး download နဲ့ post လုပ်ဆောင်မှတ်တမ်း။ Kind=အမျိုးအစား၊ Ref=နံပါတ်၊ Status=ရလဒ်၊ Detail=အသေးစိတ်"));
  let items;
  try {
    ({ items } = await api("/runs"));
  } catch (err) {
    view.append(banner("error", err.message));
    return;
  }
  if (!items.length) {
    view.append(empty("No runs recorded yet."));
    return;
  }
  view.append(
    el("div", { class: "scroll" },
      el("table", {},
        el("thead", {}, el("tr", {}, ["Kind", "Ref", "Status", "Detail", "Started"].map((h) => el("th", { text: h })))),
        el("tbody", {}, items.map((r) => el("tr", {},
          el("td", { text: r.kind || "—" }),
          el("td", { text: r.ref_id ? `#${r.ref_id}` : "—" }),
          el("td", {}, statusPill(r.status || "unknown")),
          el("td", { text: r.detail || "—" }),
          el("td", { text: when(r.started_at) }),
        ))))),
  );
};

// ── token sign-in ────────────────────────────────────────────────────

function renderLogin(message) {
  document.querySelectorAll(".nav-link").forEach((a) => a.classList.remove("active"));
  const form = el("form", { class: "card" },
    el("div", { class: "field" }, lab("tok", "Dashboard token", "Dashboard password ထည့်ပါ"),
      el("input", { id: "tok", name: "token", type: "password", required: true, autocomplete: "current-password" })),
    el("div", { class: "actions" }, el("button", { class: "primary", type: "submit", text: "Sign in" })),
  );
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const submit = form.querySelector("button");
    submit.disabled = true;
    try {
      await api("/login", { method: "POST", body: { token: form.token.value } });
      await boot();
    } catch (err) {
      view.replaceChildren(el("h1", { text: "Sign in" }), banner("error", err.message), form);
    } finally {
      submit.disabled = false;
    }
  });
  view.replaceChildren(el("h1", { text: "Sign in" }), message ? banner("error", message) : lede("This dashboard is token protected.", "ဝင်ရောက်ဖို့ Dashboard password လိုတယ်"), form);
}

// ── router ───────────────────────────────────────────────────────────

let seq = 0;

async function render() {
  const mine = ++seq;
  const route = (location.hash.replace(/^#\/?/, "").split("?")[0] || "overview").trim();
  const name = views[route] ? route : "overview";

  document.querySelectorAll(".nav-link").forEach((a) => {
    a.classList.toggle("active", a.dataset.route === name);
  });

  view.replaceChildren();
  try {
    // Views render into #view directly; a stale render is cleared by the next one.
    await views[name]();
  } catch (err) {
    if (err.status === 401) return renderLogin("Session expired.");
    if (mine !== seq) return;
    view.replaceChildren(banner("error", err.message));
  }
  window.scrollTo({ top: 0 });
}

async function boot() {
  try {
    session = await api("/session");
  } catch (err) {
    if (err.status === 401) return renderLogin();
    sessionFoot.textContent = "session unknown";
    return;
  }
  sessionFoot.textContent =
    session.mode === "open" ? "auth: open (no login)" : `auth: ${session.mode} · dispatch ${session.dispatchEnabled ? "on" : "off"}`;
  await render();
}

window.addEventListener("hashchange", render);
boot();
