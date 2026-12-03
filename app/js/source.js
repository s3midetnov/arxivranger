// Article source. Swap this out later (e.g. server API, embeddings-based ranking):
// any object with `next({count, categories, exclude}) -> Promise<Article[]>` works.
const LATEST_URL = "data/latest.json";

function sample(arr, n) {
  const a = arr.slice();
  for (let i = 0; i < Math.min(n, a.length); i++) {
    const j = i + Math.floor(Math.random() * (a.length - i));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a.slice(0, n);
}

export class LatestBatchSource {
  papers = null;
  announced = null;

  async load() {
    if (this.papers) return;
    const res = await fetch(LATEST_URL, { cache: "no-cache" });
    if (!res.ok) throw new Error(`cannot load ${LATEST_URL}: ${res.status}`);
    const data = await res.json();
    this.papers = data.papers;
    this.announced = data.announced;
  }

  /** Categories present in the loaded data (to complete the settings taxonomy). */
  async knownCategories() {
    await this.load();
    return [...new Set(this.papers.flatMap((p) => p.categories))];
  }

  async next({ count, categories, exclude }) {
    await this.load();
    const wanted = new Set(categories);
    const pool = this.papers.filter(
      (p) => !exclude.has(p.id) && (wanted.size === 0 || p.categories.some((c) => wanted.has(c)))
    );
    return sample(pool, count);
  }
}
