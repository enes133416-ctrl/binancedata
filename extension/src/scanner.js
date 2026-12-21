/* Tüm USDⓈ-M USDT perpetual sembollerini tarayıcı.
 *
 * Akış (her döngü, varsayılan 60 sn):
 *   1) Toplu çağrılar: /fapi/v1/ticker/24hr, /fapi/v1/premiumIndex, /fapi/v1/ticker/bookTicker
 *   2) Likidite/veri kalitesi filtresi: 24s işlem hacmi ≥ eşik, spread ≤ eşik
 *   3) Önceliklendirme: hacim + 24s hareket + önceki döngüde ilginç çıkanlar; kalanlar sırayla (round-robin)
 *   4) Seçilen semboller için 1 dk mum (150), defter (limit 50) ve anlık OI; aynı yön motoru ile analiz
 * Tarayıcı canlı işlem akışı ve defter geçmişi görmez: akış mumdaki taker alım hacminden yaklaşık
 * hesaplanır. Sonuçlar bu yüzden "tarama skoru"dur; ayrıntı için coin seçilip canlı analize geçilmeli.
 * Ağırlık bütçesi RestClient'ın X-MBX-USED-WEIGHT-1M takibiyle korunur.
 */
(function (root, factory) {
  const node = typeof module === 'object' && module.exports;
  const req = (n, k) => (node ? require('./' + n) : root.BFA[k]);
  const mod = factory(req('util.js', 'util'), req('marketData.js', 'marketData'), req('directionEngine.js', 'direction'));
  root.BFA = root.BFA || {};
  root.BFA.scanner = mod;
  if (node) module.exports = mod;
})(typeof self !== 'undefined' ? self : globalThis, function (U, MD, D) {
  'use strict';

  const DEFAULTS = { minQuoteVol: 20e6, maxSpreadBps: 8, focus: 30, rotate: 10, concurrency: 4, klineLimit: 150, depthLimit: 50 };

  class Scanner {
    constructor(rest, opts = {}) {
      this.rest = rest;
      this.o = Object.assign({}, DEFAULTS, opts);
      this.universe = null;
      this.rr = 0;
      this.prevOI = new Map();
      this.results = new Map();
      this.lastCycle = null;
      this.running = false;
    }

    async loadUniverse() {
      const info = await this.rest.get('/fapi/v1/exchangeInfo', {}, { cacheMs: 3600e3, weight: 1 });
      this.universe = new Map();
      for (const s of info.symbols || []) {
        if (s.contractType !== 'PERPETUAL' || s.quoteAsset !== 'USDT' || s.status !== 'TRADING') continue;
        const pf = (s.filters || []).find((f) => f.filterType === 'PRICE_FILTER');
        this.universe.set(s.symbol, { tick: pf ? +pf.tickSize : 0 });
      }
      return this.universe.size;
    }

    async cycle(onProgress = () => {}, settings) {
      if (this.running) return this.lastCycle;
      this.running = true;
      const t0 = Date.now();
      const errors = [];
      try {
        if (!this.universe) await this.loadUniverse();
        const [tick24, prem, bt] = await Promise.all([
          this.rest.get('/fapi/v1/ticker/24hr', {}, { weight: 40 }),
          this.rest.get('/fapi/v1/premiumIndex', {}, { weight: 10 }),
          this.rest.get('/fapi/v1/ticker/bookTicker', {}, { weight: 5 }),
        ]);
        const pm = new Map(prem.map((x) => [x.symbol, x]));
        const bm = new Map(bt.map((x) => [x.symbol, x]));
        const rows = [];
        let filtered = 0;
        for (const t of tick24) {
          if (!this.universe.has(t.symbol)) continue;
          const b = bm.get(t.symbol);
          const qv = +t.quoteVolume;
          const bid = b ? +b.bidPrice : 0, ask = b ? +b.askPrice : 0;
          const spreadBps = bid > 0 && ask > 0 ? (ask - bid) / ((ask + bid) / 2) * 1e4 : Infinity;
          if (qv < this.o.minQuoteVol || spreadBps > this.o.maxSpreadBps) { filtered++; continue; }
          const prevRes = this.results.get(t.symbol);
          const pr = Math.log10(qv) + Math.abs(+t.priceChangePercent) / 5 + (prevRes ? Math.abs(prevRes.score) * 4 + prevRes.breakdownRisk / 25 : 0);
          rows.push({ sym: t.symbol, qv, chg24: +t.priceChangePercent, last: +t.lastPrice, spreadBps, pr, prem: pm.get(t.symbol) });
        }
        rows.sort((a, b) => b.pr - a.pr);
        const focus = rows.slice(0, this.o.focus);
        const rest = rows.slice(this.o.focus);
        const rot = [];
        for (let i = 0; i < Math.min(this.o.rotate, rest.length); i++) rot.push(rest[(this.rr + i) % rest.length]);
        this.rr = rest.length ? (this.rr + this.o.rotate) % rest.length : 0;
        const pick = focus.concat(rot);
        let done = 0, deferred = 0;
        const q = pick.slice();
        const worker = async () => {
          while (q.length) {
            const r = q.shift();
            if (!this.rest.canSpend(10)) { deferred++; continue; }
            try {
              const res = await this.analyzeOne(r, settings);
              this.results.set(r.sym, res);
            } catch (e) { errors.push(`${r.sym}: ${e.message}`); }
            done++;
            onProgress(done, pick.length);
          }
        };
        await Promise.all(Array.from({ length: this.o.concurrency }, worker));
        // Eski sonuçları (10 dk+) at.
        for (const [k, v] of this.results) if (Date.now() - v.ts > 600e3) this.results.delete(k);
        this.lastCycle = { t: Date.now(), ms: Date.now() - t0, eligible: rows.length, filtered, scanned: done, deferred, errors, usedWeight: this.rest.usedWeight() };
        return this.lastCycle;
      } finally { this.running = false; }
    }

    async analyzeOne(r, settings) {
      const sym = r.sym;
      const [kl, depth, oi] = await Promise.all([
        this.rest.get('/fapi/v1/klines', { symbol: sym, interval: '1m', limit: this.o.klineLimit }, { weight: 2 }),
        this.rest.get('/fapi/v1/depth', { symbol: sym, limit: this.o.depthLimit }, { weight: 2 }),
        this.rest.get('/fapi/v1/openInterest', { symbol: sym }, { weight: 1 }).catch(() => null),
      ]);
      const now = Date.now();
      const st = new MD.MarketState(sym, { tick: this.universe.get(sym).tick });
      st.seedKlines(kl);
      st.ts.kline = now; st.ts.trade = now; // akış mumlardan yaklaşık
      for (const [p, q] of depth.bids) st.bids.set(+p, +q);
      for (const [p, q] of depth.asks) st.asks.set(+p, +q);
      st.synced = true; st.ts.depth = now;
      if (r.prem) st.applyMark({ p: r.prem.markPrice, i: r.prem.indexPrice, r: r.prem.lastFundingRate, T: r.prem.nextFundingTime }, now);
      if (oi) {
        const prev = this.prevOI.get(sym);
        if (prev) st.oi.push(prev);
        st.setOI(now, +oi.openInterest, now);
        this.prevOI.set(sym, { t: now, oi: +oi.openInterest });
      }
      const res = D.analyze(st, now, { klineFlowOnly: true, settings });
      if (!res.ready) return { sym, ts: now, ready: false, why: res.why, score: 0, breakdownRisk: 0 };
      return {
        sym, ts: now, ready: true, price: res.price, chg24: r.chg24, qv: r.qv, spreadBps: r.spreadBps,
        score: res.overallScore, s1: res.horizons['1m'].S, s5: res.horizons['5m'].S, conf: Math.round((res.horizons['1m'].confidence + res.horizons['3m'].confidence) / 2),
        decision: res.verdict.decision, breakdownRisk: res.breakdownRisk, breakoutChance: res.breakoutChance,
        hazards: res.hazards.map((h) => h.code), funding: res.features.oi.fundingPct, support: res.features.sr.support, resistance: res.features.sr.resistance,
      };
    }

    lists(n = 10) {
      const all = Array.from(this.results.values()).filter((x) => x.ready && x.decision !== 'BELİRSİZ');
      return {
        up: all.filter((x) => x.score > 0).sort((a, b) => b.score * (b.conf + 20) - a.score * (a.conf + 20)).slice(0, n),
        down: all.filter((x) => x.score < 0).sort((a, b) => a.score * (a.conf + 20) - b.score * (b.conf + 20)).slice(0, n),
        breakdown: all.slice().sort((a, b) => b.breakdownRisk - a.breakdownRisk).slice(0, n),
        total: all.length,
      };
    }
  }

  return { Scanner, DEFAULTS };
});
