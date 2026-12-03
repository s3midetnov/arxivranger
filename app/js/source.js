// Article source. Swap this out later (e.g. server API): any object with
// `next({count, categories, exclude, score}) -> Promise<Article[]>` and `knownCategories()` works.
// Articles carry `vec` (Float32Array, L2-normalised) when embeddings are available.
import { ENCODER } from "./config.js";
import { f16ToF32 } from "./vectors.js";

const LATEST_URL = "data/latest.json";
const MANIFEST_URL = "data/embeddings.json";

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
const sample = (arr, n) => shuffle(arr.slice()).slice(0, n);

/**
 * Order articles by score (desc) but mix in ~`explore` fraction of random picks at random
 * positions, so the model keeps seeing things it would not have chosen. Unscored items count as random.
 */
export function rankWithExploration(items, score, explore = 0.2, count = items.length) {
  const scored = items.map((a) => [score(a), a]);
  const ranked = scored.filter(([s]) => s != null).sort((a, b) => b[0] - a[0]).map(([, a]) => a);
  const nExplore = Math.ceil(count * explore);
  const top = ranked.slice(0, Math.max(0, count - nExplore));
  const topSet = new Set(top);
  const rest = shuffle(items.filter((a) => !topSet.has(a))).slice(0, Math.max(0, count - top.length));
  for (const a of rest) top.splice(Math.floor(Math.random() * (top.length + 1)), 0, a);
  return top;
}

export class LatestBatchSource {
  papers = null;
  announced = null;
  encoder = null;   // encoder whose vectors were loaded (null = none)

  async load() {
    if (this.papers) return;
    const res = await fetch(LATEST_URL, { cache: "no-cache" });
    if (!res.ok) throw new Error(`cannot load ${LATEST_URL}: ${res.status}`);
    const data = await res.json();
    this.papers = data.papers;
    this.announced = data.announced;
    await this.#loadVectors().catch(() => {});  // vectors are optional
  }

  async #loadVectors() {
    const m = await (await fetch(MANIFEST_URL, { cache: "no-cache" })).json();
    const info = m.encoders?.[ENCODER];
    if (!info || m.announced !== this.announced) return;
    const buf = await (await fetch(`data/${info.file}`, { cache: "no-cache" })).arrayBuffer();
    const all = f16ToF32(new Uint16Array(buf));
    if (all.length !== this.papers.length * info.dim) return;
    this.papers.forEach((p, i) => {
      const v = all.subarray(i * info.dim, (i + 1) * info.dim);
      if (v.some((x) => x !== 0)) p.vec = v;
    });
    this.encoder = ENCODER;
  }

  /** Categories present in the loaded data (to complete the settings taxonomy). */
  async knownCategories() {
    await this.load();
    return [...new Set(this.papers.flatMap((p) => p.categories))];
  }

  async next({ count, categories, exclude, score }) {
    await this.load();
    const wanted = new Set(categories);
    const pool = this.papers.filter(
      (p) => !exclude.has(p.id) && (wanted.size === 0 || p.categories.some((c) => wanted.has(c)))
    );
    return score ? rankWithExploration(pool, score, 0.2, count) : sample(pool, count);
  }
}
