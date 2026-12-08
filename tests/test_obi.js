// Emir defteri etki modeli testleri (çevrimdışı): node --test tests/test_obi.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const O = require('../web/userscripts/binance-orderbook-impact.user.js');

// Kullanıcının örneği: fiyat 44.41, 44.60'ta 25 bin $, 44.65'te 100 bin $ satış duvarı; 44.20'de 60 bin $ alış
// duvarı. Diğer her kademede (0.01 tick) ~2 bin $ emir var.
function book() {
  const asks = [], bids = [], r2 = x => Math.round(x * 100) / 100;
  for (let i = 1; i <= 60; i++) {
    const pa = r2(44.41 + i * 0.01), pb = r2(44.41 - i * 0.01);
    asks.push([pa, (pa === 44.6 ? 25000 : pa === 44.65 ? 100000 : 2000 + (i % 3) * 300) / pa]);
    bids.push([pb, (pb === 44.2 ? 60000 : 2000 + (i % 4) * 250) / pb]);
  }
  return { asks, bids, mid: 44.415 };
}

test('piyasa emri defteri kademe kademe yer', () => {
  const { asks } = book();
  const small = O.marketImpact(asks, 1000);
  assert.strictEqual(small.last, 44.42);
  assert.strictEqual(small.nextBest, 44.42);
  assert.strictEqual(small.consumed, 0);
  const big = O.marketImpact(asks, 200000);
  assert.ok(big.last >= 44.7, 'büyük alım duvarları geçmeli');
  assert.ok(big.vwap > 44.42 && big.vwap < big.last);
  assert.ok(O.marketImpact(asks, 1e9).exhausted);
});

test('duvara ulaşmak ve yemek için gereken tutar', () => {
  const { asks } = book();
  const r = O.notionalTo(asks, 44.65, true);
  const before = asks.filter(([p]) => p < 44.65).reduce((t, [p, q]) => t + p * q, 0);
  assert.ok(Math.abs(r.reach - before) < 1e-6);
  assert.ok(Math.abs(r.eat - (before + 100000)) < 1e-6);
});

test('duvarlar bulunur ve senaryo fiyatı hesaplanır', () => {
  const { asks, bids, mid } = book();
  const g = O.groupLevels(asks, 0.01, true);
  const walls = O.findWalls(g, mid, { minNotional: 10000, mult: 4, maxDistPct: 3 });
  assert.deepStrictEqual(walls.map(w => w.price), [44.6, 44.65]);
  const sc = O.scenarios(asks, mid, walls, true);
  const w65 = sc.find(w => w.price === 44.65);
  assert.strictEqual(w65.afterPrice, 44.66);
  assert.ok(w65.afterPct > 0.5 && w65.afterPct < 0.6);
  assert.ok(w65.eat > 125000 + 40000 && w65.eat < 200000, 'duvar + aradaki emirler: ' + w65.eat);
  assert.strictEqual(w65.side, 'SAT');
  const bw = O.scenarios(bids, mid, O.findWalls(O.groupLevels(bids, 0.01, false), mid, { minNotional: 10000 }), false);
  assert.strictEqual(bw[0].price, 44.2);
  assert.strictEqual(bw[0].afterPrice, 44.19);
  assert.ok(O.imbalance(bids, asks, mid, 0.5) > 0, '±%0,5 içinde 44.20 alış duvarı satışlardan ağır');
});

test('kovalama küçük tickli coinde dağınık duvarı birleştirir', () => {
  const asks = [[1.0001, 10000], [1.0002, 10000], [1.0003, 10000], [1.0004, 10000], [1.0011, 10000]];
  const g = O.groupLevels(asks, 0.0005, true);
  assert.strictEqual(g.length, 2);
  assert.ok(Math.abs(g[0].qty - 40000) < 1e-9);
  assert.strictEqual(g[0].edge, 1.0004);
});

function klines(n, lam, rho, seed = 7) {
  let s = seed, f = 0;
  const rnd = () => { s = (s * 16807) % 2147483647; return s / 2147483647 - 0.5; };
  const out = [];
  let p = 100;
  for (let i = 0; i < n; i++) {
    f = rho * f + 50000 * rnd();
    const ret = lam * f + 0.02 * rnd();
    const o = p; p = p * (1 + ret / 100);
    const qv = 200000 + Math.abs(f);
    out.push({ o, c: p, h: Math.max(o, p), l: Math.min(o, p), qv, tbq: (qv + f) / 2 });
  }
  return out;
}

test('etki katsayısı (λ) ve akış kalıcılığı geçmişten öğrenilir', () => {
  const fit = O.fitImpact(klines(800, 2e-6, 0.5));
  assert.strictEqual(fit.model, 'lin');
  assert.ok(Math.abs(fit.lamLin / 2e-6 - 1) < 0.15, 'λ ' + fit.lamLin);
  assert.ok(fit.rho > 0.35 && fit.rho < 0.65, 'ρ ' + fit.rho);
  assert.ok(fit.r2 > 0.5);
  assert.strictEqual(O.fitImpact(klines(10, 1e-6, 0)), null);
});

function fitStub() { return { model: 'lin', lam: 2e-6, rho: 0.5, sigma1m: 0.1, medAbsFlow: 20000, r2: 0.4 }; }

test('tahmin: akış yönü ve duvar sınırı', () => {
  const { asks, bids, mid } = book();
  const walls = O.scenarios(asks, mid, O.findWalls(O.groupLevels(asks, 0.01, true), mid, { minNotional: 10000 }), true);
  const inp = { mid, fit: { ...fitStub(), lam: 1e-5 }, flowNow: 50000, imb: 0, trend: 0, tick: 0.01, askWalls: walls, bidWalls: [] };
  const p = O.predict(inp, 5, null);
  assert.strictEqual(p.dir, 'YUKARI');
  assert.ok(p.capped, 'akış 44.60 duvarını yemeye yetmemeli');
  assert.strictEqual(p.capped.price, 44.6);
  assert.ok(mid * (1 + p.exp / 100) <= 44.59 + 1e-9);
  // duvar yoksa hedef daha yukarıda
  const free = O.predict({ ...inp, askWalls: [] }, 5, null);
  assert.ok(free.exp > p.exp);
  assert.ok(free.lo < free.exp && free.hi > free.exp && free.pUp > 0.5);
  const dn = O.predict({ ...inp, flowNow: -50000, askWalls: [], bidWalls: [] }, 5, null);
  assert.strictEqual(dn.dir, 'AŞAĞI');
});

function predRec(over = {}) {
  const base = O.predict({ mid: 44.41, fit: fitStub(), flowNow: 100000, imb: 0.2, trend: 0.01, tick: 0.01, askWalls: [], bidWalls: [] }, 5, null);
  return { ...base, sym: 'TESTUSDT', mkt: 'spot', quote: 'USDT', usd: 1, dec: 2, p0: 44.41, t0: 0, due: 300000, imb: 0.2, trend: 0.01, flowScale: 20000 * Math.sqrt(5), walls: [], ...over };
}

test('değerlendirme: tutan tahmin', () => {
  const p = predRec();
  const ev = O.evaluate(p, { pEnd: 44.41 * (1 + p.exp / 100), hi: 44.5, lo: 44.4, flowReal: p.flowExp, btcPct: 0.05, wallEvents: [], gapSec: 0 });
  assert.strictEqual(ev.status, 'TUTTU');
  assert.ok(ev.dirOk && ev.inRange);
});

test('değerlendirme: akış ters döndü, duvar çekildi, BTC düştü', () => {
  const p = predRec();
  const ev = O.evaluate(p, {
    pEnd: 44.1, hi: 44.45, lo: 44.05, flowReal: -150000, btcPct: -0.8, gapSec: 0,
    wallEvents: [{ kind: 'pulled', side: 'AL', price: 44.2, notional: 60000, distPct: -0.3 }]
  });
  assert.strictEqual(ev.status, 'TUTMADI');
  const codes = ev.reasons.map(r => r.code);
  for (const c of ['AKIS_TERS', 'DUVAR_CEKILDI', 'BTC']) assert.ok(codes.includes(c), c + ' yok: ' + codes);
  assert.strictEqual(ev.reasons[0].code, 'AKIS_TERS');
  const txt = O.formatLog([{ ...p, ev }], { onlyMiss: true });
  assert.ok(txt.includes('TUTMADI') && txt.includes('spoof') && txt.includes('Akış ters döndü'));
});

test('değerlendirme: aynı akış fiyatı çok fazla oynattı / emildi', () => {
  const p = predRec();
  const flow = 300000, model = p.h * O.impactOf(p.model, p.lamEff, flow / p.h);
  const big = O.evaluate(p, { pEnd: 44.41 * (1 + 4 * model / 100), hi: 46, lo: 44.4, flowReal: flow, wallEvents: [], gapSec: 0 });
  assert.ok(big.reasons.some(r => r.code === 'ASIRI_TEPKI'));
  const small = O.evaluate(p, { pEnd: 44.41 * (1 + 0.1 * model / 100), hi: 44.5, lo: 44.4, flowReal: flow, wallEvents: [], gapSec: 0 });
  assert.ok(small.reasons.some(r => r.code === 'EMILDI'));
  // öğrenme: fazla tepki λ çarpanını büyütür, emilme küçültür
  assert.ok(O.updateCalib(null, p, big).lambdaMult > 1);
  assert.ok(O.updateCalib(null, p, small).lambdaMult < 1);
});

test('istatistik ve günlük', () => {
  const p = predRec();
  const ok = { ...p, ev: O.evaluate(p, { pEnd: 44.41 * (1 + p.exp / 100), hi: 44.5, lo: 44.4, flowReal: p.flowExp, wallEvents: [], gapSec: 0 }) };
  const bad = { ...p, ev: O.evaluate(p, { pEnd: 43.9, hi: 44.42, lo: 43.9, flowReal: -200000, wallEvents: [], gapSec: 0 }) };
  const st = O.stats([ok, bad, { ...p }]);
  assert.strictEqual(st.n, 2);
  assert.strictEqual(st.byH[5].tuttu, 0.5);
  const all = O.formatLog([ok, bad], { onlyMiss: false, calib: O.DEFAULT_CALIB });
  assert.ok(all.includes('5 dk: n=2') && all.includes('ÖĞRENİLEN AYARLAR'));
  assert.ok(!O.formatLog([ok], { onlyMiss: true }).includes('✓ TUTTU'));
});

test('biçimlendirme', () => {
  assert.strictEqual(O.money(100000, 'USDT'), '$100.0K');
  assert.strictEqual(O.money(-2500000, 'TRY', 1 / 35), '−2.50M TRY (~$71.4K)');
  assert.strictEqual(O.decimalsOf(0.01), 2);
  assert.strictEqual(O.decimalsOf(0.5), 1);
  assert.strictEqual(O.decimalsOf(1e-8), 8);
  assert.strictEqual(O.pct(-0.654), '−0.65%');
});

test('piyasa yapıcı merdiveni duvar sayılmaz, uzak toz emirler medyanı bozmaz', () => {
  const asks = [];
  for (let i = 1; i <= 20; i++) asks.push([33.5 + i * 0.01, (30000 + (i % 4) * 25000) / (33.5 + i * 0.01)]); // 30-105 bin $ her kademe
  for (let i = 21; i <= 90; i++) asks.push([33.5 + i * 0.01, 300 / (33.5 + i * 0.01)]); // toz
  const g = O.groupLevels(asks, 0.01, true);
  assert.strictEqual(O.findWalls(g, 33.5, { minNotional: 10000, mult: 4 }).length, 0);
  asks[5][1] = 400000 / asks[5][0];
  const w = O.findWalls(O.groupLevels(asks, 0.01, true), 33.5, { minNotional: 10000, mult: 4 });
  assert.deepStrictEqual(w.map(x => x.price), [asks[5][0]]);
});

test('çok sayıda duvar olayı tek satırda özetlenir', () => {
  const p = predRec();
  const evs = [];
  for (let i = 0; i < 40; i++) evs.push({ kind: 'pulled', side: 'SAT', price: 44.5 + i * 0.01, notional: 50000 + i * 1000, distPct: 0.2 });
  const ev = O.evaluate(p, { pEnd: 44.41, hi: 44.45, lo: 44.38, flowReal: p.flowExp, wallEvents: evs, gapSec: 0 });
  const pulled = ev.reasons.filter(r => r.code === 'DUVAR_CEKILDI');
  assert.strictEqual(pulled.length, 1);
  assert.ok(pulled[0].text.startsWith('40 satış duvarı') && pulled[0].text.includes('en büyüğü 44.89'));
});
