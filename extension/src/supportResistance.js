/* Dinamik destek / direnç motoru.
 * Aday seviyeler: 1 dk ve 5 dk swing dip/tepeleri, hacim profili (HVN/LVN), VWAP, EMA21/50,
 * emir defteri duvarları ve geçmiş fiyat tepkileri. Yakın adaylar bölgelere kümelenir ve 0-100
 * arası güç puanı alır. LevelMonitor ise bölgeye yapılan testleri, kırılımları ve geri alımları
 * (sahte kırılım) zaman içinde izler.
 */
(function (root, factory) {
  const U = (typeof module === 'object' && module.exports) ? require('./util.js') : root.BFA.util;
  const V = (typeof module === 'object' && module.exports) ? require('./volatilityAnalyzer.js') : root.BFA.volatility;
  const mod = factory(U, V);
  root.BFA = root.BFA || {};
  root.BFA.supportResistance = mod;
  if (typeof module === 'object' && module.exports) module.exports = mod;
})(typeof self !== 'undefined' ? self : globalThis, function (U, V) {
  'use strict';

  function swings(c, left, right) {
    const lows = [], highs = [];
    for (let i = left; i < c.length - right; i++) {
      let lo = true, hi = true;
      for (let j = i - left; j <= i + right; j++) {
        if (j === i) continue;
        if (c[j].l <= c[i].l) lo = false;
        if (c[j].h >= c[i].h) hi = false;
      }
      if (lo) lows.push({ p: c[i].l, t: c[i].t, i });
      if (hi) highs.push({ p: c[i].h, t: c[i].t, i });
    }
    return { lows, highs };
  }

  /** Hacim profili: her mumun hacmi [l,h] aralığına eşit dağıtılır. */
  function volumeProfile(c, bins = 48) {
    if (c.length < 10) return null;
    let lo = Infinity, hi = -Infinity;
    for (const k of c) { if (k.l < lo) lo = k.l; if (k.h > hi) hi = k.h; }
    if (!(hi > lo)) return null;
    const step = (hi - lo) / bins;
    const vol = new Array(bins).fill(0);
    for (const k of c) {
      const a = Math.max(0, Math.floor((k.l - lo) / step)), b = Math.min(bins - 1, Math.floor((k.h - lo) / step));
      const share = k.v / (b - a + 1);
      for (let i = a; i <= b; i++) vol[i] += share;
    }
    const m = U.mean(vol);
    const nodes = [];
    for (let i = 0; i < bins; i++) {
      const p = lo + (i + 0.5) * step;
      const l = i > 0 ? vol[i - 1] : 0, r = i < bins - 1 ? vol[i + 1] : 0;
      if (vol[i] >= 1.3 * m && vol[i] >= l && vol[i] >= r) nodes.push({ type: 'HVN', p, rel: vol[i] / m });
      else if (vol[i] <= 0.5 * m && i > 0 && i < bins - 1 && vol[i] <= l && vol[i] <= r) nodes.push({ type: 'LVN', p, rel: vol[i] / m });
    }
    let poc = 0;
    for (let i = 1; i < bins; i++) if (vol[i] > vol[poc]) poc = i;
    return { lo, hi, step, vol, mean: m, nodes, poc: lo + (poc + 0.5) * step };
  }

  /** Seviyeye kaç kez dokunulup tepki verildi (1 dk mumlar). */
  function reactions(c, p, tol, kind) {
    let n = 0;
    for (const k of c) {
      if (kind === 'support' && k.l <= p + tol && k.l >= p - tol && k.c > p + tol * 0.5) n++;
      if (kind === 'resistance' && k.h >= p - tol && k.h <= p + tol && k.c < p - tol * 0.5) n++;
    }
    return n;
  }

  /**
   * Bölgeleri üretir.
   * ctx: {price, atr (mutlak, 1 dk), tick, walls:{bid,ask}, vwap, ema21, ema50}
   */
  function buildZones(k1, ctx) {
    const price = ctx.price;
    const tol = Math.max(0.35 * ctx.atr, 2 * (ctx.tick || 0), price * 0.0003);
    const c = k1.slice(-240);
    const now = c.length ? c[c.length - 1].t : 0;
    const cands = [];
    const rec = (t) => Math.exp(-(now - t) / (180 * 60e3)); // 3 saatlik yarı ömür benzeri

    const s1 = swings(c, 3, 3);
    for (const x of s1.lows) cands.push({ p: x.p, w: 12 * (0.5 + rec(x.t)), src: 'swing1m' });
    for (const x of s1.highs) cands.push({ p: x.p, w: 12 * (0.5 + rec(x.t)), src: 'swing1m' });
    const c5 = V.aggregate(k1.slice(-500), 5);
    const s5 = swings(c5, 2, 2);
    for (const x of s5.lows) cands.push({ p: x.p, w: 18 * (0.5 + rec(x.t)), src: 'swing5m' });
    for (const x of s5.highs) cands.push({ p: x.p, w: 18 * (0.5 + rec(x.t)), src: 'swing5m' });
    const vp = volumeProfile(c);
    if (vp) {
      for (const n of vp.nodes) if (n.type === 'HVN') cands.push({ p: n.p, w: 10 + 6 * Math.min(n.rel - 1, 2), src: 'HVN' });
      cands.push({ p: vp.poc, w: 14, src: 'POC' });
    }
    if (ctx.vwap) cands.push({ p: ctx.vwap, w: 12, src: 'VWAP' });
    if (ctx.ema21) cands.push({ p: ctx.ema21, w: 5, src: 'EMA21' });
    if (ctx.ema50) cands.push({ p: ctx.ema50, w: 7, src: 'EMA50' });
    for (const w of (ctx.walls && ctx.walls.bid) || []) cands.push({ p: w.p, w: 8 + 4 * Math.min((w.mult || 5) / 5, 3), src: 'bidWall', usd: w.usd });
    for (const w of (ctx.walls && ctx.walls.ask) || []) cands.push({ p: w.p, w: 8 + 4 * Math.min((w.mult || 5) / 5, 3), src: 'askWall', usd: w.usd });

    // Kümeleme.
    cands.sort((a, b) => a.p - b.p);
    const zones = [];
    for (const x of cands) {
      const z = zones[zones.length - 1];
      if (z && x.p - z.hiP <= tol) { z.members.push(x); z.hiP = x.p; }
      else zones.push({ loP: x.p, hiP: x.p, members: [x] });
    }
    const out = zones.map((z) => {
      const center = U.sum(z.members.map((m) => m.p * m.w)) / U.sum(z.members.map((m) => m.w));
      const srcs = [...new Set(z.members.map((m) => m.src))];
      const kind = center < price ? 'support' : 'resistance';
      const touches = reactions(c, center, tol, kind);
      let raw = U.sum(z.members.map((m) => m.w)) + Math.min(touches, 5) * 7;
      if (srcs.length >= 3) raw *= 1.15; // farklı kaynakların örtüşmesi
      return {
        lo: z.loP - tol / 2, hi: z.hiP + tol / 2, center, kind, sources: srcs, touches,
        strength: Math.round(U.clamp(raw, 0, 100)),
        hasWall: srcs.includes('bidWall') || srcs.includes('askWall'),
      };
    });
    return { zones: out, tol, profile: vp };
  }

  // ------------------------------------------------------------------ seviye izleyici
  class LevelMonitor {
    constructor() {
      this.tests = [];        // {t, center, kind}
      this.broken = null;     // {kind:'support'|'resistance', lo, hi, center, t, extreme}
      this.events = [];       // {t, type:'BREAKDOWN'|'FALSE_BREAKDOWN'|'BREAKOUT'|'FALSE_BREAKOUT', center}
      this.inZone = {};       // kind -> center
    }

    update(now, price, sup, res, atr) {
      const buf = 0.15 * atr;
      // Test sayımı: bölgeye yukarıdan (destek) / aşağıdan (direnç) giriş.
      for (const [kind, z] of [['support', sup], ['resistance', res]]) {
        if (!z) continue;
        const inside = kind === 'support' ? price <= z.hi + buf * 0.5 && price >= z.lo - buf : price >= z.lo - buf * 0.5 && price <= z.hi + buf;
        const key = Math.round(z.center / Math.max(atr * 0.25, 1e-12));
        if (inside && this.inZone[kind] !== key) this.tests.push({ t: now, key, kind, center: z.center });
        this.inZone[kind] = inside ? key : null;
      }
      const cut = now - 30 * 60e3;
      while (this.tests.length && this.tests[0].t < cut) this.tests.shift();

      // Kırılım takibi.
      const b = this.broken;
      if (b) {
        if (b.kind === 'support') {
          b.extreme = Math.min(b.extreme, price);
          if (price > b.hi) { // geri alındı
            if (now - b.t <= 90e3) this.events.push({ t: now, type: 'FALSE_BREAKDOWN', center: b.center });
            this.broken = null;
          } else if (!b.confirmed && now - b.t >= 30e3 && price < b.lo) { b.confirmed = true; this.events.push({ t: now, type: 'BREAKDOWN', center: b.center }); }
        } else {
          b.extreme = Math.max(b.extreme, price);
          if (price < b.lo) {
            if (now - b.t <= 90e3) this.events.push({ t: now, type: 'FALSE_BREAKOUT', center: b.center });
            this.broken = null;
          } else if (!b.confirmed && now - b.t >= 30e3 && price > b.hi) { b.confirmed = true; this.events.push({ t: now, type: 'BREAKOUT', center: b.center }); }
        }
        if (this.broken && now - this.broken.t > 10 * 60e3) this.broken = null;
      }
      if (!this.broken) {
        if (this.lastSup && price < this.lastSup.lo - buf && this.lastSup.strength >= 30) {
          this.broken = { kind: 'support', lo: this.lastSup.lo, hi: this.lastSup.hi, center: this.lastSup.center, strength: this.lastSup.strength, t: now, extreme: price };
        } else if (this.lastRes && price > this.lastRes.hi + buf && this.lastRes.strength >= 30) {
          this.broken = { kind: 'resistance', lo: this.lastRes.lo, hi: this.lastRes.hi, center: this.lastRes.center, strength: this.lastRes.strength, t: now, extreme: price };
        }
      }
      // Destek kırıldıktan sonra bölgeler yeniden hesaplanınca eski destek direnç olur; eski
      // seviyeyi kaybetmemek için kırılmamış son bölgeyi sakla.
      if (sup && price >= sup.lo - buf) this.lastSup = sup;
      if (res && price <= res.hi + buf) this.lastRes = res;
      while (this.events.length && this.events[0].t < now - 10 * 60e3) this.events.shift();
    }

    testCount(kind, center, atr) {
      const key = Math.round(center / Math.max(atr * 0.25, 1e-12));
      return this.tests.filter((x) => x.kind === kind && Math.abs(x.key - key) <= 1).length;
    }

    recent(type, now, ms) { return this.events.filter((e) => e.type === type && now - e.t <= ms).pop() || null; }
  }

  /**
   * Bölge analizi + destek durumu.
   * Dönen: {support, support2, resistance, resistance2, zones, distSupAtr, distResAtr, bidBelowRatio, lvnBelow, ...}
   */
  function analyze(state, now, vol, ob, monitor) {
    if (!vol || !vol.ok) return { ok: false, why: 'gösterge yok' };
    const price = state.lastPrice();
    const z = buildZones(state.k1, {
      price, atr: vol.atr, tick: state.tick, walls: ob && ob.walls, vwap: vol.vwap && vol.vwap.vwap, ema21: vol.ema21, ema50: vol.ema50,
    });
    const sups = z.zones.filter((x) => x.hi < price || (x.lo <= price && x.center <= price)).sort((a, b) => b.center - a.center);
    const ress = z.zones.filter((x) => !sups.includes(x)).sort((a, b) => a.center - b.center);
    // Zayıf (çok düşük puanlı) bölgeleri atla, ama hiçbiri yoksa en yakını kullan.
    const pick = (arr, n) => arr.filter((x) => x.strength >= 20).slice(n, n + 1)[0] || null;
    const support = pick(sups, 0), support2 = pick(sups, 1);
    const resistance = pick(ress, 0), resistance2 = pick(ress, 1);
    if (monitor) monitor.update(now, price, support, resistance, vol.atr);

    const out = { ok: true, price, tol: z.tol, zones: z.zones, support, support2, resistance, resistance2, profile: z.profile };
    out.distSupAtr = support ? (price - support.hi) / vol.atr : null;
    out.distResAtr = resistance ? (resistance.lo - price) / vol.atr : null;
    if (monitor) {
      out.supTests = support ? monitor.testCount('support', support.center, vol.atr) : 0;
      out.resTests = resistance ? monitor.testCount('resistance', resistance.center, vol.atr) : 0;
      out.broken = monitor.broken;
      out.falseBreakdown = monitor.recent('FALSE_BREAKDOWN', now, 120e3);
      out.falseBreakout = monitor.recent('FALSE_BREAKOUT', now, 120e3);
      out.breakdownEvt = monitor.recent('BREAKDOWN', now, 180e3);
      out.breakoutEvt = monitor.recent('BREAKOUT', now, 180e3);
    }
    // Destek altında likidite: [destek.lo - %0.5, destek.lo] alış derinliği / aynı genişlikteki ortalama.
    if (support && state.synced && state.bids.size) {
      const lo = support.lo, width = lo * 0.005;
      let below = 0, near = 0;
      for (const [p, q] of state.bids) {
        if (p <= lo && p >= lo - width) below += p * q;
        if (p <= price && p >= price - width) near += p * q;
      }
      out.bidBelowRatio = near > 0 ? below / near : null;
    }
    // Destek ile bir sonraki destek arasında düşük hacim bölgesi (LVN) var mı → hızlı düşüş alanı.
    if (support && z.profile) {
      const to = support2 ? support2.hi : support.lo - 3 * vol.atr;
      out.lvnBelow = z.profile.nodes.some((n) => n.type === 'LVN' && n.p < support.lo && n.p > to);
      out.gapToNextSupPct = support2 ? (support.lo - support2.hi) / price * 100 : null;
    }
    if (resistance && z.profile) {
      const to = resistance2 ? resistance2.lo : resistance.hi + 3 * vol.atr;
      out.lvnAbove = z.profile.nodes.some((n) => n.type === 'LVN' && n.p > resistance.hi && n.p < to);
    }
    return out;
  }

  /**
   * Destek durumu: HOLDING / WEAKENING / BREAKDOWN / null (destekten uzak).
   * Gerekçeler listesi ile döner (kanıta dayalı).
   */
  function supportState(sr, flow, liq, vol, oi) {
    if (!sr || !sr.ok || !sr.support) return { state: null, reasons: [] };
    if (sr.broken && sr.broken.kind === 'support') {
      return { state: 'BREAKDOWN', reasons: [`Destek ${sr.broken.center.toPrecision(6)} altına inildi${sr.broken.confirmed ? ' ve 30 sn+ altında kalındı' : ''}`] };
    }
    const near = sr.distSupAtr != null && sr.distSupAtr <= 1.0;
    if (!near) return { state: null, reasons: [] };
    const weak = [], hold = [];
    if (flow && flow.ok) {
      if (flow.w[30].ratio < -0.2) weak.push(`agresif satış baskın (%${Math.round(flow.sellPressure)})`);
      if (flow.cvdSign < 0) weak.push('CVD negatif');
      if (flow.w[30].ratio > 0.15) hold.push('agresif alışlar başladı');
      if (flow.cvdAccel > 0.15) hold.push('CVD yukarı dönüyor');
    }
    if (liq && liq.ok) {
      const ch = liq.chNear20 || liq.ch20;
      if (ch && ch.bidPct != null && ch.bidPct < -15) weak.push(`alış emirleri ${Math.round(ch.secs)} sn'de %${Math.abs(Math.round(ch.bidPct))} azaldı`);
      if (ch && ch.bidPct != null && ch.bidPct > 10) hold.push(`alış likiditesi %${Math.round(ch.bidPct)} arttı`);
      if (liq.bidNearPulled > 0) weak.push('fiyat yaklaşırken alış duvarı çekildi');
      if (liq.bidReinforced > 0) hold.push('alış emirleri fiyat yaklaşırken güçlendi');
      if (liq.absorbBuy > 0.3) hold.push('satışlar alıcılar tarafından karşılanıyor');
    }
    if (sr.supTests >= 3) weak.push(`destek ${sr.supTests}. kez test ediliyor`);
    if (vol && vol.ok && vol.vwap && sr.price < vol.vwap.vwap) weak.push('fiyat VWAP altında');
    if (oi && oi.ok && oi.quadrant === 'PRICE_DOWN_OI_UP') weak.push('fiyat düşerken OI artıyor');
    if (sr.bidBelowRatio != null && sr.bidBelowRatio < 0.5) weak.push('destek altında alış likiditesi ince');
    if (sr.falseBreakdown) hold.push('kısa süre önce sahte kırılım sonrası geri alındı');
    const state = weak.length >= 2 && weak.length > hold.length ? 'WEAKENING' : hold.length >= 1 && hold.length >= weak.length ? 'HOLDING' : weak.length ? 'WEAKENING' : 'HOLDING';
    return { state, reasons: state === 'HOLDING' ? hold : weak, weak, hold };
  }

  return { analyze, buildZones, swings, volumeProfile, reactions, LevelMonitor, supportState };
});
