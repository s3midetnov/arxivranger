// Which papers to show, and in what order. Both are meant to be replaced/experimented with.

export function shuffle(a) {
  a = a.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// stable pseudo-random key: the order does not reshuffle on every render
export function stableKey(p) {
  let h = 7;
  for (const ch of p.id) h = (h * 31 + ch.charCodeAt(0)) | 0;
  return h;
}

/**
 * LATEST BATCH window: exploit. Highest predicted like-probability first.
 * `score(p)` returns p(like) or null (no model / no vector). Without any model: stable random order.
 */
export function rankLatest(papers, score) {
  const rows = papers.map((p) => ({ p, s: score(p) }));
  const byKey = (a, b) => stableKey(a.p) - stableKey(b.p);
  rows.sort(rows.some((r) => r.s != null) ? (a, b) => (b.s ?? -1) - (a.s ?? -1) || byKey(a, b) : byKey);
  return rows.map((r) => r.p);
}

/**
 * RATE PAPERS window: explore, to learn the user's taste. Currently uniform random.
 * TODO Thompson sampling: draw w ~ N(w_hat, H^-1) (Laplace approximation of the posterior of the
 * logistic regression, H = X'SX + lambda*I), score every candidate with that sampled w and take the top
 * `count`. Draws differ per call, so different tastes get explored; uncertain regions get picked more.
 * `model` is the current {w, b, ...} (null before the first training); `pool` papers carry `vec`.
 */
export function selectForTraining(pool, { count, model }) {
  return shuffle(pool).slice(0, count);
}
