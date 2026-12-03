// Article source over the exported batches (data/manifest.json, written by pipeline/export_app.py).
// Swap this out later (e.g. server API). Articles carry `vec` (Float32Array, L2-normalised) when
// embeddings for ENCODER exist, and `batch` (listing date).
import { ENCODER } from "./config.js";
import { f16ToF32 } from "./vectors.js";

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const matches = (p, wanted) => wanted.size === 0 || p.categories.some((c) => wanted.has(c));

export class BatchSource {
  manifest = null;
  batches = new Map();  // date -> Promise<papers[]>
  encoder = null;       // set once vectors for ENCODER were loaded

  async #manifest() {
    this.manifest ??= fetch("data/manifest.json", { cache: "no-cache" }).then((r) => {
      if (!r.ok) throw new Error(`cannot load data/manifest.json: ${r.status}`);
      return r.json();
    });
    return this.manifest;
  }

  #batch(entry) {
    if (!this.batches.has(entry.date)) {
      this.batches.set(entry.date, (async () => {
        const res = await fetch(`data/${entry.file}`, { cache: "no-cache" });
        if (!res.ok) throw new Error(`cannot load ${entry.file}: ${res.status}`);
        const papers = (await res.json()).papers;
        papers.forEach((p) => (p.batch = entry.date));
        const info = entry.encoders?.[ENCODER];
        if (info) {
          try {
            const buf = await (await fetch(`data/${info.file}`, { cache: "no-cache" })).arrayBuffer();
            const all = f16ToF32(new Uint16Array(buf));
            if (all.length === papers.length * info.dim) {
              papers.forEach((p, i) => {
                const v = all.subarray(i * info.dim, (i + 1) * info.dim);
                if (v.some((x) => x !== 0)) p.vec = v;
              });
              this.encoder = ENCODER;
            }
          } catch { /* vectors are optional */ }
        }
        return papers;
      })().catch((e) => { this.batches.delete(entry.date); throw e; }));
    }
    return this.batches.get(entry.date);
  }

  /** Newest batch: {date, papers}. */
  async latest() {
    const { batches } = await this.#manifest();
    return { date: batches[0].date, papers: await this.#batch(batches[0]) };
  }

  async latestDate() {
    return (await this.#manifest()).batches[0]?.date ?? null;
  }

  /** All papers of the recent batches (newest first). */
  async recent() {
    const { batches } = await this.#manifest();
    return (await Promise.all(batches.map((b) => this.#batch(b)))).flat();
  }

  /** Categories present in the newest batch (to complete the settings taxonomy). */
  async knownCategories() {
    return [...new Set((await this.latest()).papers.flatMap((p) => p.categories))];
  }

  /** Random unrated papers from the recent batches, restricted to the user's categories. */
  async next({ count, categories, exclude }) {
    const wanted = new Set(categories);
    const pool = (await this.recent()).filter((p) => !exclude.has(p.id) && matches(p, wanted));
    return shuffle(pool).slice(0, count);
  }
}

export { matches };
