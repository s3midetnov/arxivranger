// IndexedDB storage. Only evaluated articles are stored (full article info + rating).
// rating: 'like' | 'dislike' | 'superlike'. "None" = not stored.
const DB_NAME = "arxivranger";
let dbp;

function open() {
  dbp ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      db.createObjectStore("settings", { keyPath: "key" });
      db.createObjectStore("articles", { keyPath: "id" }).createIndex("rating", "rating");
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}

async function tx(store, mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const out = fn(t.objectStore(store));
    t.oncomplete = () => resolve(out?.result);
    t.onerror = () => reject(t.error);
  });
}

export const getSetting = async (key, def) => (await tx("settings", "readonly", (s) => s.get(key)))?.value ?? def;
export const setSetting = (key, value) => tx("settings", "readwrite", (s) => s.put({ key, value }));

export const rateArticle = (article, rating) =>
  tx("articles", "readwrite", (s) => s.put({ ...article, rating, rated_at: new Date().toISOString() }));
export const unrateArticle = (id) => tx("articles", "readwrite", (s) => s.delete(id));
export const getRated = async () => (await tx("articles", "readonly", (s) => s.getAll())) ?? [];
export const getRatedIds = async () => new Set((await tx("articles", "readonly", (s) => s.getAllKeys())) ?? []);

// --- bulk helpers for backup / import / erase (auth:* settings are never part of these) ---
export const getAllSettings = async () => (await tx("settings", "readonly", (s) => s.getAll())) ?? [];
export const deleteSetting = (key) => tx("settings", "readwrite", (s) => s.delete(key));
export const putArticle = (record) => tx("articles", "readwrite", (s) => s.put(record));
export const clearArticles = () => tx("articles", "readwrite", (s) => s.clear());
