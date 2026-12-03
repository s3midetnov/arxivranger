import { getSetting, setSetting, rateArticle, unrateArticle, getRated, getRatedIds } from "./db.js";
import { BatchSource, matches } from "./source.js";
import { ENCODER } from "./config.js";
import { train, predict } from "./lr.js";
import { buildTree } from "./taxonomy.js";
import { attachSwipe, fling } from "./swipe.js";

const QUEUE_TARGET = 100;
const QUEUE_LOW = 20;
const LABEL = { like: "Like", dislike: "Dislike", superlike: "Super like", ignore: "Ignore" };
// taste model training targets (soft labels are fine for logistic regression):
// dislike is the strongest negative, ignore (swipe down) is only mildly negative.
const Y = { like: 1, superlike: 1, ignore: 0.25, dislike: 0 };
const WEIGHT = { like: 1, superlike: 2, dislike: 1, ignore: 1 };
const FEED_PAGE = 50;
const MIN_LABELED = 8, MIN_PER_CLASS = 2;

const state = {
  source: new BatchSource(),
  latestDate: null,
  feedShown: FEED_PAGE,
  categories: [],        // user setting: selected category codes, e.g. "cs.LG"
  ratedIds: new Set(),
  queue: [],
  last: null,            // last decision, for undo
  tab: "latest",     // latest | rate | library | settings
  libFilter: "all",
  stale: false,          // settings changed -> rebuild queue
  error: null,
  model: null,           // {encoder, w, b, n, pos, neg, trained_at}: p(like) = sigmoid(w·x + b)
};

const $view = document.getElementById("view");
const $status = document.getElementById("status");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/* ---------- taste model (per-user logistic regression) ---------- */
const score = (a) => (state.model && a.vec ? predict(state.model, a.vec) : null);

function toRecord(article) {
  const { vec, ...rest } = article;
  // slice(): a subarray would make IndexedDB store the whole shared buffer
  return vec ? { ...rest, embeddings: { [ENCODER]: vec.slice() } } : rest;
}

async function labeled() {
  const rows = (await getRated()).filter((r) => r.rating in Y && r.embeddings?.[ENCODER]);
  const pos = rows.filter((r) => Y[r.rating] >= 0.5).length;
  return { rows, pos, neg: rows.length - pos };
}

let worker, trainSeq = 0, trainTimer;
const pending = new Map();
function runTrain(args) {
  try {
    worker ??= Object.assign(new Worker("js/train-worker.js", { type: "module" }), {
      onmessage: (e) => { pending.get(e.data.id)?.(e.data); pending.delete(e.data.id); },
    });
    return new Promise((resolve) => { pending.set(args.id, resolve); worker.postMessage(args, [args.X.buffer]); });
  } catch {
    return Promise.resolve({ id: args.id, ...train(args) });  // no module workers: train on main thread
  }
}

function trainSoon() { clearTimeout(trainTimer); trainTimer = setTimeout(retrain, 800); }

async function retrain() {
  const { rows, pos, neg } = await labeled();
  if (rows.length < MIN_LABELED || pos < MIN_PER_CLASS || neg < MIN_PER_CLASS) {
    state.model = null;
    await setSetting(`model:${ENCODER}`, null);
    return updateStatus();
  }
  const d = rows[0].embeddings[ENCODER].length;
  const X = new Float32Array(rows.length * d);
  rows.forEach((r, i) => X.set(r.embeddings[ENCODER], i * d));
  const id = ++trainSeq;
  const w0 = state.model?.w.length === d ? state.model.w : undefined;
  const res = await runTrain({
    id, X, d, n: rows.length, w0, b0: state.model?.b ?? 0,
    y: rows.map((r) => Y[r.rating]), sw: rows.map((r) => WEIGHT[r.rating]),
  });
  if (id !== trainSeq) return;  // superseded by a newer training run
  state.model = { encoder: ENCODER, w: res.w, b: res.b, n: rows.length, pos, neg, trained_at: new Date().toISOString() };
  await setSetting(`model:${ENCODER}`, state.model);
  updateStatus();
}

/* ---------- queue ---------- */
let refilling = null;
function refill() {
  if (state.queue.length >= QUEUE_LOW) return Promise.resolve();
  refilling ??= (async () => {
    try {
      const exclude = new Set([...state.ratedIds, ...state.queue.map((a) => a.id)]);
      const more = await state.source.next({ count: QUEUE_TARGET - state.queue.length, categories: state.categories, exclude });
      state.queue.push(...more);
      state.error = null;
    } catch (e) {
      state.error = e.message;
    } finally {
      refilling = null;
    }
  })();
  return refilling;
}

/* ---------- decisions ---------- */
let busy = false;
function decide(dir) {
  const article = state.queue[0];
  const card = document.querySelector(".card.top");
  if (!article || !card || busy) return;
  busy = true;
  const rect = new DOMMatrixReadOnly(getComputedStyle(card).transform);
  fling(card, dir, rect.m41, rect.m42, async () => {
    state.queue.shift();
    state.ratedIds.add(article.id);
    state.last = article;
    await rateArticle(toRecord(article), dir);
    trainSoon();
    await refill();
    busy = false;
    render();
  });
}

async function undo() {
  if (!state.last || busy) return;
  const a = state.last;
  state.last = null;
  await unrateArticle(a.id);
  state.ratedIds.delete(a.id);
  state.queue.unshift(a);
  trainSoon();
  render();
}

/* ---------- views ---------- */
function updateStatus() {
  const b = state.latestDate ? `batch ${state.latestDate} · ` : "";
  $status.textContent = `${b}${state.ratedIds.size} rated${state.model ? " · model on" : ""}`;
}

function cardHtml(a, top) {
  const date = (a.published || "").slice(0, 10);
  return `<article class="card ${top ? "top" : "behind"}" data-id="${esc(a.id)}">
    <span class="stamp like">LIKE</span><span class="stamp dislike">NOPE</span><span class="stamp superlike">SUPER</span><span class="stamp ignore">IGNORE</span>
    <div class="meta">${esc(a.primary_category)} · ${esc(a.batch || date)}</div>
    <h2>${esc(a.title)}</h2>
    <div class="authors">${esc(a.authors)}</div>
    <p class="abstract">${esc(a.abstract)}</p>
    <div class="chips">${a.categories.map((c) => `<span class="chip">${esc(c)}</span>`).join("")}</div>
    <div class="hint">tap for details</div>
  </article>`;
}

function showSheet(a) {
  const el = document.createElement("div");
  el.className = "sheet-bg";
  el.innerHTML = `<div class="sheet">
    <h2>${esc(a.title)}</h2>
    <div class="authors">${esc(a.authors)}</div>
    <p>${esc(a.abstract)}</p>
    <div class="chips">${a.categories.map((c) => `<span class="chip">${esc(c)}</span>`).join("")}</div>
    <p><a href="${esc(a.link)}" target="_blank" rel="noopener">arXiv page</a> · <a href="${esc(a.pdf_link)}" target="_blank" rel="noopener">PDF</a></p>
    <button class="close">Close</button></div>`;
  el.addEventListener("click", (e) => { if (e.target === el || e.target.classList.contains("close")) el.remove(); });
  document.body.append(el);
}

function renderRate() {
  if (state.error) {
    $view.innerHTML = `<div class="empty">Could not load articles.<br><small>${esc(state.error)}</small><br><button id="retry">Retry</button></div>`;
    document.getElementById("retry").onclick = async () => { await refill(); render(); };
    return;
  }
  if (!state.queue.length) {
    $view.innerHTML = `<div class="empty">No unrated articles left in the recent batches for your categories.<br><small>Change categories in ⚙ Settings, or come back after the next batch.</small></div>`;
    return;
  }
  const [top, next] = state.queue;
  $view.innerHTML = `
    <div class="deck">${next ? cardHtml(next, false) : ""}${cardHtml(top, true)}</div>
    <div class="actions">
      <button id="undo" title="Undo" ${state.last ? "" : "disabled"}>↺</button>
      <button id="b-dislike" class="dislike" title="Dislike (←)">✕</button>
      <button id="b-ignore" class="ignore" title="Ignore (↓)">⊘</button>
      <button id="b-super" class="superlike" title="Super like (↑)">★</button>
      <button id="b-like" class="like" title="Like (→)">♥</button>
    </div>`;
  attachSwipe($view.querySelector(".card.top"), { onDecision: decide, onTap: () => showSheet(top) });
  $view.querySelector("#undo").onclick = undo;
  $view.querySelector("#b-dislike").onclick = () => decide("dislike");
  $view.querySelector("#b-ignore").onclick = () => decide("ignore");
  $view.querySelector("#b-super").onclick = () => decide("superlike");
  $view.querySelector("#b-like").onclick = () => decide("like");
}

async function renderLibrary() {
  const all = (await getRated()).sort((a, b) => b.rated_at.localeCompare(a.rated_at));
  const shown = state.libFilter === "all" ? all : all.filter((a) => a.rating === state.libFilter);
  const filters = ["all", "superlike", "like", "dislike", "ignore"]
    .map((f) => `<button class="${f === state.libFilter ? "active" : ""}" data-filter="${f}">${f === "all" ? "All" : LABEL[f]} (${f === "all" ? all.length : all.filter((a) => a.rating === f).length})</button>`).join("");
  $view.innerHTML = `<div class="page">
    <div class="filters">${filters}</div>
    <button id="export">Export JSON</button>
    ${shown.map((a) => `<div class="item" data-id="${esc(a.id)}">
        <a href="${esc(a.link)}" target="_blank" rel="noopener">${esc(a.title)}</a>
        <div class="meta">${esc(a.primary_category)} · rated ${esc(a.rated_at.slice(0, 10))}</div>
        <div class="rate">${["superlike", "like", "dislike", "ignore"].map((r) => `<button data-rate="${r}" class="${a.rating === r ? "active" : ""}">${LABEL[r]}</button>`).join("")}<button data-rate="none">Remove</button></div>
      </div>`).join("") || `<p class="empty">Nothing here yet.</p>`}
  </div>`;
  $view.querySelectorAll("[data-filter]").forEach((b) => (b.onclick = () => { state.libFilter = b.dataset.filter; renderLibrary(); }));
  $view.querySelector("#export").onclick = () => {
    const url = URL.createObjectURL(new Blob([JSON.stringify(all.map(({ embeddings, ...a }) => a), null, 2)], { type: "application/json" }));
    Object.assign(document.createElement("a"), { href: url, download: "arxivranger-ratings.json" }).click();
    URL.revokeObjectURL(url);
  };
  $view.querySelectorAll(".item [data-rate]").forEach((b) => (b.onclick = async () => {
    const id = b.closest(".item").dataset.id;
    const art = all.find((a) => a.id === id);
    if (b.dataset.rate === "none") { await unrateArticle(id); state.ratedIds.delete(id); }
    else await rateArticle(art, b.dataset.rate);
    trainSoon();
    renderLibrary();
    updateStatus();
  }));
}

async function renderSettings() {
  let extra = [];
  try { extra = await state.source.knownCategories(); } catch { /* offline: static taxonomy only */ }
  const tree = buildTree(extra);
  const sel = new Set(state.categories);
  const lab = await labeled();
  const m = state.model;
  const modelHtml = !state.source.encoder
    ? `No "${esc(ENCODER)}" vectors for the current batch, so ranking is off.`
    : m
      ? `Trained on ${m.n} ratings (${m.pos} likes, ${m.neg} dislikes/ignores). The Latest batch tab is ranked by predicted like probability.`
      : `Needs ≥${MIN_LABELED} rated papers with ≥${MIN_PER_CLASS} likes and ≥${MIN_PER_CLASS} dislikes/ignores (now ${lab.rows.length}: ${lab.pos} likes, ${lab.neg} dislikes/ignores). Until then the Latest batch tab is in random order.`;
  $view.innerHTML = `<div class="page">
    <div class="model"><b>Taste model</b> · ${esc(ENCODER)}<br>${modelHtml}<br>
      <button id="m-retrain">Retrain</button><button id="m-reset">Reset</button></div>
    <p class="note">Pick the categories you care about. Nothing selected = everything.</p>
    ${Object.entries(tree).map(([g, { title, subs }]) => {
      const codes = Object.keys(subs).sort();
      const n = codes.filter((c) => sel.has(c)).length;
      return `<details ${n ? "open" : ""}><summary><label><input type="checkbox" data-group="${esc(g)}" ${n === codes.length ? "checked" : ""}> ${esc(title)}</label> <small>${n}/${codes.length}</small></summary>
        ${codes.map((c) => `<label class="sub"><input type="checkbox" data-code="${esc(c)}" data-in="${esc(g)}" ${sel.has(c) ? "checked" : ""}> <b>${esc(c)}</b> ${subs[c] !== c ? esc(subs[c]) : ""}</label>`).join("")}
      </details>`;
    }).join("")}
  </div>`;
  $view.querySelectorAll("[data-group]").forEach((el) => {
    const boxes = [...$view.querySelectorAll(`[data-in="${CSS.escape(el.dataset.group)}"]`)];
    el.indeterminate = !el.checked && boxes.some((b) => b.checked);
  });
  $view.querySelector("#m-retrain").onclick = async () => { await retrain(); renderSettings(); };
  $view.querySelector("#m-reset").onclick = async () => {
    trainSeq++; state.model = null;
    await setSetting(`model:${ENCODER}`, null);
    updateStatus(); renderSettings();
  };
  $view.onchange = async (e) => {
    const t = e.target;
    if (t.dataset.group) {
      $view.querySelectorAll(`[data-in="${CSS.escape(t.dataset.group)}"]`).forEach((b) => (b.checked = t.checked));
    }
    state.categories = [...$view.querySelectorAll("[data-code]:checked")].map((b) => b.dataset.code);
    state.stale = true;
    await setSetting("categories", state.categories);
    renderSettings();
  };
}

const stableKey = (a) => { let h = 7; for (const ch of a.id) h = (h * 31 + ch.charCodeAt(0)) | 0; return h; };

async function renderLatest() {
  let batch;
  try {
    batch = await state.source.latest();
  } catch (e) {
    $view.innerHTML = `<div class="empty">Could not load the latest batch.<br><small>${esc(e.message)}</small><br><button id="retry">Retry</button></div>`;
    document.getElementById("retry").onclick = render;
    return;
  }
  state.latestDate = batch.date;
  updateStatus();
  const wanted = new Set(state.categories);
  const ratings = new Map((await getRated()).map((r) => [r.id, r.rating]));
  const rows = batch.papers.filter((p) => matches(p, wanted)).map((p) => ({ p, s: score(p) }));
  // model on: by predicted probability (papers without a vector last); off: stable pseudo-random order
  rows.sort(state.model ? (a, b) => (b.s ?? -1) - (a.s ?? -1) : (a, b) => stableKey(a.p) - stableKey(b.p));
  const item = ({ p, s }) => `<details><summary>
      <span class="t">${esc(p.title)}</span>
      ${s == null ? "" : `<span class="badge match">≈${Math.round(s * 100)}%</span>`}
      ${ratings.has(p.id) ? `<span class="badge">${esc(LABEL[ratings.get(p.id)])}</span>` : ""}
      <div class="meta">${esc(p.primary_category)} · ${esc(p.authors.split(";").slice(0, 3).join(","))}</div></summary>
      <div class="body"><p>${esc(p.abstract)}</p>
        <div class="chips">${p.categories.map((c) => `<span class="chip">${esc(c)}</span>`).join("")}</div>
        <p><a href="${esc(p.link)}" target="_blank" rel="noopener">arXiv page</a> · <a href="${esc(p.pdf_link)}" target="_blank" rel="noopener">PDF</a></p></div>
    </details>`;
  const shown = rows.slice(0, state.feedShown);
  $view.innerHTML = `<div class="page feed">
    <p class="note">${rows.length} papers in your categories · ${state.model ? "ranked by your taste model" : "random order (rate papers to train the model)"}</p>
    ${shown.map(item).join("") || `<p class="empty">No papers in your categories in this batch.</p>`}
    ${rows.length > shown.length ? `<button class="more">Show more (${rows.length - shown.length} left)</button>` : ""}
  </div>`;
  $view.querySelector(".more")?.addEventListener("click", () => { state.feedShown += FEED_PAGE; renderLatest(); });
}

/* ---------- routing ---------- */
async function render() {
  $view.onchange = null;
  document.querySelectorAll("[data-tab]").forEach((b) => b.classList.toggle("active", b.dataset.tab === state.tab));
  updateStatus();
  if (state.tab === "latest") {
    $view.innerHTML = `<div class="empty">Loading…</div>`;
    await renderLatest();
  } else if (state.tab === "rate") {
    if (state.stale) { state.queue = []; state.stale = false; }
    if (!state.queue.length) { $view.innerHTML = `<div class="empty">Loading…</div>`; await refill(); }
    renderRate();
  } else if (state.tab === "library") await renderLibrary();
  else await renderSettings();
}

document.addEventListener("click", (e) => {
  const t = e.target.closest("[data-tab]");
  if (t) { state.tab = t.dataset.tab; state.feedShown = FEED_PAGE; render(); }
});
document.addEventListener("keydown", (e) => {
  if (state.tab !== "rate" || document.querySelector(".sheet-bg")) return;
  const dir = { ArrowRight: "like", ArrowLeft: "dislike", ArrowUp: "superlike", ArrowDown: "ignore" }[e.key];
  if (dir) { e.preventDefault(); decide(dir); }
});

(async function init() {
  state.categories = await getSetting("categories", []);
  state.ratedIds = await getRatedIds();
  state.model = await getSetting(`model:${ENCODER}`, null);
  // first run: no categories chosen yet -> open settings (user can leave empty = everything)
  if (!(await getSetting("onboarded", false))) {
    state.tab = "settings";
    await setSetting("onboarded", true);
  }
  state.latestDate = await state.source.latestDate().catch(() => null);
  render();
  trainSoon();  // pick up any changes in labels since the last session (e.g. ignore now counts as 0)
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
})();
