import { getSetting, setSetting, rateArticle, unrateArticle, getRated } from "./db.js";
import { BatchSource, matches } from "./source.js";
import { rankLatest, selectForTraining } from "./strategy.js";
import { ENCODER } from "./config.js";
import { train, predict } from "./lr.js";
import { buildTree } from "./taxonomy.js";
import { attachSwipe, fling } from "./swipe.js";
import { authConfigured, getUser, onAuthChange, initAuth, renderSignInButton, signOut } from "./auth.js";
import { downloadBackup, parseBackup, applyBackup, eraseLocalData } from "./backup.js";

const QUEUE_TARGET = 100;
const QUEUE_LOW = 20;
const LABEL = { like: "Like", dislike: "Dislike", superlike: "Super like", ignore: "Ignore" };
// taste model training targets (soft labels are fine for logistic regression):
// dislike is the strongest negative, ignore (swipe down) is only mildly negative.
const Y = { like: 1, superlike: 1, ignore: 0.25, dislike: 0 };
const WEIGHT = { like: 1, superlike: 2, dislike: 1, ignore: 1 };
const MIN_LABELED = 8, MIN_PER_CLASS = 2;

const state = {
  source: new BatchSource(),
  latestDate: null,
  onbStep: 0,            // onboarding slide: 0 welcome, 1 topics, 2 ready
  categories: [],        // user setting: selected category codes, e.g. "cs.LG"
  ratings: new Map(),    // id -> rating, for every rated paper
  favs: new Map(),       // id -> article record (favourite articles, stored in settings "favs")
  hub: true,             // Latest tab shows the two-button hub until the user opens the deck
  tab: "latest",         // latest | explore | library | settings | intro | onboarding
  libFilter: "all",
  error: null,
  model: null,           // {encoder, w, b, n, pos, neg, trained_at}: p(like) = sigmoid(w·x + b)
};

// No zooming. The viewport meta + touch-action cover most browsers; iOS Safari ignores user-scalable=no,
// so its pinch gestures are blocked explicitly, plus Ctrl/Cmd + wheel/keys on desktop.
for (const t of ["gesturestart", "gesturechange", "gestureend"]) document.addEventListener(t, (e) => e.preventDefault());
document.addEventListener("touchmove", (e) => { if (e.touches.length > 1) e.preventDefault(); }, { passive: false });
document.addEventListener("wheel", (e) => { if (e.ctrlKey) e.preventDefault(); }, { passive: false });
document.addEventListener("keydown", (e) => { if ((e.ctrlKey || e.metaKey) && ["+", "=", "-", "0"].includes(e.key)) e.preventDefault(); });

// LaTeX in titles/abstracts ($...$, $$...$$, \(...\), \[...\]) is rendered with KaTeX (vendored in vendor/katex).
// Broken or unsupported TeX stays visible as plain grey text instead of throwing.
const MATH = {
  delimiters: [
    { left: "$$", right: "$$", display: true }, { left: "\\[", right: "\\]", display: true },
    { left: "\\(", right: "\\)", display: false }, { left: "$", right: "$", display: false },
  ],
  throwOnError: false, errorColor: "#94a3b8", strict: "ignore",
};
function math(el) {
  if (el && typeof window.renderMathInElement === "function") {
    try { window.renderMathInElement(el, MATH); } catch { /* leave the raw text */ }
  }
}

const $view = document.getElementById("view");
const $status = document.getElementById("status");
const $back = document.getElementById("back-btn");
// Links come from the exported batches (arXiv): only http(s) URLs may end up in href/src, whatever the data says.
const safeUrl = (u) => (/^https?:\/\//i.test(String(u ?? "")) ? String(u) : "#");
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

/* ---------- decks ---------- */
// explore: a queue drawn by strategy.js to train the model; every swipe is stored, the corner button undoes the last one.
// latest: a ring over the whole newest batch (user's categories), ordered by the model. Cards are never removed:
//   like / dislike / super like store a rating and move on, ignore only moves on (nothing stored: as if the card
//   was never seen), the corner button steps back one card. After a full cycle the ring is re-ordered with the
//   current model.
const decks = { explore: { queue: [], last: null, stale: true } };
const ring = { papers: [], i: 0, stale: true };
const markStale = () => { decks.explore.stale = true; ring.stale = true; };

async function loadRing() {
  try {
    const { date, papers } = await state.source.latest();
    state.latestDate = date;
    const wanted = new Set(state.categories);
    ring.papers = rankLatest(papers.filter((p) => matches(p, wanted)), score);
    ring.i = 0;
    state.error = null;
  } catch (e) {
    state.error = e.message;
  }
}

function ringStep(delta) {
  const n = ring.papers.length;
  if (!n) return;
  ring.i = (ring.i + delta + n) % n;
  if (delta > 0 && ring.i === 0 && n > 1) ring.papers = rankLatest(ring.papers, score);  // new cycle, updated model
}

/* ---------- explore queue ---------- */
let refilling = null;
function refill() {
  if (decks.explore.queue.length >= QUEUE_LOW) return Promise.resolve();
  refilling ??= (async () => {
    try {
      const exclude = new Set([...state.ratings.keys(), ...decks.explore.queue.map((a) => a.id)]);
      const pool = await state.source.candidates({ categories: state.categories, exclude });
      const q = decks.explore.queue;
      q.push(...selectForTraining(pool, { count: QUEUE_TARGET - q.length, model: state.model }));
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
async function saveRating(article, dir) {
  state.ratings.set(article.id, dir);
  decks.explore.queue = decks.explore.queue.filter((a) => a.id !== article.id);
  await rateArticle(toRecord(article), dir);
  trainSoon();
}

let busy = false;
function decide(dir) {
  const latest = state.tab === "latest";
  const article = latest ? ring.papers[ring.i] : decks.explore.queue[0];
  const card = document.querySelector(".card.top");
  if (!article || !card || busy) return;
  busy = true;
  const rect = new DOMMatrixReadOnly(getComputedStyle(card).transform);
  fling(card, dir, rect.m41, rect.m42, async () => {
    if (latest) {
      if (dir !== "ignore") await saveRating(article, dir);  // ignore in Latest: nothing stored, just the next card
      ringStep(1);
    } else {
      decks.explore.queue.shift();
      decks.explore.last = article;
      await saveRating(article, dir);
      await refill();
    }
    busy = false;
    render();
  });
}

// corner button: Latest = previous card in the ring; Explore = undo the last rating (one level)
async function stepBack() {
  if (busy) return;
  if (state.tab === "latest") { ringStep(-1); return render(); }
  const d = decks.explore;
  if (!d.last) return;
  const a = d.last;
  d.last = null;
  await unrateArticle(a.id);
  state.ratings.delete(a.id);
  d.queue.unshift(a);
  trainSoon();
  render();
}
$back.onclick = stepBack;

const ICON_UNDO = `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>`;
const ICON_PREV = `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/></svg>`;

function showBack() {
  const latest = state.tab === "latest";
  $back.hidden = false;
  $back.innerHTML = latest ? ICON_PREV : ICON_UNDO;
  $back.title = latest ? "Previous card" : "Undo last rating";
  $back.disabled = latest ? ring.papers.length < 2 : !decks.explore.last;
}

/* ---------- views ---------- */
const shortDate = (iso) => new Date(iso + "T12:00:00").toLocaleDateString("en", { month: "short", day: "numeric" });

function updateStatus() {
  // the batch date only matters in Latest; short ("Dec 3") so it always fits a phone header
  const b = state.tab === "latest" && state.latestDate ? `${shortDate(state.latestDate)} · ` : "";
  $status.textContent = `${b}${state.ratings.size} rated${state.model ? " · model on" : ""}`;
}

const starBtn = (id) => `<button class="fav ${state.favs.has(id) ? "on" : ""}" data-fav="${esc(id)}" title="Favourite" aria-label="Favourite">★</button>`;

async function toggleFav(article) {
  const { vec, embeddings, ...rec } = article;
  if (state.favs.has(rec.id)) state.favs.delete(rec.id);
  else state.favs.set(rec.id, { ...rec, faved_at: new Date().toISOString() });
  await setSetting("favs", [...state.favs.values()]);
  document.querySelectorAll(`.fav[data-fav="${CSS.escape(rec.id)}"]`).forEach((b) => b.classList.toggle("on", state.favs.has(rec.id)));
}

function cardHtml(a, role, isLatest) {  // role: top | b1 | b2 (cards peeking out behind the top one)
  const date = (a.published || "").slice(0, 10);
  const p = isLatest ? score(a) : null;  // no score in Explore: avoid anchoring the labels
  const r = isLatest ? state.ratings.get(a.id) : null;
  const match = (p == null ? "" : ` · <span class="match">≈${Math.round(p * 100)}% like</span>`) +
    (r ? ` · <span class="badge">✓ ${esc(LABEL[r])}</span>` : "");
  return `<article class="card ${role === "top" ? "top" : `behind ${role}`}" data-id="${esc(a.id)}">
    <span class="stamp like">LIKE</span><span class="stamp dislike">NOPE</span><span class="stamp superlike">SUPER</span><span class="stamp ignore ${isLatest ? "next" : ""}">${isLatest ? "NEXT" : "IGNORE"}</span>
    ${starBtn(a.id)}<div class="meta">${esc(a.primary_category)} · ${esc(a.batch || date)}${match}</div>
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
    ${starBtn(a.id)}<h2>${esc(a.title)}</h2>
    <div class="authors">${esc(a.authors)}</div>
    <p>${esc(a.abstract)}</p>
    <div class="chips">${a.categories.map((c) => `<span class="chip">${esc(c)}</span>`).join("")}</div>
    <p><a href="${esc(safeUrl(a.link))}" target="_blank" rel="noopener">arXiv page</a> · <a href="${esc(safeUrl(a.pdf_link))}" target="_blank" rel="noopener">PDF</a></p>
    <button class="close">Close</button></div>`;
  el.addEventListener("click", (e) => {
    // close: backdrop, Close button, or a second tap on the text (links and text selection don't count)
    const f = e.target.closest(".fav");
    if (f) return void toggleFav(a);
    if (e.target.closest("a")) return;
    if (String(getSelection())) return;
    el.remove();
  });
  document.body.append(el);
  math(el);
}

function renderDeck() {
  const latest = state.tab === "latest";
  const deck = decks.explore;
  if (state.error) {
    $view.innerHTML = `<div class="empty">Could not load articles.<br><small>${esc(state.error)}</small><br><button id="retry">Retry</button></div>`;
    document.getElementById("retry").onclick = () => { (latest ? ring : deck).stale = true; render(); };
    return;
  }
  const n = ring.papers.length;
  const top = latest ? ring.papers[ring.i] : deck.queue[0];
  // the next two papers are rendered for real, stacked behind the top card (their edges peek out bottom-right)
  const [b1, b2] = latest ? [1, 2].map((k) => (k < n ? ring.papers[(ring.i + k) % n] : null)) : [deck.queue[1], deck.queue[2]];
  showBack();
  if (!top) {
    $view.innerHTML = latest
      ? `<div class="empty">No papers in the latest batch for your topics.<br><small>Change topics in ⚙ Settings, or come back after the next batch.</small></div>`
      : `<div class="empty">No unrated papers left in the recent batches for your topics.<br><small>Change topics in ⚙ Settings, or come back after the next batch.</small></div>`;
    return;
  }
  $view.innerHTML = `
    <div class="deck">${b2 ? cardHtml(b2, "b2", latest) : ""}${b1 ? cardHtml(b1, "b1", latest) : ""}${cardHtml(top, "top", latest)}</div>
    <div class="actions">
      <button id="b-dislike" class="dislike" title="Dislike (←)">✕</button>
      <button id="b-ignore" class="ignore ${latest ? "next" : ""}" title="${latest ? "Next (↓)" : "Ignore (↓)"}">${latest ? "↓" : "⊘"}</button>
      <button id="b-super" class="superlike" title="Super like (↑)">★</button>
      <button id="b-like" class="like" title="Like (→)">♥</button>
    </div>
    <div class="left">${latest ? `card ${ring.i + 1} of ${n}` : ""}</div>`;
  math($view.querySelector(".deck"));
  attachSwipe($view.querySelector(".card.top"), { onDecision: decide, onTap: () => showSheet(top) });
  const fav = $view.querySelector(".card.top .fav");
  fav.addEventListener("pointerdown", (e) => e.stopPropagation());  // don't start a swipe / open details
  fav.addEventListener("click", (e) => { e.stopPropagation(); toggleFav(top); });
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
    <button id="export">Export ratings only (JSON)</button>
    ${shown.map((a) => `<div class="item" data-id="${esc(a.id)}">
        <a href="${esc(safeUrl(a.link))}" target="_blank" rel="noopener">${esc(a.title)}</a>
        <div class="meta">${esc(a.primary_category)} · rated ${esc(a.rated_at.slice(0, 10))}</div>
        <div class="rate">${["superlike", "like", "dislike", "ignore"].map((r) => `<button data-rate="${r}" class="${a.rating === r ? "active" : ""}">${LABEL[r]}</button>`).join("")}<button data-rate="none">Remove</button></div>
      </div>`).join("") || `<p class="empty">Nothing here yet.</p>`}
  </div>`;
  math($view);
  $view.querySelectorAll("[data-filter]").forEach((b) => (b.onclick = () => { state.libFilter = b.dataset.filter; renderLibrary(); }));
  $view.querySelector("#export").onclick = () => {
    const url = URL.createObjectURL(new Blob([JSON.stringify(all.map(({ embeddings, ...a }) => a), null, 2)], { type: "application/json" }));
    Object.assign(document.createElement("a"), { href: url, download: "arxivranger-ratings.json" }).click();
    URL.revokeObjectURL(url);
  };
  $view.querySelectorAll(".item [data-rate]").forEach((b) => (b.onclick = async () => {
    const id = b.closest(".item").dataset.id;
    const art = all.find((a) => a.id === id);
    if (b.dataset.rate === "none") { await unrateArticle(id); state.ratings.delete(id); }
    else { await rateArticle(art, b.dataset.rate); state.ratings.set(id, b.dataset.rate); }
    decks.explore.stale = true;
    trainSoon();
    renderLibrary();
    updateStatus();
  }));
}

/* ---------- category tree (settings + onboarding) ---------- */
function treeHtml(tree, sel) {
  const tools = `<div class="tree-tools"><button class="link" data-all="1">Select all</button><button class="link" data-all="0">Clear all</button></div>`;
  return tools + Object.entries(tree).map(([g, { title, subs }]) => {
    const codes = Object.keys(subs).sort();
    const n = codes.filter((c) => sel.has(c)).length;
    return `<details ${n ? "open" : ""}><summary><label><input type="checkbox" data-group="${esc(g)}"> ${esc(title)}</label> <small class="cnt"></small></summary>
      ${codes.map((c) => `<label class="sub"><input type="checkbox" data-code="${esc(c)}" data-in="${esc(g)}" ${sel.has(c) ? "checked" : ""}> <b>${esc(c)}</b> ${subs[c] !== c ? esc(subs[c]) : ""}</label>`).join("")}
    </details>`;
  }).join("");
}

// update group checkboxes / counters in place (no re-render: keeps scroll position and open groups)
function refreshTree(root) {
  root.querySelectorAll("details").forEach((d) => {
    const boxes = [...d.querySelectorAll("[data-code]")], n = boxes.filter((b) => b.checked).length;
    const g = d.querySelector("[data-group]");
    g.checked = n === boxes.length;
    g.indeterminate = n > 0 && n < boxes.length;
    d.querySelector(".cnt").textContent = `${n}/${boxes.length}`;
  });
}

function bindTree(root, onChange) {
  refreshTree(root);
  const save = async () => {
    refreshTree(root);
    state.categories = [...root.querySelectorAll("[data-code]:checked")].map((b) => b.dataset.code);
    markStale();
    await setSetting("categories", state.categories);
    onChange?.();
  };
  root.onchange = (e) => {
    const t = e.target;
    if (t.dataset.group) root.querySelectorAll(`[data-in="${CSS.escape(t.dataset.group)}"]`).forEach((b) => (b.checked = t.checked));
    return save();
  };
  root.onclick = (e) => {
    const b = e.target.closest("[data-all]");
    if (!b) return;
    root.querySelectorAll("[data-code]").forEach((c) => (c.checked = b.dataset.all === "1"));
    return save();
  };
}

async function loadTree() {
  let extra = [];
  try { extra = await state.source.knownCategories(); } catch { /* offline: static taxonomy only */ }
  return buildTree(extra);
}

/* ---------- intro / onboarding ---------- */
const introHtml = () => `
  <p>ArxivRanger helps you keep up with new arXiv papers. Every weekday arXiv announces a fresh batch of
  thousands of papers; the app learns what <b>you</b> like and puts the best matches first.</p>
  <ul class="intro">
    <li><b>Explore</b>: swipe through recent papers to teach the app your taste.<br>
      <span class="keys">→ ♥ like &nbsp; ← ✕ dislike &nbsp; ↑ ★ super like &nbsp; ↓ ⊘ ignore</span></li>
    <li><b>Latest</b>: the newest batch from your topics, best predicted matches first, in an endless loop.
      Like and dislike teach the app; swiping down just shows the next card. The arrow at the top left goes back one card.
</li>
  </ul>
  <p class="note">Everything runs on your device: your ratings and the taste model are stored only in this browser
  and are never sent anywhere.</p>`;

function onboardingNav(step, back) {
  $view.querySelector("#onb-back")?.addEventListener("click", () => { state.onbStep = back; render(); });
}

async function renderOnboarding() {
  const step = state.onbStep;
  if (step === 0) {
    $view.innerHTML = `<div class="onb"><h2>Welcome to ArxivRanger! 👋</h2>${introHtml()}
      <button class="primary" id="onb-next">Choose your topics →</button></div>`;
    $view.querySelector("#onb-next").onclick = () => { state.onbStep = 1; render(); };
  } else if (step === 1) {
    const tree = await loadTree();
    $view.innerHTML = `<div class="onb tree"><h2>Choose your topics</h2>
      <p class="note">Pick the arXiv topics and subtopics you want to follow. You can change this at any time
      later in ⚙ Settings. Nothing selected means no papers.</p>
      <div id="tree">${treeHtml(tree, new Set(state.categories))}</div>
      <div class="onb-footer"><button class="link" id="onb-back">← Back</button>
        <span id="onb-count"></span><button class="primary" id="onb-next">Continue →</button></div></div>`;
    const count = () => { $view.querySelector("#onb-count").textContent = state.categories.length ? `${state.categories.length} selected` : "none: you will see no papers"; };
    count();
    bindTree($view.querySelector("#tree"), count);
    onboardingNav(step, 0);
    $view.querySelector("#onb-next").onclick = async () => {
      await setSetting("onboarded", true);  // never show the setup again
      if (state.latestDate) await setSetting("seenBatch", state.latestDate);
      state.onbStep = 2;
      render();
    };
  } else {
    $view.innerHTML = `<div class="onb"><h2>You're all set! 🎉</h2>
      <p>You follow ${state.categories.length ? `${state.categories.length} topic${state.categories.length > 1 ? "s" : ""}` : "no topics yet (you will see no papers)"}.
      You can change them any time in ⚙ Settings, and re-read the introduction there too.</p>
      <p>The more you swipe, the better the ranking gets. Where do you want to start?</p>
      <div class="two">
        <button class="primary" data-go="explore">Explore<small>Train the app with a few swipes (recommended first)</small></button>
        <button class="primary alt" data-go="latest">Latest<small>Today's papers (random order until the app knows your taste)</small></button>
      </div><button class="link" id="onb-back">← Back</button></div>`;
    onboardingNav(step, 1);
    $view.querySelectorAll("[data-go]").forEach((b) => (b.onclick = () => { state.tab = b.dataset.go; render(); }));
  }
}

function renderNewBatch() {
  $view.innerHTML = `<div class="onb center"><div class="big">📬</div><h2>New batch dropped!</h2>
    <p>Fresh arXiv papers from <b>${esc(shortDate(state.latestDate))}</b> are in, ranked for you.</p>
    <button class="primary" data-go="latest">Open Latest batch →</button>
    <button class="link" data-go="explore">Not now</button></div>`;
  $view.querySelectorAll("[data-go]").forEach((b) => (b.onclick = () => { state.tab = b.dataset.go; state.hub = false; render(); }));
}

function toast(msg) {
  const t = Object.assign(document.createElement("div"), { className: "toast", textContent: msg });
  document.body.append(t);
  setTimeout(() => t.remove(), 5000);
}

function showSettingsMenu() {
  if (document.querySelector(".sheet-bg")) return;
  const el = document.createElement("div");
  el.className = "sheet-bg";
  el.innerHTML = `<div class="sheet"><h2>Settings</h2>
    <button class="menu-item" data-open="topics">Topics &amp; subtopics<small>Choose which arXiv sections you follow</small></button>
    <button class="menu-item" data-open="favs">Favourite articles ★<small>${state.favs.size} saved</small></button>
    <button class="menu-item" data-open="account">Account<small>${getUser() ? esc(getUser().name || getUser().email) : "Optional: sign in with Google"}</small></button>
    <button class="menu-item" data-open="backup">Backup &amp; data<small>Full backup, restore, erase this device</small></button>
    <button class="close">Close</button></div>`;
  el.addEventListener("click", (e) => {
    if (e.target === el || e.target.classList.contains("close")) el.remove();
    const o = e.target.closest("[data-open]");
    if (o) { el.remove(); state.tab = { favs: "favs", account: "account", backup: "backup" }[o.dataset.open] ?? "settings"; render(); }  // "settings" tab = the topics page
  });
  document.body.append(el);
}

async function renderHub() {
  const liked = await likedFromLatest();
  $view.innerHTML = `<div class="hub">
    <button class="hub-btn" id="hub-latest">Go to the latest batch<small>${state.latestDate ? esc(shortDate(state.latestDate)) + " · swipe through it" : "swipe through it"}</small></button>
    <button class="hub-btn alt" id="hub-liked">Liked from the latest batch<small>${liked.length} article${liked.length === 1 ? "" : "s"}</small></button>
  </div>`;
  $view.querySelector("#hub-latest").onclick = () => { state.hub = false; render(); };
  $view.querySelector("#hub-liked").onclick = () => { state.tab = "likedbatch"; render(); };
}

async function likedFromLatest() {
  return (await getRated()).filter((r) => (r.rating === "like" || r.rating === "superlike") && r.batch === state.latestDate)
    .sort((a, b) => b.rated_at.localeCompare(a.rated_at));
}

function listHtml(items, extra = (a) => "") {
  return items.map((a) => `<div class="item" data-id="${esc(a.id)}">
    <div class="item-top"><a href="${esc(safeUrl(a.link))}" target="_blank" rel="noopener">${esc(a.title)}</a>${starBtn(a.id)}</div>
    <div class="meta">${esc(a.primary_category)} · ${esc(extra(a))}</div></div>`).join("");
}

function bindStars(items) {
  $view.querySelectorAll(".item .fav").forEach((b) => (b.onclick = () => toggleFav(items.find((a) => a.id === b.dataset.fav))));
}

async function renderLikedBatch() {
  const items = await likedFromLatest();
  $view.innerHTML = `<div class="page"><button class="link" id="lb-back">← Latest</button>
    <h2>Liked from the latest batch${state.latestDate ? ` (${esc(shortDate(state.latestDate))})` : ""}</h2>
    ${listHtml(items, (a) => `${a.rating === "superlike" ? "★ super liked" : "liked"}`) || `<p class="empty">Nothing liked yet. Swipe right on papers in the latest batch.</p>`}</div>`;
  $view.querySelector("#lb-back").onclick = () => { state.tab = "latest"; state.hub = true; render(); };
  bindStars(items);
  math($view);
}

async function renderFavs() {
  const items = [...state.favs.values()].sort((a, b) => b.faved_at.localeCompare(a.faved_at));
  $view.innerHTML = `<div class="page"><h2>Favourite articles</h2>
    ${listHtml(items, (a) => `saved ${(a.faved_at || "").slice(0, 10)}`) || `<p class="empty">No favourites yet. Tap the ★ on a paper to save it here.</p>`}</div>`;
  bindStars(items);
  math($view);
}

function renderAccount() {
  const u = getUser();
  let body;
  if (!authConfigured()) {
    body = `<p class="note">Sign-in is not set up for this copy of the app. Everything works without it.</p>`;
  } else if (u) {
    const avatar = /^https:\/\//i.test(u.avatar_url || "") ? `<img class="avatar" src="${esc(u.avatar_url)}" alt="" referrerpolicy="no-referrer">` : "";
    body = `<div class="account">${avatar}<div><b>${esc(u.name || "Signed in")}</b><br><span class="meta">${esc(u.email || "")}</span></div></div>
      <button id="sign-out">Sign out</button>
      <p class="note">Signing out never deletes anything on this device. Your ratings and model stay here.</p>`;
  } else {
    body = `<p class="note">Sign in with Google to get ready for syncing between your devices. Optional: the app is fully usable without it,
      and nothing changes on this device when you sign in.</p><div id="gis"></div><p class="note" id="auth-msg"></p>`;
  }
  $view.innerHTML = `<div class="page"><h2>Account</h2>${body}</div>`;
  $view.querySelector("#sign-out")?.addEventListener("click", async () => { await signOut(); toast("Signed out. Your data on this device is untouched."); });
  const g = $view.querySelector("#gis");
  if (g) renderSignInButton(g, (m) => { const el = $view.querySelector("#auth-msg"); if (el) el.textContent = m; toast(m); });
}

const confirmSheet = (html, buttons) => new Promise((resolve) => {
  const el = document.createElement("div");
  el.className = "sheet-bg";
  el.innerHTML = `<div class="sheet confirm">${html}<div class="confirm-btns">${buttons.map(([v, label, cls]) => `<button class="${cls || ""}" data-v="${v}">${label}</button>`).join("")}</div></div>`;
  el.addEventListener("click", (e) => {
    const b = e.target.closest("[data-v]");
    if (b || e.target === el) { el.remove(); resolve(b ? b.dataset.v : "cancel"); }
  });
  document.body.append(el);
});

async function renderBackup() {
  $view.innerHTML = `<div class="page"><h2>Backup &amp; data</h2>
    <p class="note">A full backup is one file with your ratings (with their embeddings), favourites, topics and the taste model. Sign-in data is never included.
      Use it to move to another device or browser, or before the app moves to a new address.</p>
    <button class="primary" id="bk-export">Export data (full backup)</button>
    <button class="primary alt" id="bk-import">Import data…</button>
    <input type="file" id="bk-file" accept="application/json,.json" hidden>
    <p class="note" id="bk-msg"></p>
    <h3>Danger zone</h3>
    <button class="danger" id="bk-erase">Erase data on this device</button></div>`;
  $view.querySelector("#bk-export").onclick = async () => { try { await downloadBackup(); toast("Backup downloaded."); } catch (e) { toast(`Export failed: ${e.message}`); } };
  const file = $view.querySelector("#bk-file");
  $view.querySelector("#bk-import").onclick = () => file.click();
  file.onchange = async () => {
    const f = file.files[0];
    file.value = "";
    if (!f) return;
    let data;
    try { data = parseBackup(await f.text()); } catch (e) { return toast(e.message); }
    const favs = (data.settings.favs ?? []).length;
    const choice = await confirmSheet(
      `<h2>Import backup?</h2><p>The file has <b>${data.articles.length}</b> rated papers and <b>${favs}</b> favourites${data.exported_at ? ` (exported ${esc(data.exported_at.slice(0, 10))})` : ""}.${data.skipped ? ` ${data.skipped} unreadable entries are skipped.` : ""}</p>
       <p><b>Merge</b> keeps what is on this device and adds the file's data (the newer rating of a paper wins).<br>
       <b>Replace</b> deletes everything on this device first.</p>`,
      [["merge", "Merge", "primary"], ["replace", "Replace all", "danger"], ["cancel", "Cancel"]]);
    if (choice === "cancel") return;
    try { await applyBackup(data, choice); } catch (e) { return toast(`Import failed: ${e.message}`); }
    toast("Import done. Reloading…");
    setTimeout(() => location.reload(), 600);
  };
  $view.querySelector("#bk-erase").onclick = async () => {
    const ok = await confirmSheet(`<h2>Erase data on this device?</h2><p>This deletes all your ratings, favourites, topics and the taste model from this browser. It cannot be undone. Export a backup first if you might want it back. You stay signed in.</p>`,
      [["erase", "Erase everything", "danger"], ["cancel", "Cancel"]]);
    if (ok !== "erase") return;
    await eraseLocalData();
    location.reload();
  };
}

function renderIntro() {
  $view.innerHTML = `<div class="onb"><h2>About ArxivRanger</h2>${introHtml()}
    <button class="primary" id="intro-close">Back</button></div>`;
  $view.querySelector("#intro-close").onclick = () => { state.tab = "settings"; render(); };
}

async function renderSettings() {
  const tree = await loadTree();
  const lab = await labeled();
  const m = state.model;
  const modelHtml = !state.source.encoder
    ? `No "${esc(ENCODER)}" vectors for the current batch, so ranking is off.`
    : m
      ? `Trained on ${m.n} ratings (${m.pos} likes, ${m.neg} dislikes/ignores). Latest is ranked by predicted like probability.`
      : `Needs ≥${MIN_LABELED} rated papers with ≥${MIN_PER_CLASS} likes and ≥${MIN_PER_CLASS} dislikes/ignores (now ${lab.rows.length}: ${lab.pos} likes, ${lab.neg} dislikes/ignores). Until then Latest is in random order.`;
  $view.innerHTML = `<div class="page">
    <button id="show-intro" class="link">ⓘ Show introduction</button>
    <p class="note">Pick the topics you care about. Nothing selected = no papers.</p>
    <div id="tree">${treeHtml(tree, new Set(state.categories))}</div>
    <div class="model"><b>Taste model</b> · ${esc(ENCODER)}<br>${modelHtml}<br>
      <button id="m-retrain">Retrain</button><button id="m-reset">Reset</button></div>
  </div>`;
  bindTree($view.querySelector("#tree"));
  $view.querySelector("#show-intro").onclick = () => { state.tab = "intro"; render(); };
  $view.querySelector("#m-retrain").onclick = async () => { await retrain(); renderSettings(); };
  $view.querySelector("#m-reset").onclick = async () => {
    trainSeq++; state.model = null;
    await setSetting(`model:${ENCODER}`, null);
    updateStatus(); renderSettings();
  };
}

/* ---------- routing ---------- */
async function render() {
  $view.onchange = null;
  $back.hidden = true;  // shown by renderDeck on the two swipe tabs
  document.body.classList.toggle("onboarding", state.tab === "onboarding" || state.tab === "newbatch");  // hides nav + header icons
  document.querySelectorAll("[data-tab]").forEach((b) => b.classList.toggle("active", b.dataset.tab === state.tab));
  updateStatus();
  if (state.tab === "latest" && state.hub) await renderHub();
  else if (state.tab === "likedbatch") await renderLikedBatch();
  else if (state.tab === "favs") await renderFavs();
  else if (state.tab === "account") renderAccount();
  else if (state.tab === "backup") await renderBackup();
  else if (state.tab === "latest" || state.tab === "explore") {
    const latest = state.tab === "latest", d = decks.explore;
    if (latest ? ring.stale : d.stale || !d.queue.length) {
      $view.innerHTML = `<div class="empty">Loading…</div>`;
      if (latest) await loadRing();
      else { d.queue = []; await refill(); }
      (latest ? ring : d).stale = false;
    }
    renderDeck();
  } else if (state.tab === "onboarding") await renderOnboarding();
  else if (state.tab === "intro") renderIntro();
  else if (state.tab === "newbatch") renderNewBatch();
  else if (state.tab === "library") await renderLibrary();
  else await renderSettings();
}

document.addEventListener("click", (e) => {
  if (e.target.closest("#open-settings")) return showSettingsMenu();
  const t = e.target.closest("[data-tab]");
  if (t) { if (t.dataset.tab === "latest") state.hub = true; state.tab = t.dataset.tab; render(); }
});
document.addEventListener("keydown", (e) => {
  if (!["latest", "explore"].includes(state.tab) || (state.tab === "latest" && state.hub) || document.querySelector(".sheet-bg")) return;
  const dir = { ArrowRight: "like", ArrowLeft: "dislike", ArrowUp: "superlike", ArrowDown: "ignore" }[e.key];
  if (dir) { e.preventDefault(); decide(dir); }
});

onAuthChange(() => { if (state.tab === "account") renderAccount(); });

(async function init() {
  await initAuth();
  state.categories = await getSetting("categories", []);
  state.favs = new Map((await getSetting("favs", [])).map((a) => [a.id, a]));
  state.ratings = new Map((await getRated()).map((r) => [r.id, r.rating]));
  state.model = await getSetting(`model:${ENCODER}`, null);
  // first run: welcome -> choose topics -> ready (shown once; flag is set when topics are confirmed)
  if (!(await getSetting("onboarded", false))) state.tab = "onboarding";
  state.latestDate = await state.source.latestDate().catch(() => null);
  // returning user, batch they haven't seen yet: "new batch" splash instead of the last tab
  const seen = await getSetting("seenBatch", null);
  if (state.tab !== "onboarding" && state.latestDate && seen !== state.latestDate) state.tab = "newbatch";
  if (state.latestDate) setSetting("seenBatch", state.latestDate).catch(() => {});
  render();
  trainSoon();  // pick up any changes in labels since the last session (e.g. ignore now counts as 0)
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
})();
