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

function when(value) {
  if (!value) return "—";
  const d = new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(value) ? value : value.replace(" ", "T") + "Z");
  if (Number.isNaN(d.getTime())) return value;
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
      el("div", { class: "field" }, lab("src-poll", "Poll (minutes)", "story အသစ်ရှိမရှိ ဘယ်နှမိနစ်တစ်ခါ စစ်မလဲ (အနည်းဆုံး ၅)"),
        el("input", { id: "src-poll", name: "poll_minutes", type: "number", min: "5", max: "1440", value: "30" })),
      el("div", { class: "field" }, lab("src-vis", "Visibility", "Story ကို ဘယ်သူမြင်နိုင်လဲ — public=လူတိုင်း၊ contacts=ဆက်သွယ်ထားသူ၊ close friends=နီးစပ်သူ"),
        el("select", { id: "src-vis", name: "visibility" },
          el("option", { value: "public", text: "public" }),
          el("option", { value: "contacts", text: "contacts" }),
          el("option", { value: "close_friends", text: "close friends" }))),
      el("button", { class: "primary", type: "submit", text: "Add source" }),
    ),
  );
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const submit = form.querySelector("button");
    const body = {
      telegram_username: form.telegram_username.value.replace(/^@/, ""),
      peer_id: form.peer_id.value || null,
      poll_minutes: Number(form.poll_minutes.value) || 30,
      visibility: form.visibility.value,
    };
    const ok = await busy(submit, () => api("/sources", { method: "POST", body }).then(() => true));
    if (ok) {
      form.reset();
      form.poll_minutes.value = "30";
      showBanner("good", `Added @${body.telegram_username}`);
      render();
    }
  });
  view.append(form);

  const holder = el("div", { class: "skeleton", text: "Loading sources…" });
  view.append(holder);
  let items;
  try {
    ({ items } = await api("/sources"));
  } catch (err) {
    holder.replaceWith(banner("error", err.message));
    return;
  }
  holder.replaceWith(
    items.length
      ? el("div", { class: "grid" }, items.map((s) => sourceCard(s)))
      : empty("No sources yet — add the first Telegram account above."),
  );
};

function sourceCard(s) {
  const card = el("div", { class: "card" });
  card.append(
    el("div", { class: "item-head" },
      el("strong", { text: `@${s.telegram_username}` }),
      s.active ? pill("active", "ok") : pill("paused")),
    el("p", { class: "meta", text: `${s.story_count} stories · every ${s.poll_minutes}m · ${s.visibility || "public"} · last polled ${when(s.last_polled_at)}` }),
  );
  if (s.fail_streak) card.append(el("p", { class: "meta", text: `⚠ fail streak ${s.fail_streak}` }));

  const toggle = el("button", { class: "sm", type: "button", text: s.active ? "Pause" : "Resume" });
  toggle.addEventListener("click", () =>
    busy(toggle, () => api(`/sources/${s.id}`, { method: "PATCH", body: { active: s.active ? 0 : 1 } }).then(render)));
  const poll = el("button", { class: "sm", type: "button", text: "Download now" });
  poll.addEventListener("click", () =>
    busy(poll, async () => {
      const res = await api(`/sources/${s.id}/download`, { method: "POST", body: {} });
      showBanner("good", res.dispatch.detail);
      render();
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
  view.append(el("h1", { text: "Pools" }), lede("Named story buckets a source feeds into.", "ဆွဲထားတဲ့ story တွေကို အုပ်စုခွဲထားတဲ့ ပုံးတွေ။ Source က pool ထဲကို story ထည့်ပေးတယ်"));

  let sources = [];
  try {
    ({ items: sources } = await api("/sources"));
  } catch (err) {
    showBanner("error", err.message);
  }

  const form = el("form", { class: "card" },
    el("div", { class: "row" },
      el("div", { class: "field" }, lab("pool-name", "Pool name", "story အုပ်စုအမည် (ဥပမာ - funny, news)"),
        el("input", { id: "pool-name", name: "name", required: true, autocomplete: "off" })),
      el("div", { class: "field" }, lab("pool-src", "Source", "ဒီ pool ထဲကို ဘယ် source က story တွေ ဝင်လာမလဲ"),
        el("select", { id: "pool-src", name: "source_id" },
          el("option", { value: "", text: "— any source —" }),
          sources.map((s) => el("option", { value: String(s.id), text: `@${s.telegram_username}` })))),
      el("button", { class: "primary", type: "submit", text: "Add pool" }),
    ),
  );
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const submit = form.querySelector("button");
    const body = { name: form.name.value, source_id: form.source_id.value ? Number(form.source_id.value) : null };
    const ok = await busy(submit, () => api("/pools", { method: "POST", body }).then(() => true));
    if (ok) {
      form.reset();
      showBanner("good", `Added pool ${body.name}`);
      render();
    }
  });
  view.append(form);

  let items;
  try {
    ({ items } = await api("/pools"));
  } catch (err) {
    view.append(banner("error", err.message));
    return;
  }
  view.append(
    items.length
      ? el("div", { class: "grid" }, items.map((p) => {
          const card = el("div", { class: "card" },
            el("div", { class: "item-head" }, el("strong", { text: p.name }), pill(`${p.uploader_count} uploaders`)),
            el("p", { class: "meta", text: p.telegram_username ? `source @${p.telegram_username}` : "no source bound" }));
          const del = el("button", { class: "sm danger", type: "button", text: "Delete" });
          del.addEventListener("click", () => {
            if (!confirm(`Delete pool ${p.name}?`)) return;
            busy(del, () => api(`/pools/${p.id}`, { method: "DELETE" }).then(render));
          });
          card.append(el("div", { class: "actions" }, del));
          return card;
        }))
      : empty("No pools yet."),
  );
};

views.uploaders = async () => {
  view.append(el("h1", { text: "Uploaders" }), lede("Accounts that post stories out. Cooldown keeps a story from repeating too soon.", "Story တင်မယ့် account တွေ။ Cooldown က story တစ်ခုကို မကြာခင် ပြန်မတင်အောင် တားတယ်"));

  let pools = [];
  try {
    ({ items: pools } = await api("/pools"));
  } catch (err) {
    showBanner("error", err.message);
  }

  const form = el("form", { class: "card" },
    el("div", { class: "row" },
      el("div", { class: "field" }, lab("up-label", "Label", "တင်မယ့် account ရဲ့ နာမည်။ GitHub secret ထဲက label နဲ့ တူရမယ်"),
        el("input", { id: "up-label", name: "label", required: true, autocomplete: "off" })),
      el("div", { class: "field" }, lab("up-tg", "Telegram user id (optional)", "အဲဒီ account ရဲ့ နံပါတ် ID (မဖြစ်မနေမလို)"),
        el("input", { id: "up-tg", name: "tg_user_id", inputmode: "numeric" })),
      el("div", { class: "field" }, lab("up-cool", "Cooldown (days)", "story တစ်ခုကို ပြန်မတင်ခင် ဘယ်နှရက် စောင့်မလဲ"),
        el("input", { id: "up-cool", name: "cooldown_days", type: "number", min: "0", max: "90", value: "7" })),
      el("button", { class: "primary", type: "submit", text: "Add uploader" }),
    ),
  );
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const submit = form.querySelector("button");
    const body = {
      label: form.label.value,
      tg_user_id: form.tg_user_id.value ? Number(form.tg_user_id.value) : null,
      cooldown_days: Number(form.cooldown_days.value),
    };
    const ok = await busy(submit, () => api("/uploaders", { method: "POST", body }).then(() => true));
    if (ok) {
      form.reset();
      form.cooldown_days.value = "7";
      showBanner("good", `Added ${body.label}`);
      render();
    }
  });
  view.append(form);

  let items;
  try {
    ({ items } = await api("/uploaders"));
  } catch (err) {
    view.append(banner("error", err.message));
    return;
  }
  if (!items.length) {
    view.append(empty("No uploaders yet."));
    return;
  }

  view.append(el("div", { class: "grid" }, items.map((u) => {
    const card = el("div", { class: "card" },
      el("div", { class: "item-head" }, el("strong", { text: u.label }), statusPill(u.status)),
      el("p", { class: "meta", text: `cooldown ${u.cooldown_days}d · pools: ${u.pools || "none"}` }));

    const statusSel = el("select", { class: "sm", "aria-label": `Status for ${u.label}` },
      ["active", "cooldown", "paused"].map((s) => el("option", { value: s, text: s, selected: s === u.status })));
    statusSel.addEventListener("change", () =>
      busy(statusSel, () => api(`/uploaders/${u.id}`, { method: "PATCH", body: { status: statusSel.value } }).then(render)));

    const poolSel = el("select", { class: "sm", "aria-label": `Pool link for ${u.label}`, multiple: true, size: "3" },
      pools.map((p) => el("option", { value: String(p.id), text: p.name })));
    const linked = new Set(items.find((x) => x.id === u.id)?.pools?.split(", ") || []);
    for (const opt of poolSel.options) opt.selected = linked.has(opt.text);

    const savePools = el("button", { class: "sm", type: "button", text: "Save pools" });
    savePools.addEventListener("click", () =>
      busy(savePools, async () => {
        const chosen = [...poolSel.selectedOptions].map((o) => Number(o.value));
        await api(`/uploaders/${u.id}/pools`, { method: "PUT", body: { pools: chosen } });
        showBanner("good", `Pools updated for ${u.label}`);
        render();
      }));

    const del = el("button", { class: "sm danger", type: "button", text: "Delete" });
    del.addEventListener("click", () => {
      if (!confirm(`Delete uploader ${u.label}?`)) return;
      busy(del, () => api(`/uploaders/${u.id}`, { method: "DELETE" }).then(render));
    });

    card.append(el("div", { class: "row" }, el("div", { class: "field" }, lab(null, "Status", "active=တင်နေ · cooldown=ခဏနား · paused=ရပ်ထား"), statusSel)));
    if (pools.length) {
      card.append(el("div", { class: "field" }, lab(null, "Pools (multi-select)", "ဒီ account က ဘယ် pool တွေကနေ ယူတင်မလဲ (တစ်ခုထက်ပိုရွေးလို့ရ)"), poolSel));
    }
    card.append(el("div", { class: "actions" }, savePools, del));
    return card;
  })));
};

views.schedule = async () => {
  view.append(el("h1", { text: "Schedule" }), lede("When each uploader posts, in their local timezone.", "Account တစ်ခုချင်းစီ ဘယ်အချိန်တွေမှာ တင်မလဲ (သူ့ဒေသအချိန်နဲ့)"));

  let uploaders = [];
  try {
    ({ items: uploaders } = await api("/uploaders"));
  } catch (err) {
    showBanner("error", err.message);
  }

  const times = [];

  const chips = el("div", { class: "chip-row" });
  const timeInput = el("input", { type: "time", value: "09:00", "aria-label": "Add time" });
  const addTime = el("button", { class: "sm", type: "button", text: "Add time" });
  const drawChips = () => {
    chips.replaceChildren(
      ...(times.length
        ? times.map((t) => {
            const remove = el("button", { type: "button", "aria-label": `Remove ${t}`, text: "×" });
            remove.addEventListener("click", () => {
              times.splice(times.indexOf(t), 1);
              drawChips();
            });
            return el("span", { class: "chip" }, t, remove);
          })
        : [el("span", { class: "meta", text: "no times yet" })]),
    );
  };
  const pushTime = () => {
    const t = timeInput.value;
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(t)) return;
    if (!times.includes(t)) times.push(t);
    times.sort();
    drawChips();
  };
  addTime.addEventListener("click", pushTime);
  timeInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      pushTime();
    }
  });
  drawChips();

  let mode = "approve";
  const modeAuto = el("button", { type: "button", class: "sm", text: "Auto" });
  const modeApprove = el("button", { type: "button", class: "sm on", text: "Approve first" });
  const setMode = (value) => {
    mode = value;
    modeAuto.classList.toggle("on", value === "auto");
    modeApprove.classList.toggle("on", value === "approve");
  };
  modeAuto.addEventListener("click", () => setMode("auto"));
  modeApprove.addEventListener("click", () => setMode("approve"));

  const form = el("form", { class: "card" },
    el("div", { class: "row" },
      el("div", { class: "field" }, lab("sch-up", "Uploader", "ဘယ် account အတွက် ဇယားလဲ"),
        el("select", { id: "sch-up", name: "uploader_id", required: true },
          el("option", { value: "", text: "— pick an uploader —" }),
          uploaders.map((u) => el("option", { value: String(u.id), text: u.label })))),
      el("div", { class: "field" }, lab("sch-tz", "Timezone", "မြန်မာအချိန်ဆို Asia/Yangon အတိုင်းထားပါ"),
        el("input", { id: "sch-tz", name: "tz", value: "Asia/Yangon" })),
      el("div", { class: "field" }, lab("sch-jit", "Jitter (seconds)", "သတ်မှတ်အချိန်ကို စက္ကန့်အနည်းငယ် ကျပန်းရွှေ့ပြီးတင် (လူတင်သလို ဖြစ်အောင်)"),
        el("input", { id: "sch-jit", name: "jitter_seconds", type: "number", min: "0", max: "3600", value: "300" })),
    ),
    el("div", { class: "field" }, lab(null, "Times", "တစ်နေ့ ဘယ်အချိန်တွေမှာ တင်မလဲ — အချိန်ရွေးပြီး Add time နှိပ်ပါ"),
      el("div", { class: "row" }, timeInput, addTime),
      chips),
    el("div", { class: "field" }, lab(null, "Mode", "Auto=အလိုအလျောက်တင် · Approve first=မတင်ခင် ကိုယ်တိုင်အတည်ပြုမှ တင်"), el("div", { class: "seg" }, modeAuto, modeApprove)),
    el("div", { class: "actions" }, el("button", { class: "primary", type: "submit", text: "Create schedule" })),
  );
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!times.length) return showBanner("error", "Add at least one time");
    const submit = form.querySelector("button");
    const body = {
      uploader_id: Number(form.uploader_id.value),
      tz: form.tz.value,
      jitter_seconds: Number(form.jitter_seconds.value) || 0,
      mode,
      times: [...times],
    };
    const ok = await busy(submit, () => api("/schedules", { method: "POST", body }).then(() => true));
    if (ok) {
      times.length = 0;
      drawChips();
      setMode("approve");
      showBanner("good", "Schedule created");
      render();
    }
  });
  view.append(form);

  let items;
  try {
    ({ items } = await api("/schedules"));
  } catch (err) {
    view.append(banner("error", err.message));
    return;
  }
  if (!items.length) {
    view.append(empty("No schedules yet."));
    return;
  }

  for (const s of items) {
    const card = el("div", { class: "card" },
      el("div", { class: "item-head" },
        el("strong", { text: s.uploader_label || `uploader #${s.uploader_id}` }),
        s.active ? pill("on", "ok") : pill("paused")),
      el("p", { class: "meta", text: `${s.tz} · jitter ${s.jitter_seconds}s · ${s.posts_per_day}/day · next ${s.next_run_at ? "run " + when(s.next_run_at) : "unset"}` }),
      el("div", { class: "chip-row" }, (s.times || []).map((t) => el("span", { class: "chip", text: t }))),
    );

    const autoBtn = el("button", { class: `sm ${s.mode === "auto" ? "primary" : ""}`, type: "button", text: "Auto" });
    autoBtn.addEventListener("click", () =>
      busy(autoBtn, () => api(`/schedules/${s.id}`, { method: "PATCH", body: { mode: "auto" } }).then(render)));
    const approveBtn = el("button", { class: `sm ${s.mode === "approve" ? "primary" : ""}`, type: "button", text: "Approve first" });
    approveBtn.addEventListener("click", () =>
      busy(approveBtn, () => api(`/schedules/${s.id}`, { method: "PATCH", body: { mode: "approve" } }).then(render)));
    const toggle = el("button", { class: "sm", type: "button", text: s.active ? "Pause" : "Resume" });
    toggle.addEventListener("click", () =>
      busy(toggle, () => api(`/schedules/${s.id}`, { method: "PATCH", body: { active: s.active ? 0 : 1 } }).then(render)));
    const del = el("button", { class: "sm danger", type: "button", text: "Delete" });
    del.addEventListener("click", () => {
      if (!confirm("Delete this schedule?")) return;
      busy(del, () => api(`/schedules/${s.id}`, { method: "DELETE" }).then(render));
    });

    card.append(el("div", { class: "actions" }, autoBtn, approveBtn, toggle, del));
    view.append(card);
  }
};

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
