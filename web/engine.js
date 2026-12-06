/* Sinyal motoru: saf fonksiyonlar (tarayıcı + Node testleri).
 *
 * Her coin için 0..1 arası birkaç bileşen hesaplanır, ağırlıklı toplamı -100..+100
 * arası bir "skor" verir (+ = LONG, - = SHORT). Hedef / stop / süre, coinin
 * kendi oynaklığından (ATR) türetilir. Aynı mantık Python tarafında
 * binance_mcp/signals.py içinde de var; birini değiştirirsen diğerini de güncelle.
 */
(function (root) {
  'use strict';

  const WEIGHTS = {
    flow30: 0.18,  // son 30 sn agresif alım-satım dengesi
    flow120: 0.07, // son 2 dk agresif alım-satım dengesi
    book: 0.15,    // emir defteri dengesi (fiyata yakın seviyeler ağırlıklı)
    micro: 0.12,   // son 15 sn / 60 sn fiyat ivmesi
    m1: 0.14,      // 1 dk mum momentumu
    m3: 0.10,      // 3 dk mum momentumu
    m5: 0.10,      // 5 dk mum momentumu
    t15: 0.10,     // 15 dk trend filtresi
    deriv: 0.04,   // vadeli: açık pozisyon (OI) ve fonlama
  };

  const LABELS = {
    flow30: 'Akış 30sn', flow120: 'Akış 2dk', book: 'Defter', micro: 'İvme',
    m1: '1dk', m3: '3dk', m5: '5dk', t15: '15dk trend', deriv: 'OI/Fonlama',
  };

  const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
  const tanh = Math.tanh;
  const isNum = (x) => typeof x === 'number' && isFinite(x);

  function emaSeries(vals, n) {
    if (vals.length < n || n <= 0) return [];
    const k = 2 / (n + 1);
    let prev = 0;
    for (let i = 0; i < n; i++) prev += vals[i];
    prev /= n;
    const out = new Array(n - 1).fill(null);
    out.push(prev);
    for (let i = n; i < vals.length; i++) {
      prev = vals[i] * k + prev * (1 - k);
      out.push(prev);
    }
    return out;
  }

  function lastEma(vals, n) {
    const s = emaSeries(vals, n);
    return s.length ? s[s.length - 1] : null;
  }

  /** Wilder RSI, son değer. */
  function rsi(closes, n = 14) {
    if (closes.length <= n) return null;
    let g = 0, l = 0;
    for (let i = 1; i <= n; i++) {
      const d = closes[i] - closes[i - 1];
      if (d > 0) g += d; else l -= d;
    }
    g /= n; l /= n;
    for (let i = n + 1; i < closes.length; i++) {
      const d = closes[i] - closes[i - 1];
      g = (g * (n - 1) + Math.max(d, 0)) / n;
      l = (l * (n - 1) + Math.max(-d, 0)) / n;
    }
    if (l === 0) return g > 0 ? 100 : 50;
    return 100 - 100 / (1 + g / l);
  }

  /** Wilder ATR, son değer. candles: [{o,h,l,c}] */
  function atr(c, n = 14) {
    if (c.length <= n) return null;
    const tr = [];
    for (let i = 1; i < c.length; i++) {
      tr.push(Math.max(c[i].h - c[i].l, Math.abs(c[i].h - c[i - 1].c), Math.abs(c[i].l - c[i - 1].c)));
    }
    let a = 0;
    for (let i = 0; i < n; i++) a += tr[i];
    a /= n;
    for (let i = n; i < tr.length; i++) a = (a * (n - 1) + tr[i]) / n;
    return a;
  }

  /** Fiyata yakın seviyeleri daha ağır sayan defter dengesi: -1 (satıcı) .. +1 (alıcı). */
  function bookImbalance(bids, asks, mid, halfPct = 0.25) {
    if (!bids || !asks || !bids.length || !asks.length || !mid) return 0;
    const side = (levels) => {
      let s = 0;
      for (const [p, q] of levels) {
        const dist = Math.abs(p - mid) / mid * 100;
        s += p * q * Math.exp(-dist / halfPct);
      }
      return s;
    };
    const b = side(bids), a = side(asks);
    return b + a > 0 ? (b - a) / (b + a) : 0;
  }

  /** Agresif alım/satım dengesi. trades: [{T, p, q, buy}] */
  function flow(trades, now, ms) {
    let buy = 0, sell = 0, n = 0;
    for (let i = trades.length - 1; i >= 0; i--) {
      const t = trades[i];
      if (t.T < now - ms) break;
      const v = t.p * t.q;
      if (t.buy) buy += v; else sell += v;
      n++;
    }
    const tot = buy + sell;
    const ratio = tot > 0 ? (buy - sell) / tot : 0;
    // Az işlem varsa güveni düşür.
    return { ratio, conf: ratio * (n / (n + 6)), quote: tot, n };
  }

  /** ts anındaki (veya hemen önceki) saniyelik kapanış fiyatı. */
  function priceAt(sec, ts) {
    for (let i = sec.length - 1; i >= 0; i--) if (sec[i].t <= ts) return sec[i].c;
    return sec.length ? sec[0].o : null;
  }

  /** Mum momentumu: EMA9/EMA21 farkı + son 3 mum eğimi, coinin oynaklığına göre normalize. */
  function momentum(candles) {
    if (!candles || candles.length < 22) return null;
    const closes = candles.map((k) => k.c);
    const e9 = lastEma(closes, 9), e21 = lastEma(closes, 21);
    const a = atr(candles, 14);
    const last = closes[closes.length - 1];
    if (!a || !last || !e21) return null;
    const aPct = Math.max(a / last * 100, 1e-6);
    const d = (e9 - e21) / e21 * 100;
    const slope = (last - closes[closes.length - 4]) / last * 100;
    return clamp(0.6 * tanh(1.5 * d / aPct) + 0.4 * tanh(slope / aPct), -1, 1);
  }

  /**
   * Bir coinin anlık değerlendirmesi.
   * coin: {k:{'1m','3m','5m','15m'}, sec, trades, book:{bids,asks}, last, tick,
   *        funding?, oiChg15?}
   */
  function evaluate(coin, s, now) {
    const k1 = coin.k['1m'] || [], k3 = coin.k['3m'] || [], k5 = coin.k['5m'] || [], k15 = coin.k['15m'] || [];
    const last = coin.last;
    const book = coin.book;
    const out = { ready: false, score: 0, side: null, comps: {}, reasons: [], warn: [] };
    if (!last || k1.length < 30 || k5.length < 22 || k15.length < 22 || k3.length < 22 || !book || !book.bids.length || !book.asks.length) {
      out.why = 'veri yükleniyor';
      return out;
    }
    const bid = book.bids[0][0], ask = book.asks[0][0];
    const mid = (bid + ask) / 2;
    const spreadPct = (ask - bid) / mid * 100;
    const tickPct = coin.tick ? coin.tick / mid * 100 : 0;
    const atr1 = atr(k1.slice(-60), 14), atr5 = atr(k5.slice(-60), 14);
    const atr1Pct = atr1 / last * 100, atr5Pct = atr5 / last * 100;

    const f30 = flow(coin.trades, now, 30000), f120 = flow(coin.trades, now, 120000);
    const p15 = priceAt(coin.sec, now - 15000), p60 = priceAt(coin.sec, now - 60000);
    const ch15 = p15 ? (last - p15) / p15 * 100 : 0, ch60 = p60 ? (last - p60) / p60 * 100 : 0;
    const a1 = Math.max(atr1Pct, 1e-6);

    const c = {
      flow30: f30.conf,
      flow120: f120.conf,
      book: bookImbalance(book.bids, book.asks, mid),
      micro: clamp(0.6 * tanh(2 * ch15 / a1) + 0.4 * tanh(ch60 / a1), -1, 1),
      m1: momentum(k1) || 0,
      m3: momentum(k3) || 0,
      m5: momentum(k5) || 0,
      t15: momentum(k15) || 0,
      deriv: 0,
    };
    if (isNum(coin.oiChg15) || isNum(coin.funding)) {
      const k15last = k15[k15.length - 1];
      const pch = k15last ? (last - k15last.o) : 0;
      const oi = isNum(coin.oiChg15) ? Math.sign(pch) * tanh(coin.oiChg15 / 1.5) : 0;
      const fund = isNum(coin.funding) ? -tanh(coin.funding * 100 / 0.05) : 0; // aşırı fonlama = kalabalık taraf
      c.deriv = clamp(0.7 * oi + 0.3 * fund, -1, 1);
    }

    let raw = 0;
    for (const key in WEIGHTS) raw += WEIGHTS[key] * c[key];

    const r1 = rsi(k1.map((x) => x.c).slice(-100));
    const r5 = rsi(k5.map((x) => x.c).slice(-100));
    // Hacim patlaması: (son kapanan dakika ya da süren dakikanın dakikalık hızı) / önceki 20 dakika ortalaması
    const vols = k1.map((x) => x.v);
    const prev = vols.slice(-22, -2);
    const avgPrev = prev.reduce((a, b) => a + b, 0) / Math.max(prev.length, 1);
    const elapsed = clamp((now - k1[k1.length - 1].t) / 60000, 0.25, 1);
    const curRate = vols[vols.length - 1] / elapsed;
    const volRatio = avgPrev > 0 ? Math.max(vols[vols.length - 2], curRate) / avgPrev : 1;

    if (raw > 0 && ((r1 !== null && r1 > 78) || (r5 !== null && r5 > 75))) { raw *= 0.7; out.warn.push('RSI aşırı alımda'); }
    if (raw < 0 && ((r1 !== null && r1 < 22) || (r5 !== null && r5 < 25))) { raw *= 0.7; out.warn.push('RSI aşırı satımda'); }
    if (volRatio > 2) raw *= 1.15;
    const dir = Math.sign(raw);
    const agree = ['flow30', 'book', 'micro', 'm1', 'm3', 'm5'].filter((x) => Math.sign(c[x]) === dir && Math.abs(c[x]) > 0.1).length;
    if (agree >= 5) raw *= 1.1;
    if (dir !== 0 && Math.sign(c.t15) === -dir && Math.abs(c.t15) > 0.3) out.warn.push('15dk trend ters yönde');
    raw = clamp(raw, -1, 1);

    const score = Math.round(raw * 100);
    const side = score > 0 ? 'LONG' : score < 0 ? 'SHORT' : null;

    // ---- hedef / stop / süre
    const targetPct = Math.max(s.minTarget, Math.min(0.8 * atr5Pct, Math.max(1.2, s.minTarget)));
    const stopFloor = Math.max(1.0 * atr1Pct, 3 * tickPct, 2 * spreadPct, 0.15);
    const stopPct = Math.max(targetPct / s.rr, stopFloor);
    const rrOk = targetPct / stopPct >= 1.2;
    // Rastgele yürüyüşte hedefe uzaklık ~ ATR1m * sqrt(dk). Güçlü trendde ~ ATR1m * dk.
    const tMin = Math.max(1, targetPct / a1);
    const tMax = Math.max(tMin + 1, Math.pow(targetPct / a1, 2));
    const tMid = Math.sqrt(tMin * tMax); // tipik süre

    out.ready = true;
    out.score = score;
    out.side = side;
    out.comps = c;
    out.mid = mid; out.bid = bid; out.ask = ask;
    out.spreadPct = spreadPct; out.tickPct = tickPct;
    out.atr1Pct = atr1Pct; out.atr5Pct = atr5Pct;
    out.rsi1 = r1; out.rsi5 = r5; out.volRatio = volRatio;
    out.ch15 = ch15; out.ch60 = ch60;
    out.flow30 = f30; out.flow120 = f120;
    out.agree = agree;
    out.targetPct = targetPct; out.stopPct = stopPct; out.rrOk = rrOk;
    out.tMin = tMin; out.tMax = tMax; out.tMid = tMid;
    out.slow = tMid > s.maxMin;
    out.reasons = reasons(c, side, volRatio, f30);
    return out;
  }

  function reasons(c, side, volRatio, f30) {
    if (!side) return [];
    const d = side === 'LONG' ? 1 : -1;
    const r = [];
    const pctBuy = Math.round((f30.ratio + 1) * 50);
    if (c.flow30 * d > 0.25) r.push(d > 0 ? `Son 30 sn alımlar baskın (%${pctBuy} alım)` : `Son 30 sn satışlar baskın (%${100 - pctBuy} satış)`);
    if (c.book * d > 0.2) r.push(d > 0 ? 'Defterde alıcılar ağır' : 'Defterde satıcılar ağır');
    if (c.micro * d > 0.3) r.push(d > 0 ? 'Fiyat son saniyelerde hızlanıyor ↑' : 'Fiyat son saniyelerde hızlanıyor ↓');
    const tfs = ['m1', 'm3', 'm5'].filter((k) => c[k] * d > 0.2).map((k) => LABELS[k]);
    if (tfs.length) r.push(`${tfs.join('/')} momentum ${d > 0 ? 'yukarı' : 'aşağı'}`);
    if (c.t15 * d > 0.2) r.push('15dk trend aynı yönde');
    if (c.deriv * d > 0.2) r.push('OI/fonlama destekliyor');
    if (volRatio > 2) r.push(`Hacim patlaması x${volRatio.toFixed(1)}`);
    return r;
  }

  function roundTick(p, tick, mode) {
    if (!tick) return p;
    const n = p / tick;
    const r = mode === 'down' ? Math.floor(n + 1e-9) : mode === 'up' ? Math.ceil(n - 1e-9) : Math.round(n);
    return +(r * tick).toFixed(12);
  }

  function decimals(tick) {
    if (!tick) return 6;
    const s = tick.toString();
    if (s.includes('e-')) return parseInt(s.split('e-')[1], 10);
    const i = s.indexOf('.');
    return i < 0 ? 0 : s.length - i - 1;
  }

  /**
   * İşlem planı: giriş (limit, en iyi alış/satış), hedef, stop, kaldıraç bazında
   * marjin getirisi (komisyon dahil) ve yaklaşık izole likidasyon fiyatı.
   */
  function plan(ev, s, tick) {
    if (!ev.ready || !ev.side) return null;
    const long = ev.side === 'LONG';
    const entry = long ? ev.bid : ev.ask;
    const tp = roundTick(entry * (1 + (long ? 1 : -1) * ev.targetPct / 100), tick, long ? 'up' : 'down');
    const sl = roundTick(entry * (1 - (long ? 1 : -1) * ev.stopPct / 100), tick, long ? 'down' : 'up');
    const tpPct = Math.abs(tp - entry) / entry * 100;
    const slPct = Math.abs(sl - entry) / entry * 100;
    const fee = 2 * s.takerFee; // giriş + çıkış, % cinsinden
    const levs = [5, 10, 20].map((lev) => {
      const liqMove = 1 / lev - s.mmr / 100; // izole, yaklaşık
      const liq = entry * (1 - (long ? 1 : -1) * liqMove);
      return { lev, win: (tpPct - fee) * lev, loss: -(slPct + fee) * lev, liq, liqPct: liqMove * 100 };
    });
    return { side: ev.side, entry, tp, sl, tpPct, slPct, fee, levs, tMin: ev.tMin, tMax: ev.tMax, tMid: ev.tMid, rr: tpPct / slPct };
  }

  /** "~6 dk (3–12 dk)" */
  function fmtEta(tMin, tMid, tMax) {
    return `~${fmtMin(tMid)} (${fmtMin(tMin).replace(' dk', '')}–${fmtMin(tMax)})`;
  }

  function fmtMin(m) {
    if (m < 1.5) return '~1 dk';
    if (m > 120) return '>2 sa';
    return Math.round(m) + ' dk';
  }

  const E = { WEIGHTS, LABELS, clamp, emaSeries, lastEma, rsi, atr, bookImbalance, flow, priceAt, momentum, evaluate, plan, roundTick, decimals, fmtMin, fmtEta };
  root.Engine = E;
  if (typeof module !== 'undefined' && module.exports) module.exports = E;
})(typeof window !== 'undefined' ? window : globalThis);
