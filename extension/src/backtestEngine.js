/* Tahmin kaydı, sonuçlandırma ve doğrulama (walk-forward).
 *
 * PredictionTracker: her N saniyede bir, her zaman aralığı için tahmini kaydeder; ufuk dolunca
 *   gerçekleşen fiyatla sonuçlandırır (başarılı/başarısız, MFE/MAE). Başarısızlar da saklanır.
 * metrics: yön doğruluğu, precision/recall/F1 (UP/DOWN/SIDE), Brier, kalibrasyon tablosu,
 *   yanlış sinyal oranı, ortalama lehte (MFE) / aleyhte (MAE) hareket.
 * walkForward: kayıtları zamana göre katlara böler; her test katı için YALNIZCA önceki katlarla
 *   kalibrasyon ve ağırlık öğrenip sonraki katta ölçer. Böylece gelecekten bilgi sızmaz.
 * Not: ardışık 5 sn'lik tahminlerin ufukları örtüşür, örnekler bağımsız değildir; güven aralıkları
 *   bu yüzden göründüğünden geniştir.
 */
(function (root, factory) {
  const node = typeof module === 'object' && module.exports;
  const U = node ? require('./util.js') : root.BFA.util;
  const C = node ? require('./probabilityCalibration.js') : root.BFA.calibration;
  const mod = factory(U, C);
  root.BFA = root.BFA || {};
  root.BFA.backtest = mod;
  if (node) module.exports = mod;
})(typeof self !== 'undefined' ? self : globalThis, function (U, C) {
  'use strict';

  const CATS = ['orderBook', 'aggressive', 'cvd', 'volumeMomentum', 'priceStructure', 'supportResistance', 'openInterest', 'volatility', 'liquidity', 'regime'];

  class PredictionTracker {
    constructor(opts = {}) {
      this.everyMs = opts.everyMs || 5000;
      this.onResolved = opts.onResolved || (() => {});
      this.pending = [];
      this.lastAt = {};
      this.maxPending = opts.maxPending || 5000;
    }

    /** analiz sonucundan kayıt oluşturur (her sembol için everyMs aralıkla). */
    record(res, now, priceNow, past30) {
      if (!res || !res.ready || res.quality.level === 'stale') return 0;
      const sym = res.symbol;
      if (this.lastAt[sym] && now - this.lastAt[sym] < this.everyMs) return 0;
      this.lastAt[sym] = now;
      let n = 0;
      for (const key of Object.keys(res.horizons)) {
        const h = res.horizons[key];
        this.pending.push({
          id: `${sym}-${now}-${key}`, t: now, sym, h: key, sec: h.sec, p0: priceNow,
          S: +h.S.toFixed(4), dir: h.dir, up: +h.up.toFixed(4), down: +h.down.toFixed(4), side: +h.side.toFixed(4),
          conf: h.confidence, calibrated: h.calibrated, thrPct: +h.thrPct.toFixed(5), decision: res.verdict.decision,
          cats: CATS.map((k) => [+res.cats[k].score.toFixed(3), +res.cats[k].rel.toFixed(3)]),
          m30: past30 == null ? null : +past30.toFixed(5), quality: res.quality.level,
          hazards: res.hazards.map((x) => x.code), breakdownRisk: res.breakdownRisk,
          hi: priceNow, lo: priceNow,
        });
        n++;
      }
      if (this.pending.length > this.maxPending) this.pending.splice(0, this.pending.length - this.maxPending);
      return n;
    }

    /** Fiyat güncellemesi: MFE/MAE takibi ve süresi dolanları sonuçlandırma. */
    onPrice(sym, price, now) {
      const done = [];
      for (let i = this.pending.length - 1; i >= 0; i--) {
        const r = this.pending[i];
        if (r.sym !== sym) continue;
        if (price > r.hi) r.hi = price;
        if (price < r.lo) r.lo = price;
        if (now >= r.t + r.sec * 1000) {
          this.pending.splice(i, 1);
          done.push(resolve(r, price, now));
        } else if (now > r.t + r.sec * 1000 + 30e3) this.pending.splice(i, 1);
      }
      if (done.length) this.onResolved(done);
      return done;
    }

    /** Sekme kapanmadan bekleyenleri at (sonucu bilinmeyenler istatistiğe girmez). */
    dropStale(now) {
      this.pending = this.pending.filter((r) => now <= r.t + r.sec * 1000 + 30e3);
    }
  }

  function resolve(r, p1, now) {
    const ret = (p1 - r.p0) / r.p0 * 100;
    const outcome = ret > r.thrPct ? 'UP' : ret < -r.thrPct ? 'DOWN' : 'SIDE';
    const upEx = (r.hi - r.p0) / r.p0 * 100, dnEx = (r.lo - r.p0) / r.p0 * 100;
    let mfe = null, mae = null;
    if (r.dir === 'UP') { mfe = upEx; mae = dnEx; }
    else if (r.dir === 'DOWN') { mfe = -dnEx; mae = -upEx; }
    const out = Object.assign({}, r, { p1, tEnd: now, ret: +ret.toFixed(5), outcome, mfe, mae, maxUp: upEx, maxDown: dnEx });
    out.correct = r.dir === 'SIDEWAYS' ? outcome === 'SIDE' : (r.dir === 'UP' ? outcome === 'UP' : outcome === 'DOWN');
    delete out.hi; delete out.lo;
    return out;
  }

  const predClass = (r) => (r.dir === 'UP' ? 'UP' : r.dir === 'DOWN' ? 'DOWN' : 'SIDE');

  /** Kayıt listesi için tüm metrikler. probsOf(r) → {up, down, side}; dirOf(r) → 'UP'|'DOWN'|'SIDE' */
  function metrics(recs, { probsOf = (r) => r, dirOf = predClass } = {}) {
    const n = recs.length;
    const out = { n };
    if (!n) return out;
    const cls = ['UP', 'DOWN', 'SIDE'];
    const conf = {};
    for (const a of cls) { conf[a] = {}; for (const b of cls) conf[a][b] = 0; }
    let brier = 0, dirN = 0, dirHit = 0, dirHitStrict = 0, opp = 0, mfe = 0, mae = 0, mN = 0, nonSideOutcome = 0, dirHitNonSide = 0;
    const calBins = Array.from({ length: 10 }, () => ({ p: 0, y: 0, n: 0 }));
    for (const r of recs) {
      const pc = dirOf(r);
      conf[pc][r.outcome]++;
      const p = probsOf(r);
      const y = { UP: r.outcome === 'UP' ? 1 : 0, DOWN: r.outcome === 'DOWN' ? 1 : 0, SIDE: r.outcome === 'SIDE' ? 1 : 0 };
      brier += (p.up - y.UP) ** 2 + (p.down - y.DOWN) ** 2 + (p.side - y.SIDE) ** 2;
      // kalibrasyon: tahmin edilen yönün olasılığı vs gerçekleşme
      for (const [k, pk] of [['UP', p.up], ['DOWN', p.down]]) {
        const b = Math.min(9, Math.floor(pk * 10));
        calBins[b].p += pk; calBins[b].y += y[k]; calBins[b].n++;
      }
      if (pc !== 'SIDE') {
        dirN++;
        const want = pc === 'UP' ? 1 : -1;
        if (Math.sign(r.ret) === want) dirHit++;
        if (r.outcome === pc) dirHitStrict++;
        if (r.outcome !== 'SIDE') { nonSideOutcome++; if (r.outcome === pc) dirHitNonSide++; }
        if ((pc === 'UP' && r.outcome === 'DOWN') || (pc === 'DOWN' && r.outcome === 'UP')) opp++;
        const fe = pc === 'UP' ? r.maxUp : -r.maxDown, ae = pc === 'UP' ? r.maxDown : -r.maxUp;
        if (U.isNum(fe) && U.isNum(ae)) { mfe += fe; mae += ae; mN++; }
      }
    }
    out.brier = brier / n;
    out.directional = dirN;
    out.dirAccuracy = dirN ? dirHit / dirN : null;               // getiri işareti tahmin yönüyle aynı
    out.dirAccuracyNonSide = nonSideOutcome ? dirHitNonSide / nonSideOutcome : null; // yatay sonuçlar hariç
    out.hitStrict = dirN ? dirHitStrict / dirN : null;           // eşiği aşan doğru hareket
    out.falseSignalRate = dirN ? opp / dirN : null;              // eşiği aşan TERS hareket
    out.avgMFE = mN ? mfe / mN : null;
    out.avgMAE = mN ? mae / mN : null;
    out.accuracy3 = (conf.UP.UP + conf.DOWN.DOWN + conf.SIDE.SIDE) / n;
    out.perClass = {};
    for (const c of cls) {
      const tp = conf[c][c];
      const predN = cls.reduce((s, x) => s + conf[c][x], 0);
      const actN = cls.reduce((s, x) => s + conf[x][c], 0);
      const prec = predN ? tp / predN : null, rec = actN ? tp / actN : null;
      out.perClass[c] = { precision: prec, recall: rec, f1: prec != null && rec != null && prec + rec > 0 ? 2 * prec * rec / (prec + rec) : null, predicted: predN, actual: actN };
    }
    out.base = { UP: (conf.UP.UP + conf.DOWN.UP + conf.SIDE.UP) / n, DOWN: (conf.UP.DOWN + conf.DOWN.DOWN + conf.SIDE.DOWN) / n };
    out.base.SIDE = 1 - out.base.UP - out.base.DOWN;
    out.calibration = calBins.map((b, i) => ({ bin: `${i * 10}-${i * 10 + 10}%`, pred: b.n ? b.p / b.n : null, real: b.n ? b.y / b.n : null, n: b.n })).filter((b) => b.n);
    out.confusion = conf;
    return out;
  }

  /** Taban oran Brier'i (sınıf frekanslarını her zaman tahmin etmek). */
  function baseBrier(recs, base) {
    let s = 0;
    for (const r of recs) {
      for (const k of ['UP', 'DOWN', 'SIDE']) s += ((base[k] || 0) - (r.outcome === k ? 1 : 0)) ** 2;
    }
    return recs.length ? s / recs.length : null;
  }

  function classFreq(recs) {
    const f = { UP: 0, DOWN: 0, SIDE: 0 };
    for (const r of recs) f[r.outcome]++;
    const n = recs.length || 1;
    return { UP: f.UP / n, DOWN: f.DOWN / n, SIDE: f.SIDE / n };
  }

  /**
   * Walk-forward doğrulama (tek zaman aralığı). Dönen:
   *   raw        : model skorlarıyla örneklem dışı metrikler
   *   calibrated : önceki katlarla kalibre edilmiş olasılıklarla
   *   optimized  : önceki katlarla öğrenilen ağırlık + kalibrasyon
   *   baseline   : taban oran Brier + 30 sn momentum yön isabeti
   *   weights, calibrator: tüm veriyle son model (yalnızca örneklem dışında iyileşme varsa önerilir)
   */
  function walkForward(records, { folds = 5, defaultWeights = null, minTrain = 200 } = {}) {
    const recs = records.slice().sort((a, b) => a.t - b.t);
    const n = recs.length;
    const out = { n, folds: [], ok: false };
    if (n < minTrain + 50) { out.why = `En az ${minTrain + 50} sonuçlanmış kayıt gerekli (şu an ${n})`; return out; }
    const size = Math.floor(n / folds);
    const oosRaw = [], oosCal = [], oosOpt = [], oosBase = [];
    let baseBrierSum = 0, baseN = 0;
    for (let k = 1; k < folds; k++) {
      const train = recs.slice(0, k * size);
      const test = recs.slice(k * size, k === folds - 1 ? n : (k + 1) * size);
      if (train.length < minTrain || !test.length) continue;
      // Ufuk sızıntısını önle: test başlangıcından önce sonuçlanmamış eğitim kayıtlarını çıkar.
      const t0 = test[0].t;
      const tr = train.filter((r) => (r.tEnd || r.t + r.sec * 1000) <= t0);
      const cal = C.Calibrator.fit(tr);
      const freq = classFreq(tr);
      baseBrierSum += baseBrier(test, freq) * test.length; baseN += test.length;
      let w = null, cal2 = null;
      if (defaultWeights) {
        w = C.fitWeights(tr, CATS);
        if (w) cal2 = C.Calibrator.fit(tr.map((r) => Object.assign({}, r, { S: C.scoreWith(r.cats, CATS, w) })));
      }
      for (const r of test) {
        oosRaw.push(r);
        const p = cal.predict(r.S);
        oosCal.push(Object.assign({}, r, { up: p.up, down: p.down, side: p.side, dir: dirFromProbs(p, r.S) }));
        if (w && cal2) {
          const S2 = C.scoreWith(r.cats, CATS, w);
          const p2 = cal2.predict(S2);
          oosOpt.push(Object.assign({}, r, { S: S2, up: p2.up, down: p2.down, side: p2.side, dir: dirFromProbs(p2, S2) }));
        }
        if (r.m30 != null) oosBase.push(Object.assign({}, r, { dir: Math.abs(r.m30) < 1e-9 ? 'SIDEWAYS' : r.m30 > 0 ? 'UP' : 'DOWN' }));
      }
      out.folds.push({ k, train: tr.length, test: test.length, from: test[0].t, to: test[test.length - 1].t });
    }
    out.raw = metrics(oosRaw);
    out.calibrated = metrics(oosCal);
    out.optimized = oosOpt.length ? metrics(oosOpt) : null;
    out.baseline = { brier: baseN ? baseBrierSum / baseN : null, momentum30: oosBase.length ? metrics(oosBase, { probsOf: () => ({ up: 1 / 3, down: 1 / 3, side: 1 / 3 }) }) : null };
    // Son model (tüm veri) ve önerilip önerilmeyeceği.
    out.calibrator = C.Calibrator.fit(recs);
    out.calibrator.model.ready = out.calibrated.brier < out.baseline.brier;
    out.calibrator.ready = out.calibrator.model.ready;
    if (defaultWeights) {
      out.weights = C.fitWeights(recs, CATS);
      out.weightsImprove = !!(out.optimized && out.optimized.brier < out.calibrated.brier);
    }
    out.ok = true;
    return out;
  }

  function dirFromProbs(p, S) {
    const m = Math.max(p.up, p.down, p.side);
    if (m === p.side || Math.abs(S) < 0.08) return 'SIDEWAYS';
    return p.up > p.down ? 'UP' : 'DOWN';
  }

  function toCSV(recs) {
    const cols = ['t', 'sym', 'h', 'p0', 'p1', 'ret', 'thrPct', 'dir', 'outcome', 'correct', 'S', 'up', 'down', 'side', 'conf', 'calibrated', 'decision', 'mfe', 'mae', 'breakdownRisk', 'hazards', 'quality'];
    const lines = [cols.join(',') + ',' + CATS.join(',')];
    for (const r of recs) {
      const row = cols.map((c) => {
        const v = c === 't' ? new Date(r.t).toISOString() : c === 'hazards' ? (r.hazards || []).join('|') : r[c];
        return v == null ? '' : String(v).replace(/,/g, ';');
      });
      lines.push(row.join(',') + ',' + (r.cats || []).map((x) => x[0]).join(','));
    }
    return lines.join('\n');
  }

  return { PredictionTracker, resolve, metrics, walkForward, baseBrier, classFreq, toCSV, CATS };
});
