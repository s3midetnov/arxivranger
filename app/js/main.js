import { getSetting, setSetting, rateArticle, unrateArticle, getRated, getRatedIds } from "./db.js";
import { LatestBatchSource } from "./source.js";
import { buildTree } from "./taxonomy.js";
import { attachSwipe, fling } from "./swipe.js";

const QUEUE_TARGET = 100;
const QUEUE_LOW = 20;
const LABEL = { like: "Like", dislike: "Dislike", superlike: "Super like" };

const state = {
  source: new LatestBatchSource(),
  categories: [],        // user setting: selected category codes, e.g. "cs.LG"
  ratedIds: new Set(),
  queue: [],
  last: null,            // last decision, for undo
  tab: "swipe",
  libFilter: "all",
  stale: false,          // settings changed -> rebuild queue
  error: null,
};

const $view = document.getElementById("view");
const $status = document.getElementById("status");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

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
    await rateArticle(article, dir);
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
  state.queue.unshift(Object.fromEntries(Object.entries(a).filter(([k]) => k !== "rating" && k !== "rated_at")));
  render();
}

/* ---------- views ---------- */
function updateStatus() {
  const b = state.source.announced ? `batch ${state.source.announced} · ` : "";
  $status.textContent = `${b}${state.ratedIds.size} rated`;
}

function cardHtml(a, top) {
  const date = (a.published || "").slice(0, 10);
  return `<article class="card ${top ? "top" : "behind"}" data-id="${esc(a.id)}">
    <span class="stamp like">LIKE</span><span class="stamp dislike">NOPE</span><span class="stamp superlike">SUPER</span>
    <div class="meta">${esc(a.primary_category)} · ${esc(date)}</div>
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

function renderSwipe() {
  if (state.error) {
    $view.innerHTML = `<div class="empty">Could not load articles.<br><small>${esc(state.error)}</small><br><button id="retry">Retry</button></div>`;
    document.getElementById("retry").onclick = async () => { await refill(); render(); };
    return;
  }
  if (!state.queue.length) {
    $view.innerHTML = `<div class="empty">No articles left for your categories.<br><small>Change categories in Settings, or come back after the next batch.</small></div>`;
    return;
  }
  const [top, next] = state.queue;
  $view.innerHTML = `
    <div class="deck">${next ? cardHtml(next, false) : ""}${cardHtml(top, true)}</div>
    <div class="actions">
      <button id="undo" title="Undo" ${state.last ? "" : "disabled"}>↺</button>
      <button id="b-dislike" class="dislike" title="Dislike (←)">✕</button>
      <button id="b-super" class="superlike" title="Super like (↑)">★</button>
      <button id="b-like" class="like" title="Like (→)">♥</button>
    </div>`;
  attachSwipe($view.querySelector(".card.top"), { onDecision: decide, onTap: () => showSheet(top) });
  $view.querySelector("#undo").onclick = undo;
  $view.querySelector("#b-dislike").onclick = () => decide("dislike");
  $view.querySelector("#b-super").onclick = () => decide("superlike");
  $view.querySelector("#b-like").onclick = () => decide("like");
}

async function renderLibrary() {
  const all = (await getRated()).sort((a, b) => b.rated_at.localeCompare(a.rated_at));
  const shown = state.libFilter === "all" ? all : all.filter((a) => a.rating === state.libFilter);
  const filters = ["all", "superlike", "like", "dislike"]
    .map((f) => `<button class="${f === state.libFilter ? "active" : ""}" data-filter="${f}">${f === "all" ? "All" : LABEL[f]} (${f === "all" ? all.length : all.filter((a) => a.rating === f).length})</button>`).join("");
  $view.innerHTML = `<div class="page">
    <div class="filters">${filters}</div>
    <button id="export">Export JSON</button>
    ${shown.map((a) => `<div class="item" data-id="${esc(a.id)}">
        <a href="${esc(a.link)}" target="_blank" rel="noopener">${esc(a.title)}</a>
        <div class="meta">${esc(a.primary_category)} · rated ${esc(a.rated_at.slice(0, 10))}</div>
        <div class="rate">${["superlike", "like", "dislike"].map((r) => `<button data-rate="${r}" class="${a.rating === r ? "active" : ""}">${LABEL[r]}</button>`).join("")}<button data-rate="none">Remove</button></div>
      </div>`).join("") || `<p class="empty">Nothing here yet.</p>`}
  </div>`;
  $view.querySelectorAll("[data-filter]").forEach((b) => (b.onclick = () => { state.libFilter = b.dataset.filter; renderLibrary(); }));
  $view.querySelector("#export").onclick = () => {
    const url = URL.createObjectURL(new Blob([JSON.stringify(all, null, 2)], { type: "application/json" }));
    Object.assign(document.createElement("a"), { href: url, download: "arxivranger-ratings.json" }).click();
    URL.revokeObjectURL(url);
  };
  $view.querySelectorAll(".item [data-rate]").forEach((b) => (b.onclick = async () => {
    const id = b.closest(".item").dataset.id;
    const art = all.find((a) => a.id === id);
    if (b.dataset.rate === "none") { await unrateArticle(id); state.ratedIds.delete(id); }
    else await rateArticle(art, b.dataset.rate);
    renderLibrary();
    updateStatus();
  }));
}

async function renderSettings() {
  let extra = [];
  try { extra = await state.source.knownCategories(); } catch { /* offline: static taxonomy only */ }
  const tree = buildTree(extra);
  const sel = new Set(state.categories);
  $view.innerHTML = `<div class="page">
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

/* ---------- routing ---------- */
async function render() {
  $view.onchange = null;
  document.querySelectorAll("nav button").forEach((b) => b.classList.toggle("active", b.dataset.tab === state.tab));
  updateStatus();
  if (state.tab === "swipe") {
    if (state.stale) { state.queue = []; state.stale = false; }
    if (!state.queue.length) { $view.innerHTML = `<div class="empty">Loading…</div>`; await refill(); }
    renderSwipe();
  } else if (state.tab === "library") await renderLibrary();
  else await renderSettings();
}

document.querySelector("nav").addEventListener("click", (e) => {
  if (e.target.dataset.tab) { state.tab = e.target.dataset.tab; render(); }
});
document.addEventListener("keydown", (e) => {
  if (state.tab !== "swipe" || document.querySelector(".sheet-bg")) return;
  const dir = { ArrowRight: "like", ArrowLeft: "dislike", ArrowUp: "superlike" }[e.key];
  if (dir) { e.preventDefault(); decide(dir); }
});

(async function init() {
  state.categories = await getSetting("categories", []);
  state.ratedIds = await getRatedIds();
  // first run: no categories chosen yet -> open settings (user can leave empty = everything)
  if (!(await getSetting("onboarded", false))) {
    state.tab = "settings";
    await setSetting("onboarded", true);
  }
  render();
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
})();
