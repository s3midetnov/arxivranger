// Full backup: everything that matters in IndexedDB (settings incl. favourites and models, rated articles with
// their embeddings) as one JSON file. Auth data ("auth:*" settings) is never exported or imported.
import { getAllSettings, getRated, setSetting, deleteSetting, putArticle, clearArticles } from "./db.js";

export const FORMAT = 1;
const RATINGS = new Set(["like", "dislike", "superlike", "ignore"]);
const TYPED = { Float32Array, Float64Array, Uint16Array, Uint8Array, Int32Array };
const isAuth = (k) => k.startsWith("auth:");

// Upgrades from older format versions: MIGRATIONS[n] turns a version-n payload into version n+1.
// (None yet: format 1 is the first. Add an entry here whenever FORMAT is bumped so old files keep importing.)
const MIGRATIONS = {};

/* typed arrays <-> JSON (base64 of the raw bytes) */
function b64(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
function encode(v) {
  if (ArrayBuffer.isView(v)) return { $ta: v.constructor.name, b64: b64(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) };
  if (Array.isArray(v)) return v.map(encode);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, encode(x)]));
  return v;
}
function decode(v) {
  if (Array.isArray(v)) return v.map(decode);
  if (v && typeof v === "object") {
    if (typeof v.$ta === "string") {
      const C = TYPED[v.$ta];
      if (!C || typeof v.b64 !== "string") throw new Error("Backup contains an unknown data type.");
      const bin = atob(v.b64), bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return new C(bytes.buffer);
    }
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, decode(x)]));
  }
  return v;
}

export async function buildBackup() {
  const settings = {};
  for (const { key, value } of await getAllSettings()) if (!isAuth(key)) settings[key] = value;
  return JSON.stringify(encode({
    format: FORMAT, app: "arxivranger", exported_at: new Date().toISOString(),
    settings, articles: await getRated(),
  }));
}

export async function downloadBackup() {
  const url = URL.createObjectURL(new Blob([await buildBackup()], { type: "application/json" }));
  Object.assign(document.createElement("a"), { href: url, download: `arxivranger-backup-${new Date().toISOString().slice(0, 10)}.json` }).click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

/** Parse + validate + migrate to the current format. Throws Error with a user-readable message. */
export function parseBackup(text) {
  let d;
  try { d = JSON.parse(text); } catch { throw new Error("This file is not valid JSON."); }
  if (!d || typeof d !== "object" || d.app !== "arxivranger") throw new Error("This is not an ArxivRanger backup.");
  if (!Number.isInteger(d.format) || d.format < 1) throw new Error("The backup has no valid format version.");
  if (d.format > FORMAT) throw new Error(`The backup is from a newer app version (format ${d.format}). Update the app and try again.`);
  for (let v = d.format; v < FORMAT; v++) {
    if (!MIGRATIONS[v]) throw new Error(`No upgrade path from backup format ${v}.`);
    d = MIGRATIONS[v](d);
  }
  if (!d.settings || typeof d.settings !== "object" || Array.isArray(d.settings) || !Array.isArray(d.articles)) throw new Error("The backup is damaged.");
  d = decode(d);
  const articles = d.articles.filter((a) => a && typeof a.id === "string" && RATINGS.has(a.rating) && typeof a.rated_at === "string");
  const settings = Object.fromEntries(Object.entries(d.settings).filter(([k]) => !isAuth(k)));
  return { settings, articles, exported_at: d.exported_at, skipped: d.articles.length - articles.length };
}

const union = (a = [], b = [], key = (x) => x) => {
  const seen = new Set(a.map(key));
  return [...a, ...b.filter((x) => !seen.has(key(x)))];
};

/** mode "merge": keep local data, add/replace by newer rating; "replace": wipe local data first. */
export async function applyBackup({ settings, articles }, mode) {
  if (mode === "replace") await eraseLocalData();
  const local = new Map((await getRated()).map((r) => [r.id, r]));
  for (const a of articles) {
    const mine = local.get(a.id);
    if (!mine || a.rated_at > mine.rated_at) await putArticle(a);
  }
  const have = new Map((await getAllSettings()).map((s) => [s.key, s.value]));
  for (const [key, incoming] of Object.entries(settings)) {
    const mine = have.get(key);
    let value = incoming;
    if (mode === "merge" && have.has(key) && mine != null) {
      if (key === "favs") value = union(mine, incoming ?? [], (x) => x.id);
      else if (key === "categories") value = union(mine, incoming ?? []);
      else if (key === "onboarded") value = Boolean(mine || incoming);
      else if (key.startsWith("model:")) value = (incoming?.n ?? 0) > (mine?.n ?? 0) ? incoming : mine;
      else value = mine;  // seenBatch and anything else: the device's own value wins
    }
    await setSetting(key, value);
  }
}

/** Erase ratings and settings on this device. A signed-in session (auth:*) is kept. */
export async function eraseLocalData() {
  await clearArticles();
  for (const { key } of await getAllSettings()) if (!isAuth(key)) await deleteSetting(key);
}
