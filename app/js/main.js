import { getSetting, setSetting, rateArticle, unrateArticle, getRated } from "./db.js";
import { BatchSource, matches } from "./source.js";
import { rankLatest, selectForTraining } from "./strategy.js";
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
const MIN_LABELED = 8, MIN_PER_CLASS = 2;
const LIST_PAGE = 50;

const state = {
  source: new BatchSource(),
  latestDate: null,
  onbStep: 0,            // onboarding slide: 0 welcome, 1 topics, 2 ready
  latestView: "cards",   // cards (tinder) | list (browse); persisted
  categories: [],        // user setting: selected category codes, e.g. "cs.LG"
  ratings: new Map(),    // id -> rating, for every rated paper
  tab: "latest",         // latest | explore | library | settings | intro | onboarding
  libFilter: "all",
  error: null,
  model: null,           // {encoder, w, b, n, pos, neg, trained_at}: p(like) = sigmoid(w·x + b)
};

const $view = document.getElementById("view");
const $status = document.getElementById("status");
const $back = document.getElementById("back-btn");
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
function updateStatus() {
  const b = state.latestDate ? `batch ${state.latestDate} · ` : "";
  $status.textContent = `${b}${state.ratings.size} rated${state.model ? " · model on" : ""}`;
}

function cardHtml(a, top, isLatest) {
  const date = (a.published || "").slice(0, 10);
  const p = isLatest ? score(a) : null;  // no score in Explore: avoid anchoring the labels
  const r = isLatest ? state.ratings.get(a.id) : null;
  const match = (p == null ? "" : ` · <span class="match">≈${Math.round(p * 100)}% like</span>`) +
    (r ? ` · <span class="badge">✓ ${esc(LABEL[r])}</span>` : "");
  return `<article class="card ${top ? "top" : "behind"}" data-id="${esc(a.id)}">
    <span class="stamp like">LIKE</span><span class="stamp dislike">NOPE</span><span class="stamp superlike">SUPER</span><span class="stamp ignore">IGNORE</span>
    <div class="meta">${esc(a.primary_category)} · ${esc(a.batch || date)}${match}</div>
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

const viewBar = () => `<div class="viewbar">${["cards", "list"].map((v) =>
  `<button data-view="${v}" class="${state.latestView === v ? "active" : ""}">${v === "cards" ? "Cards" : "List"}</button>`).join("")}</div>`;

function bindViewBar() {
  $view.querySelectorAll("[data-view]").forEach((b) => (b.onclick = async () => {
    state.latestView = b.dataset.view;
    await setSetting("latestView", state.latestView);
    render();
  }));
}

function renderDeck() {
  const latest = state.tab === "latest";
  const deck = decks.explore;
  if (state.error) {
    $view.innerHTML = `<div class="empty">Could not load articles.<br><small>${esc(state.error)}</small><br><button id="retry">Retry</button></div>`;
    document.getElementById("retry").onclick = () => { (latest ? ring : deck).stale = true; render(); };
    return;
  }
  const bar = latest ? viewBar() : "";
  const n = ring.papers.length;
  const [top, next] = latest ? [ring.papers[ring.i], n > 1 ? ring.papers[(ring.i + 1) % n] : null] : deck.queue;
  showBack();
  if (!top) {
    $view.innerHTML = bar + (latest
      ? `<div class="empty">No papers in the latest batch for your topics.<br><small>Change topics in ⚙ Settings, or come back after the next batch.</small></div>`
      : `<div class="empty">No unrated papers left in the recent batches for your topics.<br><small>Change topics in ⚙ Settings, or come back after the next batch.</small></div>`);
    bindViewBar();
    return;
  }
  $view.innerHTML = `${bar}
    <div class="deck">${next ? cardHtml(next, false, latest) : ""}${cardHtml(top, true, latest)}</div>
    <div class="actions">
      <button id="b-dislike" class="dislike" title="Dislike (←)">✕</button>
      <button id="b-ignore" class="ignore" title="Ignore (↓)">⊘</button>
      <button id="b-super" class="superlike" title="Super like (↑)">★</button>
      <button id="b-like" class="like" title="Like (→)">♥</button>
    </div>
    <div class="left">${latest ? `card ${ring.i + 1} of ${n}` : ""}</div>`;
  bindViewBar();
  attachSwipe($view.querySelector(".card.top"), { onDecision: decide, onTap: () => showSheet(top) });
  $view.querySelector("#b-dislike").onclick = () => decide("dislike");
  $view.querySelector("#b-ignore").onclick = () => decide("ignore");
  $view.querySelector("#b-super").onclick = () => decide("superlike");
  $view.querySelector("#b-like").onclick = () => decide("like");
}

/* Latest batch, browse mode: the same model ranking as the deck, but nothing is obligatory. */
const RATE_BTNS = [["like", "♥", "Like"], ["superlike", "★", "Super like"], ["dislike", "✕", "Dislike"]];

async function renderLatestList() {
  let batch;
  try {
    batch = await state.source.latest();
  } catch (e) {
    $view.innerHTML = `${viewBar()}<div class="empty">Could not load the latest batch.<br><small>${esc(e.message)}</small><br><button id="retry">Retry</button></div>`;
    document.getElementById("retry").onclick = render;
    bindViewBar();
    return;
  }
  state.latestDate = batch.date;
  updateStatus();
  const wanted = new Set(state.categories);
  const ratings = state.ratings;
  // order is fixed when the list is opened: it must not jump around while you read
  const ordered = rankLatest(batch.papers.filter((p) => matches(p, wanted)), score);
  const byId = new Map(ordered.map((p) => [p.id, p]));
  let shown = 0;

  const row = (p) => {
    const s = score(p), r = ratings.get(p.id);
    return `<details data-id="${esc(p.id)}" class="${r ? "rated" : ""}"><summary>
        <span class="t">${esc(p.title)}</span>
        ${s == null ? "" : `<span class="badge match">≈${Math.round(s * 100)}%</span>`}
        <span class="badge rbadge" ${r ? "" : "hidden"}>${r ? esc(LABEL[r]) : ""}</span>
        <div class="meta">${esc(p.primary_category)} · ${esc(p.authors.split(";").slice(0, 3).join(","))}</div></summary>
      <div class="body"><p>${esc(p.abstract)}</p>
        <div class="chips">${p.categories.map((c) => `<span class="chip">${esc(c)}</span>`).join("")}</div>
        <p><a href="${esc(p.link)}" target="_blank" rel="noopener">arXiv page</a> · <a href="${esc(p.pdf_link)}" target="_blank" rel="noopener">PDF</a></p>
        <div class="rate">${RATE_BTNS.map(([k, icon, name]) => `<button data-r="${k}" class="${r === k ? "active" : ""}">${icon} ${name}</button>`).join("")}</div>
      </div></details>`;
  };

  $view.innerHTML = `${viewBar()}<div class="page feed">
    <p class="note">${ordered.length} papers in your categories · ${state.model ? "ranked by your taste model" : "random order (rate papers to train the model)"}.
      Rating here is optional; tap a paper to read it.</p>
    <div id="rows"></div><button class="more" hidden></button></div>`;
  bindViewBar();
  const rows = $view.querySelector("#rows"), more = $view.querySelector(".more");
  const showMore = () => {
    rows.insertAdjacentHTML("beforeend", ordered.slice(shown, shown + LIST_PAGE).map(row).join(""));
    shown = Math.min(shown + LIST_PAGE, ordered.length);
    more.hidden = shown >= ordered.length;
    more.textContent = `Show more (${ordered.length - shown} left)`;
  };
  more.onclick = showMore;
  showMore();

  rows.addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-r]");
    if (!btn) return;
    const el = btn.closest("details"), p = byId.get(el.dataset.id), r = btn.dataset.r;
    if (ratings.get(p.id) === r) {  // tapping the active rating again removes it
      await unrateArticle(p.id);
      ratings.delete(p.id);
    } else {
      await rateArticle(toRecord(p), r);
      ratings.set(p.id, r);
      decks.explore.queue = decks.explore.queue.filter((a) => a.id !== p.id);
    }
    const cur = ratings.get(p.id);
    el.classList.toggle("rated", !!cur);
    const badge = el.querySelector(".rbadge");
    badge.hidden = !cur;
    badge.textContent = cur ? LABEL[cur] : "";
    el.querySelectorAll("[data-r]").forEach((b) => b.classList.toggle("active", b.dataset.r === cur));
    updateStatus();
    trainSoon();
  });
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
  return Object.entries(tree).map(([g, { title, subs }]) => {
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
  root.onchange = async (e) => {
    const t = e.target;
    if (t.dataset.group) root.querySelectorAll(`[data-in="${CSS.escape(t.dataset.group)}"]`).forEach((b) => (b.checked = t.checked));
    refreshTree(root);
    state.categories = [...root.querySelectorAll("[data-code]:checked")].map((b) => b.dataset.code);
    markStale();
    await setSetting("categories", state.categories);
    onChange?.();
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
      Like and dislike teach the app; ignore just skips the card. The arrow at the top left goes back one card.
      You can also browse the batch as a list; rating there is optional.</li>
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
      later in ⚙ Settings. Leave everything unchecked to see all papers.</p>
      <div id="tree">${treeHtml(tree, new Set(state.categories))}</div>
      <div class="onb-footer"><button class="link" id="onb-back">← Back</button>
        <span id="onb-count"></span><button class="primary" id="onb-next">Continue →</button></div></div>`;
    const count = () => { $view.querySelector("#onb-count").textContent = state.categories.length ? `${state.categories.length} selected` : "all topics"; };
    count();
    bindTree($view.querySelector("#tree"), count);
    onboardingNav(step, 0);
    $view.querySelector("#onb-next").onclick = async () => {
      await setSetting("onboarded", true);  // never show the setup again
      state.onbStep = 2;
      render();
    };
  } else {
    $view.innerHTML = `<div class="onb"><h2>You're all set! 🎉</h2>
      <p>You follow ${state.categories.length ? `${state.categories.length} topic${state.categories.length > 1 ? "s" : ""}` : "all topics"}.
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

function renderIntro() {
  $view.innerHTML = `<div class="onb"><h2>About ArxivRanger</h2>${introHtml()}
    <button class="primary" id="intro-close">Back to settings</button></div>`;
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
    <p class="note">Pick the topics you care about. Nothing selected = everything.</p>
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
  document.body.classList.toggle("onboarding", state.tab === "onboarding");  // hides nav + header icons
  document.querySelectorAll("[data-tab]").forEach((b) => b.classList.toggle("active", b.dataset.tab === state.tab));
  updateStatus();
  if (state.tab === "latest" && state.latestView === "list") {
    $view.innerHTML = `<div class="empty">Loading…</div>`;
    await renderLatestList();
  } else if (state.tab === "latest" || state.tab === "explore") {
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
  else if (state.tab === "library") await renderLibrary();
  else await renderSettings();
}

document.addEventListener("click", (e) => {
  const t = e.target.closest("[data-tab]");
  if (t) { state.tab = t.dataset.tab; render(); }
});
document.addEventListener("keydown", (e) => {
  if (!["latest", "explore"].includes(state.tab) || (state.tab === "latest" && state.latestView === "list") || document.querySelector(".sheet-bg")) return;
  const dir = { ArrowRight: "like", ArrowLeft: "dislike", ArrowUp: "superlike", ArrowDown: "ignore" }[e.key];
  if (dir) { e.preventDefault(); decide(dir); }
});

(async function init() {
  state.categories = await getSetting("categories", []);
  state.ratings = new Map((await getRated()).map((r) => [r.id, r.rating]));
  state.model = await getSetting(`model:${ENCODER}`, null);
  state.latestView = await getSetting("latestView", "cards");
  // first run: welcome -> choose topics -> ready (shown once; flag is set when topics are confirmed)
  if (!(await getSetting("onboarded", false))) state.tab = "onboarding";
  state.latestDate = await state.source.latestDate().catch(() => null);
  render();
  trainSoon();  // pick up any changes in labels since the last session (e.g. ignore now counts as 0)
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
})();
