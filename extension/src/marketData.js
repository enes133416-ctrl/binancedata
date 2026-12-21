/* Piyasa verisi katmanı.
 *
 * MarketState  : saf, ağsız durum deposu (emir defteri, işlemler, mumlar, mark/funding, OI, L/S,
 *                likidasyonlar). Testler ve çevrimdışı backtest bunu doğrudan besler.
 * RestClient   : USDⓈ-M REST (fapi.binance.com). Kullanılan ağırlığı X-MBX-USED-WEIGHT-1M başlığından
 *                izler, 429/418'de durur ve Retry-After'a uyar.
 * MarketFeed   : bir sembol için WebSocket + REST akışını yönetir ve MarketState'i doldurur.
 *
 * Uç noktalar (resmi dokümana göre):
 *   WS  wss://fstream.binance.com/public/stream?streams=<s>@depth@100ms/<s>@bookTicker
 *   WS  wss://fstream.binance.com/market/stream?streams=<s>@aggTrade/<s>@markPrice@1s/<s>@kline_1m/<s>@forceOrder
 *   (Eski /stream ve /ws yolları 2026-04-23'te kapatıldı.)
 *   REST /fapi/v1/exchangeInfo, /fapi/v1/depth, /fapi/v1/aggTrades, /fapi/v1/klines,
 *        /fapi/v1/premiumIndex, /fapi/v1/fundingRate, /fapi/v1/openInterest,
 *        /futures/data/openInterestHist, /futures/data/takerlongshortRatio,
 *        /futures/data/globalLongShortAccountRatio, /futures/data/topLongShortAccountRatio
 */
(function (root, factory) {
  const U = (typeof module === 'object' && module.exports) ? require('./util.js') : root.BFA.util;
  const mod = factory(U);
  root.BFA = root.BFA || {};
  root.BFA.marketData = mod;
  if (typeof module === 'object' && module.exports) module.exports = mod;
})(typeof self !== 'undefined' ? self : globalThis, function (U) {
  'use strict';

  const REST_BASE = 'https://fapi.binance.com';
  const WS_PUBLIC = 'wss://fstream.binance.com/public/stream?streams=';
  const WS_MARKET = 'wss://fstream.binance.com/market/stream?streams=';
  const BANDS = [0.1, 0.25, 0.5, 1.0]; // fiyata yüzde uzaklık bantları

  // Bir akış bu kadar ms sessiz kalırsa "eski veri" sayılır.
  const STALE_MS = { depth: 3000, bookTicker: 5000, trade: 60000, kline: 90000, mark: 6000, oi: 45000 };

  // ------------------------------------------------------------------ MarketState
  class MarketState {
    constructor(symbol, opts = {}) {
      this.symbol = symbol;
      this.tick = opts.tick || 0;
      this.dec = U.decimals(this.tick);
      this.bids = new Map(); // fiyat -> miktar
      this.asks = new Map();
      this.lastUpdateId = 0;
      this.synced = false;
      this.depthBuffer = [];
      this.bt = null;            // bookTicker {bid, bidQty, ask, askQty, T}
      this.trades = [];          // {T, p, q, buy}
      this.sec = [];             // saniyelik çubuk {t,o,h,l,c,buy,sell,n,maxQ}
      this.k1 = [];              // 1 dk mum {t,o,h,l,c,v,qv,tb,tbq,n,closed}
      this.mark = null; this.index = null; this.funding = null; this.nextFunding = null;
      this.oi = [];              // canlı OI yoklamaları {t, oi}
      this.oiHist = [];          // 5 dk {t, oi, oiv}
      this.takerLS = [];         // 5 dk {t, ratio, buyVol, sellVol}
      this.globalLS = [];        // 5 dk {t, ratio, long}
      this.topLS = [];
      this.fundingHist = [];     // {t, rate}
      this.liqs = [];            // {T, side:'long'|'short', usd, p}
      this.depthHist = [];       // 1 sn örnekler {t, mid, bid:{b}, ask:{b}}
      this.extBands = null;      // çevrimdışı backtest: hazır bant derinliği
      this.ts = {};              // akış bazında son güncelleme zamanı
      this.events = [];          // durum olayları (yeniden bağlanma, senkron kaybı)
      this.tradeKeepMs = opts.tradeKeepMs || 10 * 60e3;
    }

    // --- emir defteri (resmi "local order book" prosedürü)
    feedDepthEvent(ev, now) {
      this.ts.depthMsg = now;
      if (!this.synced) {
        this.depthBuffer.push(ev);
        if (this.depthBuffer.length > 3000) this.depthBuffer.shift();
        return 'buffered';
      }
      if (this.awaitFirst) {
        // Snapshot'tan sonraki ilk olay: U <= L <= u olmalı.
        if (ev.u < this.lastUpdateId) return 'dropped';
        if (ev.U <= this.lastUpdateId) {
          this.awaitFirst = false;
          this._applyLevels(ev);
          this.lastUpdateId = ev.u;
          this.ts.depth = now;
          return 'applied';
        }
        this.synced = false; this.awaitFirst = false; this.depthBuffer = [ev];
        return 'resync';
      }
      if (ev.pu !== this.lastUpdateId) {
        this.synced = false;
        this.depthBuffer = [ev];
        this.log(now, 'Emir defteri senkronu koptu (pu≠u), yeniden kuruluyor');
        return 'resync';
      }
      this._applyLevels(ev);
      this.lastUpdateId = ev.u;
      this.ts.depth = now;
      return 'applied';
    }

    /** Snapshot uygular. Dönen değer: true (senkron), false (snapshot çok eski, yeniden al). */
    applySnapshot(snap, now) {
      const L = snap.lastUpdateId;
      this.bids.clear(); this.asks.clear();
      for (const [p, q] of snap.bids) if (+q > 0) this.bids.set(+p, +q);
      for (const [p, q] of snap.asks) if (+q > 0) this.asks.set(+p, +q);
      this.lastUpdateId = L;
      const buf = this.depthBuffer.filter((e) => e.u >= L);
      if (buf.length && buf[0].U > L) { this.synced = false; return false; }
      let first = true;
      for (const e of buf) {
        if (first) {
          if (!(e.U <= L && e.u >= L)) continue;
          first = false;
        } else if (e.pu !== this.lastUpdateId) { this.synced = false; this.depthBuffer = []; return false; }
        this._applyLevels(e);
        this.lastUpdateId = e.u;
      }
      this.depthBuffer = [];
      this.synced = true;
      this.awaitFirst = first; // tampon boşsa ilk akış olayı yine U<=L<=u kuralıyla kontrol edilir
      this.ts.depth = now;
      return true;
    }

    _applyLevels(ev) {
      for (const [p, q] of ev.b) { const P = +p, Q = +q; if (Q === 0) this.bids.delete(P); else this.bids.set(P, Q); }
      for (const [p, q] of ev.a) { const P = +p, Q = +q; if (Q === 0) this.asks.delete(P); else this.asks.set(P, Q); }
    }

    /** Sıralı seviyeler: bids azalan, asks artan. [[p,q],...] */
    levels(side, n = 1000) {
      const m = side === 'bid' ? this.bids : this.asks;
      const arr = Array.from(m.entries());
      arr.sort(side === 'bid' ? (a, b) => b[0] - a[0] : (a, b) => a[0] - b[0]);
      return arr.length > n ? arr.slice(0, n) : arr;
    }

    applyBookTicker(d, now) {
      this.bt = { bid: +d.b, bidQty: +d.B, ask: +d.a, askQty: +d.A, T: d.T || d.E || now };
      this.ts.bookTicker = now;
    }

    best() {
      if (this.bt && this.bt.bid > 0 && this.bt.ask > 0) return { bid: this.bt.bid, ask: this.bt.ask };
      let bid = 0, ask = Infinity;
      for (const p of this.bids.keys()) if (p > bid) bid = p;
      for (const p of this.asks.keys()) if (p < ask) ask = p;
      if (bid > 0 && isFinite(ask)) return { bid, ask };
      if (this.extBands && this.extBands.mid) return { bid: this.extBands.mid, ask: this.extBands.mid };
      return null;
    }

    mid() {
      const b = this.best();
      if (b) return (b.bid + b.ask) / 2;
      return this.lastPrice();
    }

    lastPrice() {
      if (this.trades.length) return this.trades[this.trades.length - 1].p;
      if (this.k1.length) return this.k1[this.k1.length - 1].c;
      return this.mark;
    }

    // --- işlemler
    addTrade(T, p, q, buy, now) {
      this.trades.push({ T, p, q, buy });
      this.ts.trade = now == null ? T : now;
      const t = Math.floor(T / 1000) * 1000;
      const s = this.sec[this.sec.length - 1];
      const n = p * q;
      if (s && s.t === t) {
        if (p > s.h) s.h = p;
        if (p < s.l) s.l = p;
        s.c = p; s.n++;
        if (buy) s.buy += n; else s.sell += n;
        if (n > s.maxQ) s.maxQ = n;
      } else if (!s || t > s.t) {
        // Boş saniyeleri doldur (fiyat aynı, hacim 0): zaman pencereleri doğru kalsın.
        if (s) for (let x = s.t + 1000; x < t && x > t - 120000; x += 1000) this.sec.push({ t: x, o: s.c, h: s.c, l: s.c, c: s.c, buy: 0, sell: 0, n: 0, maxQ: 0 });
        this.sec.push({ t, o: s ? s.c : p, h: Math.max(p, s ? s.c : p), l: Math.min(p, s ? s.c : p), c: p, buy: buy ? n : 0, sell: buy ? 0 : n, n: 1, maxQ: n });
      } else {
        // Geç gelen işlem: ilgili (yakın geçmişteki) saniyeye ekle.
        for (let i = this.sec.length - 2; i >= 0 && i >= this.sec.length - 10; i--) {
          const b = this.sec[i];
          if (b.t !== t) continue;
          if (p > b.h) b.h = p;
          if (p < b.l) b.l = p;
          b.n++;
          if (buy) b.buy += n; else b.sell += n;
          break;
        }
      }
      if (this.trades.length > 60000 || this.trades[0].T < T - this.tradeKeepMs - 30000) this._pruneTrades(T);
      if (this.sec.length > 1200) this.sec.splice(0, this.sec.length - 900);
    }

    _pruneTrades(T) {
      const cut = T - this.tradeKeepMs;
      const i = U.lowerBound(this.trades, cut, 'T');
      const extra = Math.max(0, this.trades.length - 60000);
      this.trades.splice(0, Math.max(i, extra));
    }

    // --- mumlar
    applyKline(k, now) {
      const row = { t: +k.t, o: +k.o, h: +k.h, l: +k.l, c: +k.c, v: +k.v, qv: +k.q, tb: +k.V, tbq: +k.Q, n: +k.n, closed: !!k.x };
      const arr = this.k1;
      const last = arr[arr.length - 1];
      if (last && last.t === row.t) arr[arr.length - 1] = row;
      else if (!last || row.t > last.t) { arr.push(row); if (arr.length > 1000) arr.shift(); }
      this.ts.kline = now;
    }

    seedKlines(raw) {
      // REST satırı: [openTime, o, h, l, c, v, closeTime, quoteVol, n, takerBuyBase, takerBuyQuote, ignore]
      this.k1 = raw.map((x) => ({ t: +x[0], o: +x[1], h: +x[2], l: +x[3], c: +x[4], v: +x[5], qv: +x[7], n: +x[8], tb: +x[9], tbq: +x[10], closed: true }));
      if (this.k1.length) this.k1[this.k1.length - 1].closed = false;
    }

    // --- vadeli metrikleri
    applyMark(d, now) {
      this.mark = +d.p; this.index = +d.i; this.funding = +d.r; this.nextFunding = +d.T;
      this.ts.mark = now;
    }

    addLiq(o, now) {
      // Emir tarafı SELL = long pozisyon tasfiye edildi; BUY = short tasfiye edildi.
      const p = +o.ap || +o.p;
      this.liqs.push({ T: +o.T, side: o.S === 'SELL' ? 'long' : 'short', usd: p * (+o.z || +o.q), p });
      const cut = now - 30 * 60e3;
      while (this.liqs.length && this.liqs[0].T < cut) this.liqs.shift();
    }

    setOI(t, oi, now) {
      const last = this.oi[this.oi.length - 1];
      if (!last || t > last.t) this.oi.push({ t, oi });
      while (this.oi.length > 400) this.oi.shift();
      this.ts.oi = now;
    }

    // --- derinlik geçmişi (likidite değişim hızı için)
    bandDepth(mid) {
      if (this.extBands) return this.extBands;
      const out = { mid, bid: {}, ask: {} };
      for (const b of BANDS) { out.bid[b] = 0; out.ask[b] = 0; }
      const maxB = BANDS[BANDS.length - 1];
      for (const [p, q] of this.bids) {
        const d = (mid - p) / mid * 100;
        if (d < 0 || d > maxB) continue;
        for (const b of BANDS) if (d <= b) out.bid[b] += p * q;
      }
      for (const [p, q] of this.asks) {
        const d = (p - mid) / mid * 100;
        if (d < 0 || d > maxB) continue;
        for (const b of BANDS) if (d <= b) out.ask[b] += p * q;
      }
      return out;
    }

    sampleDepth(now) {
      const mid = this.mid();
      if (!mid) return;
      if (!this.extBands && !this.synced && !this.bids.size) return;
      const last = this.depthHist[this.depthHist.length - 1];
      if (last && now - last.t < 900) return;
      const bd = this.bandDepth(mid);
      this.depthHist.push({ t: now, mid, bid: bd.bid, ask: bd.ask });
      const cut = now - 10 * 60e3;
      while (this.depthHist.length && this.depthHist[0].t < cut) this.depthHist.shift();
    }

    log(now, msg) {
      this.events.push({ t: now, msg });
      if (this.events.length > 50) this.events.shift();
    }

    /** Veri tazeliği. level: ok | degraded | stale */
    quality(now) {
      const issues = [];
      const age = (k) => (this.ts[k] ? now - this.ts[k] : Infinity);
      const hasBook = this.extBands || this.synced;
      if (!hasBook) issues.push({ k: 'depth', msg: 'Emir defteri senkron değil' });
      else if (!this.extBands && age('depth') > STALE_MS.depth) issues.push({ k: 'depth', msg: `Emir defteri ${Math.round(age('depth') / 1000)} sn gecikmeli` });
      if (age('trade') > STALE_MS.trade) issues.push({ k: 'trade', msg: 'Son 60 sn işlem verisi yok' });
      if (age('kline') > STALE_MS.kline) issues.push({ k: 'kline', msg: 'Mum akışı gecikmeli' });
      if (!this.extBands && age('mark') > STALE_MS.mark) issues.push({ k: 'mark', msg: 'Mark/funding akışı gecikmeli' });
      if (age('oi') > STALE_MS.oi && !this.oiHist.length) issues.push({ k: 'oi', msg: 'Open interest alınamadı' });
      const critical = issues.some((x) => x.k === 'depth' || x.k === 'trade' || x.k === 'kline');
      return {
        level: critical ? 'stale' : issues.length ? 'degraded' : 'ok',
        issues,
        ages: { depth: age('depth'), trade: age('trade'), kline: age('kline'), mark: age('mark'), oi: age('oi') },
      };
    }
  }

  // ------------------------------------------------------------------ RestClient
  class RestClient {
    constructor(opts = {}) {
      this.base = opts.base || REST_BASE;
      this.fetch = opts.fetch || ((...a) => fetch(...a));
      this.limit = 2400;          // REQUEST_WEIGHT / dk (IP başına)
      this.softShare = opts.softShare || 0.6; // bu orandan sonra öncelikli olmayan çağrıları ertele
      this.used = 0; this.usedAt = 0;
      this.blockedUntil = 0;
      this.lastError = null;
      this.cache = new Map();
    }

    usedWeight(now = Date.now()) {
      // Başlık dakika penceresi içindir; bir dakika geçtiyse sıfırlanmış sayılır.
      return now - this.usedAt > 60e3 ? 0 : this.used;
    }

    canSpend(w, priority = 'normal', now = Date.now()) {
      if (now < this.blockedUntil) return false;
      const cap = priority === 'high' ? 0.85 : this.softShare;
      return this.usedWeight(now) + w <= this.limit * cap;
    }

    async get(path, params = {}, { timeout = 9000, cacheMs = 0, weight = 1, priority = 'normal' } = {}) {
      const qs = Object.entries(params).filter(([, v]) => v != null).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
      const url = this.base + path + (qs ? '?' + qs : '');
      const now = Date.now();
      if (cacheMs) {
        const c = this.cache.get(url);
        if (c && now - c.t < cacheMs) return c.v;
      }
      if (now < this.blockedUntil) throw Object.assign(new Error(`Rate limit beklemesi (${Math.ceil((this.blockedUntil - now) / 1000)} sn)`), { status: 429 });
      if (!this.canSpend(weight, priority, now)) throw Object.assign(new Error('Ağırlık bütçesi dolu, çağrı ertelendi'), { status: 0, deferred: true });
      const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = setTimeout(() => ctl && ctl.abort(), timeout);
      let r;
      try {
        r = await this.fetch(url, ctl ? { signal: ctl.signal } : {});
      } catch (e) {
        this.lastError = e.message;
        throw e;
      } finally { clearTimeout(timer); }
      const h = r.headers && r.headers.get ? r.headers.get('x-mbx-used-weight-1m') : null;
      if (h != null) { this.used = +h; this.usedAt = Date.now(); }
      if (r.status === 429 || r.status === 418) {
        const ra = r.headers && r.headers.get ? +r.headers.get('retry-after') : 0;
        this.blockedUntil = Date.now() + Math.max(ra || 0, r.status === 418 ? 300 : 60) * 1000;
        const e = new Error(r.status === 418 ? 'IP geçici olarak engellendi (418)' : 'Rate limit aşıldı (429)');
        e.status = r.status; this.lastError = e.message; throw e;
      }
      if (!r.ok) {
        const e = new Error('HTTP ' + r.status + (r.status === 451 ? ' (bölge engeli: Binance vadeli bu konumdan erişime kapalı)' : ''));
        e.status = r.status; this.lastError = e.message; throw e;
      }
      const v = await r.json();
      if (cacheMs) this.cache.set(url, { t: Date.now(), v });
      return v;
    }
  }

  // ------------------------------------------------------------------ WebSocket bağlantısı
  class Socket {
    constructor(name, url, onMsg, opts = {}) {
      this.name = name; this.url = url; this.onMsg = onMsg;
      this.WS = opts.WebSocket || (typeof WebSocket !== 'undefined' ? WebSocket : null);
      this.silentMs = opts.silentMs || 30000;
      this.status = 'bağlanıyor'; this.retry = 0; this.lastMsg = 0; this.closed = false;
      this.onOpen = opts.onOpen || (() => {});
      this.onDrop = opts.onDrop || (() => {});
      this.connect();
    }
    connect() {
      if (this.closed || !this.WS) return;
      this.status = 'bağlanıyor';
      let ws;
      try { ws = new this.WS(this.url); } catch (e) { this.fail(); return; }
      this.ws = ws; this.openedAt = Date.now(); this.got = false;
      ws.onopen = () => { this.status = 'açık'; this.onOpen(); };
      ws.onmessage = (e) => {
        if (!this.got) { this.got = true; this.retry = 0; this.status = 'canlı'; }
        this.lastMsg = Date.now();
        let m; try { m = JSON.parse(e.data); } catch { return; }
        if (m && m.data) this.onMsg(m.stream || '', m.data);
      };
      ws.onerror = () => {};
      ws.onclose = () => { if (this.ws === ws) this.fail(); };
    }
    fail() {
      if (this.closed) return;
      this.status = 'koptu, yeniden bağlanıyor';
      this.onDrop();
      const wait = Math.min(30000, 1000 * Math.pow(2, this.retry++));
      clearTimeout(this.reconTimer);
      this.reconTimer = setTimeout(() => this.connect(), wait);
    }
    watchdog(now) {
      if (!this.ws || this.closed) return;
      if (this.got && now - this.lastMsg > this.silentMs) { this.status = 'sessiz, yenileniyor'; try { this.ws.close(); } catch { /* */ } }
      else if (now - this.openedAt > 23 * 3600e3) { try { this.ws.close(); } catch { /* */ } } // bağlantı 24 saat geçerli
    }
    close() { this.closed = true; clearTimeout(this.reconTimer); try { this.ws && this.ws.close(); } catch { /* */ } }
  }

  // ------------------------------------------------------------------ MarketFeed
  class MarketFeed {
    constructor(symbol, opts = {}) {
      this.symbol = symbol.toUpperCase();
      this.rest = opts.rest || new RestClient();
      this.opts = opts;
      this.state = null;
      this.sockets = [];
      this.timers = [];
      this.errors = [];
      this.lastSnapAt = 0;
    }

    async start() {
      const s = this.symbol;
      const info = await this.rest.get('/fapi/v1/exchangeInfo', {}, { cacheMs: 3600e3, weight: 1, priority: 'high' });
      const m = (info.symbols || []).find((x) => x.symbol === s);
      if (!m) throw new Error(`${s} USDⓈ-M vadeli sembolü bulunamadı`);
      if (m.status !== 'TRADING') throw new Error(`${s} şu an işlemde değil (${m.status})`);
      const pf = (m.filters || []).find((f) => f.filterType === 'PRICE_FILTER');
      this.state = new MarketState(s, { tick: pf ? +pf.tickSize : 0 });
      const st = this.state;
      st.contractType = m.contractType;

      const kl = await this.rest.get('/fapi/v1/klines', { symbol: s, interval: '1m', limit: 500 }, { weight: 5, priority: 'high' });
      st.seedKlines(kl);
      st.ts.kline = Date.now();
      try {
        const at = await this.rest.get('/fapi/v1/aggTrades', { symbol: s, limit: 1000 }, { weight: 20, priority: 'high' });
        const now = Date.now();
        for (const t of at) st.addTrade(+t.T, +t.p, +t.q, !t.m, now);
      } catch (e) { this.err('aggTrades', e); }

      const ls = s.toLowerCase();
      const WS = this.opts.WebSocket;
      this.pub = new Socket('defter', WS_PUBLIC + [`${ls}@depth@100ms`, `${ls}@bookTicker`].join('/'), (stream, d) => this.onPublic(stream, d), {
        WebSocket: WS, silentMs: 15000,
        onDrop: () => { st.synced = false; st.depthBuffer = []; },
      });
      this.mkt = new Socket('işlem', WS_MARKET + [`${ls}@aggTrade`, `${ls}@markPrice@1s`, `${ls}@kline_1m`, `${ls}@forceOrder`].join('/'), (stream, d) => this.onMarket(stream, d), { WebSocket: WS, silentMs: 20000 });
      this.sockets.push(this.pub, this.mkt);

      this.every(10e3, () => this.pollOI(), true);
      this.every(60e3, () => this.pollStats(), true);
      this.every(600e3, () => this.pollFunding(), true);
      this.every(5e3, () => { const n = Date.now(); for (const k of this.sockets) k.watchdog(n); this.maybeSnapshot(); });
      return st;
    }

    every(ms, fn, now = false) {
      if (now) Promise.resolve().then(fn).catch(() => {});
      this.timers.push(setInterval(() => { Promise.resolve().then(fn).catch(() => {}); }, ms));
    }

    err(where, e) {
      this.errors.push({ t: Date.now(), where, msg: e.message || String(e) });
      if (this.errors.length > 30) this.errors.shift();
    }

    onPublic(stream, d) {
      const now = Date.now();
      if (d.e === 'depthUpdate') {
        const r = this.state.feedDepthEvent(d, now);
        if (r !== 'applied') this.maybeSnapshot();
      } else if (d.e === 'bookTicker' || (d.b && d.a && d.B != null)) this.state.applyBookTicker(d, now);
    }

    onMarket(stream, d) {
      const now = Date.now();
      const st = this.state;
      if (d.e === 'aggTrade') st.addTrade(+d.T, +d.p, +d.q, !d.m, now);
      else if (d.e === 'kline') st.applyKline(d.k, now);
      else if (d.e === 'markPriceUpdate') st.applyMark(d, now);
      else if (d.e === 'forceOrder') st.addLiq(d.o, now);
    }

    async maybeSnapshot() {
      const st = this.state;
      if (!st || st.synced || this.snapPending) return;
      if (!st.depthBuffer.length) return; // önce akıştan olay biriksin
      if (Date.now() - this.lastSnapAt < 3000) return;
      this.snapPending = true;
      this.lastSnapAt = Date.now();
      try {
        const snap = await this.rest.get('/fapi/v1/depth', { symbol: this.symbol, limit: 1000 }, { weight: 20, priority: 'high' });
        const ok = st.applySnapshot(snap, Date.now());
        if (!ok) st.log(Date.now(), 'Snapshot akıştan eski kaldı, tekrar alınacak');
      } catch (e) { this.err('depth', e); } finally { this.snapPending = false; }
    }

    async pollOI() {
      try {
        const r = await this.rest.get('/fapi/v1/openInterest', { symbol: this.symbol }, { weight: 1 });
        this.state.setOI(+r.time || Date.now(), +r.openInterest, Date.now());
      } catch (e) { this.err('openInterest', e); }
    }

    async pollStats() {
      const s = this.symbol, st = this.state;
      const p = { symbol: s, period: '5m', limit: 30 };
      const ts = (x) => +x.timestamp;
      try {
        const h = await this.rest.get('/futures/data/openInterestHist', p, { weight: 1 });
        st.oiHist = h.map((x) => ({ t: ts(x), oi: +x.sumOpenInterest, oiv: +x.sumOpenInterestValue })).sort((a, b) => a.t - b.t);
      } catch (e) { this.err('openInterestHist', e); }
      try {
        const h = await this.rest.get('/futures/data/takerlongshortRatio', p, { weight: 1 });
        st.takerLS = h.map((x) => ({ t: ts(x), ratio: +x.buySellRatio, buyVol: +x.buyVol, sellVol: +x.sellVol })).sort((a, b) => a.t - b.t);
      } catch (e) { this.err('takerlongshortRatio', e); }
      try {
        const h = await this.rest.get('/futures/data/globalLongShortAccountRatio', p, { weight: 1 });
        st.globalLS = h.map((x) => ({ t: ts(x), ratio: +x.longShortRatio, long: +x.longAccount })).sort((a, b) => a.t - b.t);
      } catch (e) { this.err('globalLongShortAccountRatio', e); }
      try {
        const h = await this.rest.get('/futures/data/topLongShortAccountRatio', p, { weight: 1 });
        st.topLS = h.map((x) => ({ t: ts(x), ratio: +x.longShortRatio, long: +x.longAccount })).sort((a, b) => a.t - b.t);
      } catch (e) { this.err('topLongShortAccountRatio', e); }
    }

    async pollFunding() {
      try {
        const h = await this.rest.get('/fapi/v1/fundingRate', { symbol: this.symbol, limit: 30 }, { weight: 1 });
        this.state.fundingHist = h.map((x) => ({ t: +x.fundingTime, rate: +x.fundingRate }));
      } catch (e) { this.err('fundingRate', e); }
      if (this.state.mark == null) {
        try {
          const p = await this.rest.get('/fapi/v1/premiumIndex', { symbol: this.symbol }, { weight: 1 });
          this.state.applyMark({ p: p.markPrice, i: p.indexPrice, r: p.lastFundingRate, T: p.nextFundingTime }, Date.now());
        } catch (e) { this.err('premiumIndex', e); }
      }
    }

    socketStatus() { return this.sockets.map((k) => ({ name: k.name, status: k.status, lastMsg: k.lastMsg })); }

    stop() {
      for (const t of this.timers) clearInterval(t);
      this.timers = [];
      for (const k of this.sockets) k.close();
      this.sockets = [];
    }
  }

  return { MarketState, RestClient, MarketFeed, Socket, BANDS, STALE_MS, REST_BASE, WS_PUBLIC, WS_MARKET };
});
