/* Gerçekleşen işlem (agresif alım/satım) analizi: pencere bazında market buy/sell hacmi,
 * CVD (kümülatif hacim deltası), CVD-fiyat uyumsuzluğu, büyük işlemler ve hacim patlamaları.
 * aggTrade'de m=true ise alıcı maker'dır, yani işlemi SATICI başlatmıştır (agresif satış).
 */
(function (root, factory) {
  const U = (typeof module === 'object' && module.exports) ? require('./util.js') : root.BFA.util;
  const mod = factory(U);
  root.BFA = root.BFA || {};
  root.BFA.tradeFlow = mod;
  if (typeof module === 'object' && module.exports) module.exports = mod;
})(typeof self !== 'undefined' ? self : globalThis, function (U) {
  'use strict';

  const WINDOWS = [10, 30, 60, 180, 300];

  function windowSum(sec, now, secs) {
    let buy = 0, sell = 0, n = 0;
    const from = now - secs * 1000;
    for (let i = sec.length - 1; i >= 0 && sec[i].t >= from; i--) { buy += sec[i].buy; sell += sec[i].sell; n += sec[i].n; }
    const tot = buy + sell;
    const ratio = tot > 0 ? (buy - sell) / tot : 0;
    return { buy, sell, n, tot, ratio, buyPct: tot > 0 ? buy / tot * 100 : 50, conf: ratio * (n / (n + 8)) };
  }

  function priceAt(sec, ts) {
    const i = U.lowerBound(sec, ts);
    if (i < sec.length) return i > 0 && sec[i].t > ts ? sec[i - 1].c : sec[i].c;
    return sec.length ? sec[sec.length - 1].c : null;
  }

  /** Doğrusal regresyon eğimi (x = 0..n-1). */
  function slope(ys) {
    const n = ys.length;
    if (n < 3) return 0;
    const mx = (n - 1) / 2, my = U.mean(ys);
    let a = 0, b = 0;
    for (let i = 0; i < n; i++) { a += (i - mx) * (ys[i] - my); b += (i - mx) * (i - mx); }
    return b ? a / b : 0;
  }

  /**
   * state.sec ve state.trades üzerinden akış analizi.
   * atrPct: 1 dk ATR yüzdesi (fiyat hareketini normalize etmek için).
   */
  function analyze(state, now, atrPct) {
    const sec = state.sec;
    if (!sec.length || now - sec[sec.length - 1].t > 120e3) return { ok: false, why: 'işlem verisi yok' };
    const w = {};
    for (const s of WINDOWS) w[s] = windowSum(sec, now, s);
    const last = sec[sec.length - 1].c;

    // CVD: son 10 dk saniyelik delta toplamı.
    const from = now - 600e3;
    const cvd = [];
    let c = 0;
    for (const b of sec) { if (b.t < from) continue; c += b.buy - b.sell; cvd.push({ t: b.t, v: c, p: b.c }); }
    const cvdAt = (ts) => { const i = U.lowerBound(cvd, ts); return i < cvd.length ? cvd[Math.max(0, i - 1)].v : c; };
    const delta30 = c - cvdAt(now - 30e3), deltaPrev30 = cvdAt(now - 30e3) - cvdAt(now - 60e3);
    const vol180 = w[180].tot || 1;
    const recent = cvd.filter((x) => x.t >= now - 180e3).map((x) => x.v);
    const cvdSlope180 = recent.length > 5 ? slope(recent) * recent.length / vol180 : 0; // -1..1 civarı
    // Fiyat-CVD uyumsuzluğu (180 sn).
    const p180 = priceAt(sec, now - 180e3);
    const a = Math.max(atrPct || 0.05, 1e-4);
    const pMove = p180 ? (last - p180) / p180 * 100 / a : 0; // ATR cinsinden fiyat hareketi
    const cvdN = w[180].ratio;
    let divergence = 0;
    if (pMove > 0.5 && cvdN < -0.08) divergence = -Math.min(1, (pMove / 2) * (-cvdN / 0.3));   // fiyat ↑, CVD ↓
    else if (pMove < -0.5 && cvdN > 0.08) divergence = Math.min(1, (-pMove / 2) * (cvdN / 0.3)); // fiyat ↓, CVD ↑

    // Büyük işlemler.
    const tr = state.trades;
    const i10 = U.lowerBound(tr, now - 600e3, 'T');
    const sizes = [];
    for (let i = i10; i < tr.length; i++) sizes.push(tr[i].p * tr[i].q);
    let large = { thr: null, buyUsd: 0, sellUsd: 0, buyN: 0, sellN: 0, list: [] };
    if (sizes.length >= 50) {
      const thr = Math.max(U.quantile(sizes, 0.99), 10 * U.median(sizes));
      large.thr = thr;
      for (let i = U.lowerBound(tr, now - 60e3, 'T'); i < tr.length; i++) {
        const t = tr[i], usd = t.p * t.q;
        if (usd < thr) continue;
        if (t.buy) { large.buyUsd += usd; large.buyN++; } else { large.sellUsd += usd; large.sellN++; }
        large.list.push({ T: t.T, p: t.p, usd, buy: t.buy });
      }
      large.list = large.list.slice(-8);
    }
    const lt = large.buyUsd + large.sellUsd;
    large.ratio = lt > 0 ? (large.buyUsd - large.sellUsd) / lt : 0;

    // Hacim patlaması: son 30 sn hızı / son 10 dk'daki 30 sn'lik hızların medyanı.
    const rates = [];
    for (let t = now - 600e3; t < now - 30e3; t += 30e3) {
      let s = 0;
      for (const b of sec) if (b.t >= t && b.t < t + 30e3) s += b.buy + b.sell;
      rates.push(s);
    }
    const base = rates.length >= 4 ? U.median(rates) : null;
    const volSpike = base ? w[30].tot / Math.max(base, 1e-9) : 1;
    const p30 = priceAt(sec, now - 30e3);
    const spikeDir = p30 ? U.sign(last - p30) : 0;

    return {
      ok: true, w, last,
      cvd: c, cvdSign: U.sign(cvd.length ? c - cvdAt(now - 180e3) : 0), cvdSlope180, delta30, deltaPrev30,
      cvdAccel: (delta30 - deltaPrev30) / Math.max(w[60].tot, 1e-9), divergence, pMove180Atr: pMove,
      large, volSpike, spikeDir,
      buyPressure: w[30].buyPct, sellPressure: 100 - w[30].buyPct,
      tradesPerSec10: w[10].n / 10,
    };
  }

  /** Mum verisinden (taker buy hacmi) yaklaşık akış: tarayıcı ve işlemsiz durumlar için. */
  function fromKlines(k1) {
    if (!k1 || k1.length < 5) return { ok: false, why: 'mum yok' };
    const ratio = (rows) => {
      let b = 0, t = 0;
      for (const k of rows) { b += k.tbq; t += k.qv; }
      return t > 0 ? (2 * b - t) / t : 0;
    };
    const r1 = ratio(k1.slice(-2)), r3 = ratio(k1.slice(-3)), r5 = ratio(k1.slice(-5)), r15 = ratio(k1.slice(-15));
    const vols = k1.slice(-31, -1).map((k) => k.qv);
    const base = U.median(vols) || 1;
    const lastK = k1[k1.length - 1], prevK = k1[k1.length - 2];
    const volSpike = Math.max(prevK.qv, lastK.qv) / base;
    return {
      ok: true, approx: true,
      w: { 30: { ratio: r1, buyPct: (r1 + 1) * 50, conf: r1 * 0.6, n: lastK.n }, 60: { ratio: r1, buyPct: (r1 + 1) * 50, conf: r1 * 0.6 }, 180: { ratio: r3, conf: r3 * 0.6 }, 300: { ratio: r5, conf: r5 * 0.6 } },
      cvdSign: U.sign(r5), cvdSlope180: r3, divergence: 0, cvdAccel: r1 - r5, large: { ratio: 0, buyUsd: 0, sellUsd: 0 },
      volSpike, spikeDir: U.sign(lastK.c - prevK.o), buyPressure: (r1 + 1) * 50, sellPressure: 100 - (r1 + 1) * 50, r15,
    };
  }

  return { analyze, fromKlines, windowSum, priceAt, WINDOWS };
});
