/* Emir defteri analizi: denge, kümülatif hacim, duvarlar, yoğunlaşma ve duvarların zaman içindeki
 * davranışı (iptal mi edildi, gerçekleşti mi, fiyat yaklaşınca çekildi mi?).
 *
 * Önemli: bekleyen emirler gerçekleşmiş işlem değildir. "Spoofing" burada yalnızca bir şüphe
 * skorudur: büyük bir emir fiyat yaklaşırken işlem görmeden kaybolduysa yükselir. Kesin bilgi değildir.
 */
(function (root, factory) {
  const U = (typeof module === 'object' && module.exports) ? require('./util.js') : root.BFA.util;
  const mod = factory(U);
  root.BFA = root.BFA || {};
  root.BFA.orderBook = mod;
  if (typeof module === 'object' && module.exports) module.exports = mod;
})(typeof self !== 'undefined' ? self : globalThis, function (U) {
  'use strict';

  /** Fiyata yakın seviyeleri daha ağır sayan denge: -1 (satıcı) .. +1 (alıcı). */
  function weightedImbalance(bids, asks, mid, halfPct = 0.25) {
    let b = 0, a = 0;
    for (const [p, q] of bids) b += p * q * Math.exp(-Math.abs(mid - p) / mid * 100 / halfPct);
    for (const [p, q] of asks) a += p * q * Math.exp(-Math.abs(p - mid) / mid * 100 / halfPct);
    return b + a > 0 ? (b - a) / (b + a) : 0;
  }

  /** Duvar tespiti: seviye büyüklüğü, yakın seviyelerin medyanının k katı ve %98'lik dilimin üstünde. */
  function findWalls(levels, mid, side, { maxDistPct = 2, k = 5, top = 3 } = {}) {
    const near = levels.filter(([p]) => Math.abs(p - mid) / mid * 100 <= maxDistPct).map(([p, q]) => ({ p, q, usd: p * q, dist: Math.abs(p - mid) / mid * 100 }));
    if (near.length < 10) return { walls: [], median: null, threshold: null };
    const usd = near.map((x) => x.usd);
    const med = U.median(usd);
    const thr = Math.max(k * med, U.quantile(usd, 0.98));
    const walls = near.filter((x) => x.usd >= thr).sort((x, y) => y.usd - x.usd).slice(0, top)
      .map((x) => ({ side, p: x.p, usd: x.usd, distPct: x.dist, mult: med > 0 ? x.usd / med : null }));
    return { walls, median: med, threshold: thr };
  }

  // ------------------------------------------------------------------ duvar takibi
  class WallTracker {
    constructor(opts = {}) {
      this.nearPct = opts.nearPct || 0.15;   // "fiyat yaklaştı" sayılacak uzaklık (%)
      this.maxDistPct = opts.maxDistPct || 1.5;
      this.tracked = new Map();              // 'b:price' -> kayıt
      this.events = [];                      // {t, side, kind:'cancel'|'fill'|'add', usd, distPct, near, age}
      this.lastT = 0;
      this.lastTradeIdx = 0;
    }

    update(state, now) {
      if (!state.synced || !state.bids.size) { this.lastT = now; return; }
      if (now - this.lastT < 250) return;
      const mid = state.mid();
      if (!mid) return;
      const tick = state.tick || mid * 1e-5;

      // Son güncellemeden beri fiyat seviyesinde gerçekleşen işlemler.
      const traded = new Map();
      const tr = state.trades;
      let i = U.lowerBound(tr, this.lastT || now - 1000, 'T');
      for (; i < tr.length; i++) {
        const t = tr[i];
        const key = Math.round(t.p / tick);
        const x = traded.get(key) || { buy: 0, sell: 0 };
        if (t.buy) x.buy += t.q; else x.sell += t.q;
        traded.set(key, x);
      }

      const bids = state.levels('bid', 400), asks = state.levels('ask', 400);
      const thrB = findWalls(bids, mid, 'bid', { maxDistPct: this.maxDistPct }).threshold;
      const thrA = findWalls(asks, mid, 'ask', { maxDistPct: this.maxDistPct }).threshold;

      // Mevcut kayıtları güncelle.
      for (const [key, w] of this.tracked) {
        const book = w.side === 'bid' ? state.bids : state.asks;
        const q = book.get(w.p) || 0;
        const dist = Math.abs(w.p - mid) / mid * 100;
        const crossed = w.side === 'bid' ? mid < w.p : mid > w.p;
        if (q < w.q * 0.98) {
          const removed = w.q - q;
          const tq = traded.get(Math.round(w.p / tick));
          // Alış duvarını satış emirleri (buy=false), satış duvarını alış emirleri tüketir.
          const hit = tq ? (w.side === 'bid' ? tq.sell : tq.buy) : 0;
          const filled = Math.min(removed, hit);
          const canceled = crossed ? 0 : removed - filled;
          const base = { t: now, side: w.side, p: w.p, distPct: dist, near: dist <= this.nearPct, age: now - w.first, wallUsd: w.maxUsd };
          if (filled > 0) this.events.push({ ...base, kind: 'fill', usd: filled * w.p });
          if (canceled > 0 && canceled * w.p > 0.2 * w.maxUsd) this.events.push({ ...base, kind: 'cancel', usd: canceled * w.p });
        } else if (q > w.q * 1.1 && dist < w.lastDist) {
          this.events.push({ t: now, side: w.side, p: w.p, kind: 'add', usd: (q - w.q) * w.p, distPct: dist, near: dist <= this.nearPct, age: now - w.first, wallUsd: w.maxUsd });
        }
        w.q = q; w.lastDist = dist; w.last = now;
        if (q * w.p > w.maxUsd) w.maxUsd = q * w.p;
        const thr = w.side === 'bid' ? thrB : thrA;
        if (q === 0 || crossed || (thr && q * w.p < thr * 0.3) || dist > this.maxDistPct * 1.5) this.tracked.delete(key);
      }
      // Yeni duvarları ekle.
      const add = (levels, side, thr) => {
        if (!thr) return;
        for (const [p, q] of levels) {
          const dist = Math.abs(p - mid) / mid * 100;
          if (dist > this.maxDistPct) break;
          if (p * q < thr) continue;
          const key = side[0] + ':' + p;
          if (!this.tracked.has(key)) this.tracked.set(key, { side, p, q, first: now, last: now, maxUsd: p * q, lastDist: dist });
        }
      };
      add(bids, 'bid', thrB);
      add(asks, 'ask', thrA);

      const cut = now - 5 * 60e3;
      while (this.events.length && this.events[0].t < cut) this.events.shift();
      this.lastT = now;
    }

    /** Pencere içi özet. */
    stats(now, windowMs = 60e3) {
      const out = {
        bid: { cancelUsd: 0, fillUsd: 0, nearCancelUsd: 0, nearCancelN: 0, addUsd: 0, nearAddUsd: 0 },
        ask: { cancelUsd: 0, fillUsd: 0, nearCancelUsd: 0, nearCancelN: 0, addUsd: 0, nearAddUsd: 0 },
        tracked: this.tracked.size,
      };
      for (const e of this.events) {
        if (e.t < now - windowMs) continue;
        const s = out[e.side];
        if (e.kind === 'cancel') { s.cancelUsd += e.usd; if (e.near) { s.nearCancelUsd += e.usd; s.nearCancelN++; } }
        else if (e.kind === 'fill') s.fillUsd += e.usd;
        else if (e.kind === 'add') { s.addUsd += e.usd; if (e.near) s.nearAddUsd += e.usd; }
      }
      for (const side of ['bid', 'ask']) {
        const s = out[side];
        const tot = s.cancelUsd + s.fillUsd;
        s.cancelRate = tot > 0 ? s.cancelUsd / tot : null;
        // Şüphe skoru: fiyat yaklaşırken işlem görmeden çekilen büyük emirler (0..1).
        s.spoofSuspicion = U.clamp(s.nearCancelN / 3, 0, 1) * (s.cancelRate == null ? 0.5 : s.cancelRate);
      }
      return out;
    }

    /** Duvarın yaşı (ms), takipteyse. */
    ageOf(side, p, now) {
      const w = this.tracked.get(side[0] + ':' + p);
      return w ? now - w.first : null;
    }
  }

  /**
   * Anlık emir defteri analizi.
   * Dönen: {ok, mid, spreadBps, imb:{0.1,0.25,0.5,1}, wImb, cumBidUsd, cumAskUsd, walls:{bid,ask},
   *         concentration:{bid,ask}, pressure (-1..1), tracker stats}
   */
  function analyze(state, now, tracker) {
    const best = state.best();
    if (!best) return { ok: false, why: 'defter yok' };
    const mid = (best.bid + best.ask) / 2;
    const spreadBps = (best.ask - best.bid) / mid * 1e4;
    const out = { ok: true, mid, bid: best.bid, ask: best.ask, spreadBps, imb: {}, walls: { bid: [], ask: [] }, concentration: {}, full: false };

    const bd = state.bandDepth(mid);
    for (const b of Object.keys(bd.bid)) {
      const x = bd.bid[b], y = bd.ask[b];
      out.imb[b] = x + y > 0 ? (x - y) / (x + y) : 0;
    }
    const maxBand = Math.max(...Object.keys(bd.bid).map(Number));
    out.cumBidUsd = bd.bid[maxBand]; out.cumAskUsd = bd.ask[maxBand];

    if (state.synced && state.bids.size) {
      out.full = true;
      const bids = state.levels('bid', 400), asks = state.levels('ask', 400);
      out.wImb = weightedImbalance(bids.slice(0, 200), asks.slice(0, 200), mid);
      const wb = findWalls(bids, mid, 'bid'), wa = findWalls(asks, mid, 'ask');
      out.walls.bid = wb.walls; out.walls.ask = wa.walls;
      if (tracker) for (const w of [...wb.walls, ...wa.walls]) w.ageMs = tracker.ageOf(w.side, w.p, now);
      const conc = (levels) => {
        const near = levels.filter(([p]) => Math.abs(p - mid) / mid * 100 <= 1).map(([p, q]) => p * q);
        const tot = U.sum(near);
        if (!tot) return null;
        return U.sum(near.slice().sort((x, y) => y - x).slice(0, 5)) / tot; // en büyük 5 seviyenin payı
      };
      out.concentration = { bid: conc(bids), ask: conc(asks) };
    } else {
      // Sadece bant derinliği (çevrimdışı veri): yakın bant dengesini kullan.
      const keys = Object.keys(out.imb).map(Number).sort((a, b) => a - b);
      out.wImb = 0.6 * out.imb[keys[0]] + 0.4 * out.imb[keys[Math.min(1, keys.length - 1)]];
    }
    // Yakın bant dengesi ağır, geniş bant hafif.
    out.pressure = U.clamp(0.5 * out.wImb + 0.3 * (out.imb['0.25'] ?? out.wImb) + 0.2 * (out.imb['1'] ?? out.wImb), -1, 1);
    if (tracker) { out.tracker = tracker.stats(now, 60e3); out.tracker30 = tracker.stats(now, 30e3); }
    return out;
  }

  return { analyze, weightedImbalance, findWalls, WallTracker };
});
