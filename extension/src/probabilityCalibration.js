/* Skor → olasılık kalibrasyonu ve ağırlık optimizasyonu.
 *
 * Calibrator: model skorunu (S, -1..1) kutulara ayırır; her kutuda gerçekleşen UP/DOWN/SIDEWAYS
 *   frekanslarını, genel taban oranına doğru Dirichlet düzeltmesiyle tahmin eder ve P(UP)'ın artan,
 *   P(DOWN)'ın azalan olmasını izotonik regresyonla (PAV) zorlar. Ancak yeterli kayıt varsa ve
 *   walk-forward testinde taban orana göre Brier skorunu iyileştiriyorsa "hazır" sayılır.
 * fitWeights: kategori skorlarından (score×reliability) UP'a karşı DOWN için L2 cezalı, işaretli
 *   lojistik regresyon; katsayılar mutlak toplamı 1 olacak şekilde ağırlıklara dönüşür.
 */
(function (root, factory) {
  const U = (typeof module === 'object' && module.exports) ? require('./util.js') : root.BFA.util;
  const mod = factory(U);
  root.BFA = root.BFA || {};
  root.BFA.calibration = mod;
  if (typeof module === 'object' && module.exports) module.exports = mod;
})(typeof self !== 'undefined' ? self : globalThis, function (U) {
  'use strict';

  const EDGES = [-1.01, -0.5, -0.35, -0.25, -0.15, -0.08, 0.08, 0.15, 0.25, 0.35, 0.5, 1.01];
  const CLASSES = ['UP', 'DOWN', 'SIDE'];

  /** Ağırlıklı izotonik regresyon (artan). */
  function pav(y, w) {
    const blocks = y.map((v, i) => ({ v, w: w[i], n: 1 }));
    for (let i = 0; i < blocks.length - 1;) {
      if (blocks[i].v > blocks[i + 1].v) {
        const a = blocks[i], b = blocks[i + 1];
        const ww = a.w + b.w;
        blocks.splice(i, 2, { v: ww > 0 ? (a.v * a.w + b.v * b.w) / ww : (a.v + b.v) / 2, w: ww, n: a.n + b.n });
        if (i > 0) i--;
      } else i++;
    }
    const out = [];
    for (const b of blocks) for (let k = 0; k < b.n; k++) out.push(b.v);
    return out;
  }

  function binOf(S) {
    for (let i = 0; i < EDGES.length - 1; i++) if (S >= EDGES[i] && S < EDGES[i + 1]) return i;
    return S < EDGES[0] ? 0 : EDGES.length - 2;
  }

  class Calibrator {
    constructor(model) {
      this.model = model || null;
      this.ready = !!(model && model.ready);
    }

    static fit(records, { prior = 20 } = {}) {
      const nb = EDGES.length - 1;
      const cnt = Array.from({ length: nb }, () => ({ UP: 0, DOWN: 0, SIDE: 0, n: 0 }));
      const base = { UP: 0, DOWN: 0, SIDE: 0 };
      for (const r of records) {
        const b = binOf(r.S);
        cnt[b][r.outcome]++; cnt[b].n++; base[r.outcome]++;
      }
      const N = records.length || 1;
      for (const k of CLASSES) base[k] = (base[k] + 1) / (N + 3);
      const est = cnt.map((c) => {
        const o = {};
        for (const k of CLASSES) o[k] = (c[k] + prior * base[k]) / (c.n + prior);
        return o;
      });
      const w = cnt.map((c) => c.n + 1);
      const up = pav(est.map((x) => x.UP), w);
      const down = pav(est.map((x) => -x.DOWN), w).map((x) => -x);
      const probs = up.map((u, i) => {
        const d = down[i];
        let s = Math.max(0.02, 1 - u - d);
        const tot = u + d + s;
        return { up: u / tot, down: d / tot, side: s / tot };
      });
      return new Calibrator({ probs, counts: cnt.map((c) => c.n), base, n: records.length, ready: false, fittedAt: Date.now() });
    }

    predict(S) {
      const m = this.model;
      const centers = [];
      for (let i = 0; i < EDGES.length - 1; i++) centers.push((Math.max(EDGES[i], -1) + Math.min(EDGES[i + 1], 1)) / 2);
      // merkezler arasında doğrusal ara değer
      if (S <= centers[0]) return m.probs[0];
      if (S >= centers[centers.length - 1]) return m.probs[m.probs.length - 1];
      let i = 0;
      while (i < centers.length - 1 && S > centers[i + 1]) i++;
      const t = (S - centers[i]) / (centers[i + 1] - centers[i]);
      const a = m.probs[i], b = m.probs[i + 1];
      return { up: a.up + (b.up - a.up) * t, down: a.down + (b.down - a.down) * t, side: a.side + (b.side - a.side) * t };
    }

    toJSON() { return this.model; }
  }

  /**
   * L2 cezalı lojistik regresyon (UP=1, DOWN=0; SIDE kayıtları dışarıda). Ağırlıklar işaretlidir:
   * veri bir kategorinin ters çalıştığını (ör. ortalamaya dönüş) gösterirse negatif ağırlık öğrenilir.
   * X: [[x1..xk]], y: [0|1]. Dönen: {w (k), b, loss}
   */
  function logistic(X, y, { l2 = 0.02, iters = 300, lr = 0.8 } = {}) {
    const k = X[0] ? X[0].length : 0;
    const w = new Array(k).fill(0);
    let b = 0;
    const n = X.length;
    for (let it = 0; it < iters; it++) {
      const g = new Array(k).fill(0);
      let gb = 0;
      for (let i = 0; i < n; i++) {
        let z = b;
        for (let j = 0; j < k; j++) z += w[j] * X[i][j];
        const e = U.sigmoid(z) - y[i];
        for (let j = 0; j < k; j++) g[j] += e * X[i][j];
        gb += e;
      }
      for (let j = 0; j < k; j++) w[j] -= lr * (g[j] / n + l2 * w[j]);
      b -= lr * gb / n;
    }
    let loss = 0;
    for (let i = 0; i < n; i++) {
      let z = b;
      for (let j = 0; j < k; j++) z += w[j] * X[i][j];
      const p = U.clamp(U.sigmoid(z), 1e-9, 1 - 1e-9);
      loss -= y[i] ? Math.log(p) : Math.log(1 - p);
    }
    return { w, b, loss: n ? loss / n : null };
  }

  /** Kayıtlardaki kategori skorlarından yeni işaretli ağırlıklar (mutlak toplamı 1). cats: [[score, rel], ...] */
  function fitWeights(records, catNames, opts = {}) {
    const rows = records.filter((r) => r.outcome !== 'SIDE' && r.cats);
    if (rows.length < (opts.minRows || 100)) return null;
    const X = rows.map((r) => r.cats.map(([s, rel]) => s * rel));
    const y = rows.map((r) => (r.outcome === 'UP' ? 1 : 0));
    const fit = logistic(X, y, opts);
    const tot = U.sum(fit.w.map(Math.abs));
    if (!(tot > 1e-9)) return null;
    const out = {};
    catNames.forEach((k, j) => { out[k] = +(fit.w[j] / tot).toFixed(4); });
    return out;
  }

  /** Kayıttaki kategori dizisinden, verilen ağırlıklarla S'yi yeniden hesaplar (motorla aynı formül). */
  function scoreWith(cats, catNames, w) {
    let num = 0, den = 0;
    catNames.forEach((k, j) => { const [s, rel] = cats[j]; const ww = w[k] || 0; num += ww * rel * s; den += Math.abs(ww) * rel; });
    return den > 0 ? num / den : 0;
  }

  return { Calibrator, logistic, fitWeights, scoreWith, pav, binOf, EDGES, CLASSES };
});
