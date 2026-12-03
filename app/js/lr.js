// Per-user logistic regression: p(like | x) = sigmoid(w·x + b). Targets y may be soft, in [0, 1].
// Full-batch Adam on weighted log-loss + L2 on w (bias unregularised). Warm-startable.
export const DEFAULTS = { lambda: 1e-2, iters: 300, lr: 0.05 };

export const sigmoid = (z) => 1 / (1 + Math.exp(-z));

/**
 * X: Float32Array n*d (row-major), y: 0/1 per row, sw: sample weights.
 * Returns {w: Float32Array(d), b, loss}.
 */
export function train({ X, y, sw, n, d, w0, b0 = 0, lambda = DEFAULTS.lambda, iters = DEFAULTS.iters, lr = DEFAULTS.lr }) {
  const w = w0 && w0.length === d ? Float64Array.from(w0) : new Float64Array(d);
  let b = b0;
  const mw = new Float64Array(d), vw = new Float64Array(d), g = new Float64Array(d);
  let mb = 0, vb = 0, loss = 0;
  const sumW = sw.reduce((a, c) => a + c, 0);
  const B1 = 0.9, B2 = 0.999, EPS = 1e-8;
  for (let t = 1; t <= iters; t++) {
    g.fill(0);
    let gb = 0;
    loss = 0;
    for (let i = 0; i < n; i++) {
      let z = b;
      const o = i * d;
      for (let j = 0; j < d; j++) z += w[j] * X[o + j];
      const p = sigmoid(z);
      const r = (sw[i] * (p - y[i])) / sumW;
      gb += r;
      for (let j = 0; j < d; j++) g[j] += r * X[o + j];
      loss -= (sw[i] * (y[i] * Math.log(p + 1e-12) + (1 - y[i]) * Math.log(1 - p + 1e-12))) / sumW;
    }
    const c1 = 1 - B1 ** t, c2 = 1 - B2 ** t;
    for (let j = 0; j < d; j++) {
      g[j] += lambda * w[j];
      mw[j] = B1 * mw[j] + (1 - B1) * g[j];
      vw[j] = B2 * vw[j] + (1 - B2) * g[j] * g[j];
      w[j] -= (lr * (mw[j] / c1)) / (Math.sqrt(vw[j] / c2) + EPS);
    }
    mb = B1 * mb + (1 - B1) * gb;
    vb = B2 * vb + (1 - B2) * gb * gb;
    b -= (lr * (mb / c1)) / (Math.sqrt(vb / c2) + EPS);
  }
  return { w: Float32Array.from(w), b, loss };
}

export function predict(model, x) {
  let z = model.b;
  for (let j = 0; j < x.length; j++) z += model.w[j] * x[j];
  return sigmoid(z);
}
