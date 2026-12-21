/* Volatilite, fiyat hareketi göstergeleri ve piyasa rejimi.
 * Göstergeler tek başına karar vermez; directionEngine bunları "Price Structure", "Volatility"
 * ve "Market Regime" kategorilerine ayrı ayrı ve tekrarsız olarak dağıtır.
 */
(function (root, factory) {
  const U = (typeof module === 'object' && module.exports) ? require('./util.js') : root.BFA.util;
  const mod = factory(U);
  root.BFA = root.BFA || {};
  root.BFA.volatility = mod;
  if (typeof module === 'object' && module.exports) module.exports = mod;
})(typeof self !== 'undefined' ? self : globalThis, function (U) {
  'use strict';

  function atrSeries(c, n = 14) {
    if (c.length <= n) return [];
    const tr = [];
    for (let i = 1; i < c.length; i++) tr.push(Math.max(c[i].h - c[i].l, Math.abs(c[i].h - c[i - 1].c), Math.abs(c[i].l - c[i - 1].c)));
    let a = U.mean(tr.slice(0, n));
    const out = [a];
    for (let i = n; i < tr.length; i++) { a = (a * (n - 1) + tr[i]) / n; out.push(a); }
    return out;
  }
  const atr = (c, n = 14) => U.lastOf(atrSeries(c, n));

  function rsi(closes, n = 14) {
    if (closes.length <= n) return null;
    let g = 0, l = 0;
    for (let i = 1; i <= n; i++) { const d = closes[i] - closes[i - 1]; if (d > 0) g += d; else l -= d; }
    g /= n; l /= n;
    for (let i = n + 1; i < closes.length; i++) {
      const d = closes[i] - closes[i - 1];
      g = (g * (n - 1) + Math.max(d, 0)) / n;
      l = (l * (n - 1) + Math.max(-d, 0)) / n;
    }
    if (l === 0) return g > 0 ? 100 : 50;
    return 100 - 100 / (1 + g / l);
  }

  function macd(closes, f = 12, s = 26, sig = 9) {
    if (closes.length < s + sig) return null;
    const ef = U.emaSeries(closes, f), es = U.emaSeries(closes, s);
    const line = [];
    for (let i = s - 1; i < closes.length; i++) line.push(ef[i] - es[i]);
    const sl = U.emaSeries(line, sig);
    const m = line[line.length - 1], sg = sl[sl.length - 1];
    const prevHist = line[line.length - 2] - sl[sl.length - 2];
    return { macd: m, signal: sg, hist: m - sg, histPrev: prevHist };
  }

  function bollinger(closes, n = 20, k = 2) {
    if (closes.length < n) return null;
    const w = closes.slice(-n);
    const m = U.mean(w), sd = U.stdev(w);
    const up = m + k * sd, lo = m - k * sd;
    const last = closes[closes.length - 1];
    return { mid: m, up, lo, widthPct: (up - lo) / m * 100, pctB: up > lo ? (last - lo) / (up - lo) : 0.5 };
  }

  function adx(c, n = 14) {
    if (c.length < 2 * n + 2) return null;
    const pdm = [], ndm = [], tr = [];
    for (let i = 1; i < c.length; i++) {
      const up = c[i].h - c[i - 1].h, dn = c[i - 1].l - c[i].l;
      pdm.push(up > dn && up > 0 ? up : 0);
      ndm.push(dn > up && dn > 0 ? dn : 0);
      tr.push(Math.max(c[i].h - c[i].l, Math.abs(c[i].h - c[i - 1].c), Math.abs(c[i].l - c[i - 1].c)));
    }
    let sTr = U.sum(tr.slice(0, n)), sP = U.sum(pdm.slice(0, n)), sN = U.sum(ndm.slice(0, n));
    const dx = [];
    let pdi = 0, ndi = 0;
    for (let i = n; i < tr.length; i++) {
      sTr = sTr - sTr / n + tr[i]; sP = sP - sP / n + pdm[i]; sN = sN - sN / n + ndm[i];
      pdi = sTr ? 100 * sP / sTr : 0; ndi = sTr ? 100 * sN / sTr : 0;
      dx.push(pdi + ndi ? 100 * Math.abs(pdi - ndi) / (pdi + ndi) : 0);
    }
    if (dx.length < n) return null;
    let a = U.mean(dx.slice(0, n));
    for (let i = n; i < dx.length; i++) a = (a * (n - 1) + dx[i]) / n;
    return { adx: a, pdi, ndi };
  }

  /** Oturum VWAP'ı (UTC gün başından) ve standart sapma bandı. */
  function vwap(k1) {
    if (!k1.length) return null;
    const last = k1[k1.length - 1];
    const dayStart = Math.floor(last.t / 86400e3) * 86400e3;
    let pv = 0, v = 0, pv2 = 0, from = null;
    for (const k of k1) {
      if (k.t < dayStart) continue;
      if (from == null) from = k.t;
      const tp = (k.h + k.l + k.c) / 3;
      pv += tp * k.v; v += k.v; pv2 += tp * tp * k.v;
    }
    if (!v) return null;
    const m = pv / v;
    const sd = Math.sqrt(Math.max(pv2 / v - m * m, 0));
    return { vwap: m, sd, partial: from > dayStart, from };
  }

  /** 1 dk mumlarını n dakikalık mumlara çevirir. */
  function aggregate(k1, n) {
    const out = [];
    for (const k of k1) {
      const t = Math.floor(k.t / (n * 60e3)) * n * 60e3;
      const o = out[out.length - 1];
      if (o && o.t === t) { o.h = Math.max(o.h, k.h); o.l = Math.min(o.l, k.l); o.c = k.c; o.v += k.v; o.qv += k.qv || 0; o.tbq += k.tbq || 0; }
      else out.push({ t, o: k.o, h: k.h, l: k.l, c: k.c, v: k.v, qv: k.qv || 0, tbq: k.tbq || 0 });
    }
    return out;
  }

  /** Saniyelik getirilerin standart sapması (realize oynaklık, %). */
  function realizedVol(sec, now, secs) {
    const r = [];
    for (let i = sec.length - 1; i > 0 && sec[i].t >= now - secs * 1000; i--) if (sec[i - 1].c > 0) r.push(Math.log(sec[i].c / sec[i - 1].c));
    return r.length >= 10 ? U.stdev(r) * 100 : null;
  }

  function analyze(state, now) {
    const k1 = state.k1;
    if (k1.length < 60) return { ok: false, why: 'yetersiz mum' };
    const closes = k1.map((k) => k.c);
    const last = state.lastPrice() || closes[closes.length - 1];
    const a = atr(k1.slice(-200), 14);
    const atrPct = a / last * 100;
    const e9 = U.lastEma(closes, 9), e21 = U.lastEma(closes, 21), e50 = U.lastEma(closes, 50);
    const vw = vwap(k1);
    const r = rsi(closes.slice(-200));
    const md = macd(closes.slice(-200));
    const bb = bollinger(closes);
    const ad = adx(k1.slice(-200));
    const vols = k1.map((k) => k.v);
    const volMa = U.mean(vols.slice(-21, -1));
    const volRatio = volMa ? Math.max(vols[vols.length - 2], vols[vols.length - 1]) / volMa : 1;
    const roc = (n) => (closes.length > n ? (last - closes[closes.length - 1 - n]) / closes[closes.length - 1 - n] * 100 : null);
    const mom10 = closes.length > 10 ? last - closes[closes.length - 11] : null;

    // BB genişliğinin son 200 mumdaki yüzdelik sırası.
    const widths = [];
    for (let i = Math.max(20, closes.length - 200); i <= closes.length; i++) { const b = bollinger(closes.slice(i - 20, i)); if (b) widths.push(b.widthPct); }
    const widthRank = bb ? U.percentRank(widths, bb.widthPct) : null;
    const rv60 = realizedVol(state.sec, now, 60), rv600 = realizedVol(state.sec, now, 600);
    const volExpansion = rv60 && rv600 ? rv60 / rv600 : null;

    let volLabel = 'Orta';
    if ((widthRank != null && widthRank > 0.8) || (volExpansion && volExpansion > 2)) volLabel = 'Yüksek';
    else if (widthRank != null && widthRank < 0.2 && (!volExpansion || volExpansion < 1.2)) volLabel = 'Düşük';

    let regime = 'RANGE';
    const aligned = e9 > e21 && e21 > e50 ? 1 : e9 < e21 && e21 < e50 ? -1 : 0;
    if (ad && ad.adx > 25 && aligned !== 0) regime = aligned > 0 ? 'TREND_UP' : 'TREND_DOWN';
    else if (ad && ad.adx > 20 && ad.pdi !== ad.ndi && aligned !== 0) regime = aligned > 0 ? 'WEAK_TREND_UP' : 'WEAK_TREND_DOWN';
    if (volLabel === 'Yüksek' && volExpansion && volExpansion > 2.5) regime = 'HIGH_VOL_' + regime;

    return {
      ok: true, last, atr: a, atrPct, ema9: e9, ema21: e21, ema50: e50, vwap: vw, rsi: r, macd: md, bb, adx: ad,
      volMa, volRatio, roc5: roc(5), roc10: roc(10), mom10, widthRank, rv60, rv600, volExpansion, volLabel, regime, aligned,
    };
  }

  return { analyze, atr, atrSeries, rsi, macd, bollinger, adx, vwap, aggregate, realizedVol };
});
