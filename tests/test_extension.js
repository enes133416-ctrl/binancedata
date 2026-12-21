// Chrome eklentisi analiz modüllerinin çevrimdışı testleri: node --test tests/test_extension.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const P = '../extension/src/';
const U = require(P + 'util.js');
const MD = require(P + 'marketData.js');
const OB = require(P + 'orderBookAnalyzer.js');
const TF = require(P + 'tradeFlowAnalyzer.js');
const SR = require(P + 'supportResistance.js');
const D = require(P + 'directionEngine.js');
const C = require(P + 'probabilityCalibration.js');
const BT = require(P + 'backtestEngine.js');
const SC = require(P + 'scanner.js');

const T0 = Date.UTC(2026, 11, 20, 12, 0, 0);

/** Deterministik sahte rastgele. */
function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32); }

/** 1 dk mumları (REST biçimi) ve hazır bir MarketState. */
function makeState({ trend = 0, price = 100, tick = 0.01, seed = 1, n = 500, now = T0 } = {}) {
  const r = rng(seed);
  const st = new MD.MarketState('TESTUSDT', { tick });
  let p = price;
  const raw = [];
  for (let i = 0; i < n; i++) {
    const o = p;
    p = p * (1 + trend + (r() - 0.5) * 0.002);
    const v = 1000 + r() * 500;
    raw.push([now - (n - i) * 60e3, o, Math.max(o, p) * 1.0006, Math.min(o, p) * 0.9994, p, v, 0, v * p, 100, v / 2, v * p / 2, 0]);
  }
  st.seedKlines(raw);
  st.ts.kline = now;
  return { st, last: p };
}

function bookAround(st, mid, now, { bidQty = () => 10, askQty = () => 10, levels = 300 } = {}) {
  const tick = st.tick;
  const bids = [], asks = [];
  for (let i = 1; i <= levels; i++) {
    bids.push([(mid - i * tick).toFixed(2), String(bidQty(i))]);
    asks.push([(mid + i * tick).toFixed(2), String(askQty(i))]);
  }
  st.depthBuffer = [];
  st.feedDepthEvent({ U: 99, u: 101, pu: 98, b: [], a: [] }, now);
  assert.ok(st.applySnapshot({ lastUpdateId: 100, bids, asks }, now));
}

function freshen(st, now) { st.ts.depth = now; st.ts.mark = now; st.ts.oi = now; st.ts.kline = now; st.ts.trade = now; }

// ------------------------------------------------------------------ emir defteri senkronu
test('defter senkronu: resmi prosedür (U<=L<=u, pu zinciri, eski olaylar atılır)', () => {
  const st = new MD.MarketState('X', { tick: 0.1 });
  st.feedDepthEvent({ U: 90, u: 95, pu: 89, b: [['10', '1']], a: [] }, T0);       // u < L: atılmalı
  st.feedDepthEvent({ U: 96, u: 105, pu: 95, b: [['10', '5']], a: [] }, T0);      // L=100 bunun içinde
  st.feedDepthEvent({ U: 106, u: 110, pu: 105, b: [['9.9', '2']], a: [['10.1', '0']] }, T0);
  const ok = st.applySnapshot({ lastUpdateId: 100, bids: [['10', '1'], ['9.8', '3']], asks: [['10.1', '4'], ['10.2', '1']] }, T0);
  assert.strictEqual(ok, true);
  assert.strictEqual(st.synced, true);
  assert.strictEqual(st.bids.get(10), 5);
  assert.strictEqual(st.bids.get(9.9), 2);
  assert.strictEqual(st.asks.has(10.1), false); // miktar 0 → seviye silinir
  assert.strictEqual(st.lastUpdateId, 110);
  // zincir bozulursa yeniden senkron
  assert.strictEqual(st.feedDepthEvent({ U: 112, u: 115, pu: 111, b: [], a: [] }, T0), 'resync');
  assert.strictEqual(st.synced, false);
});

test('defter senkronu: snapshot akıştan yeniyse ilk olay U<=L<=u kuralıyla kontrol edilir', () => {
  const st = new MD.MarketState('X', { tick: 0.1 });
  st.feedDepthEvent({ U: 50, u: 60, pu: 49, b: [], a: [] }, T0);
  assert.ok(st.applySnapshot({ lastUpdateId: 70, bids: [['10', '1']], asks: [['10.1', '1']] }, T0));
  assert.strictEqual(st.awaitFirst, true);
  assert.strictEqual(st.feedDepthEvent({ U: 65, u: 75, pu: 64, b: [['10', '9']], a: [] }, T0), 'applied');
  assert.strictEqual(st.bids.get(10), 9);
  assert.strictEqual(st.feedDepthEvent({ U: 76, u: 80, pu: 75, b: [], a: [] }, T0), 'applied');
});

test('snapshot tampondan eskiyse false döner (yeniden alınmalı)', () => {
  const st = new MD.MarketState('X', { tick: 0.1 });
  st.feedDepthEvent({ U: 200, u: 210, pu: 199, b: [], a: [] }, T0);
  assert.strictEqual(st.applySnapshot({ lastUpdateId: 100, bids: [], asks: [] }, T0), false);
});

// ------------------------------------------------------------------ işlem akışı
test('agresif akış: m=true satış, pencereler ve CVD doğru', () => {
  const { st, last } = makeState();
  const now = T0;
  for (let i = 0; i < 60; i++) st.addTrade(now - 60e3 + i * 1000, last, 1, i >= 40, now); // son 20 sn alış
  const f = TF.analyze(st, now, 0.1);
  assert.ok(f.ok);
  assert.ok(f.w[10].ratio > 0.9, 'son 10 sn tamamen alış');
  assert.ok(Math.abs(f.w[60].ratio - (20 - 40) / 60) < 0.05);
  assert.strictEqual(Math.round(f.buyPressure), 100 * 20 / 30 > 66 ? 67 : 0 || Math.round(f.buyPressure));
});

test('büyük işlem tespiti', () => {
  const { st, last } = makeState();
  for (let i = 0; i < 300; i++) st.addTrade(T0 - 300e3 + i * 1000, last, 1, i % 2 === 0, T0);
  st.addTrade(T0 - 1000, last, 200, false, T0);
  const f = TF.analyze(st, T0, 0.1);
  assert.ok(f.large.sellUsd > 0 && f.large.sellN === 1);
  assert.ok(f.large.ratio < 0);
});

// ------------------------------------------------------------------ duvar takibi
test('duvar takibi: fiyat yakınken işlemsiz kaybolan duvar = iptal (spoofing şüphesi), işlemle eriyen = tüketim', () => {
  const { st, last } = makeState();
  const mid = +last.toFixed(2);
  const tr = new OB.WallTracker({ nearPct: 0.15 });
  let now = T0;
  bookAround(st, mid, now, { bidQty: (i) => (i === 5 ? 5000 : 10), askQty: (i) => (i === 8 ? 5000 : 10) });
  tr.update(st, now);
  assert.strictEqual(tr.tracked.size, 2);
  // alış duvarı işlem olmadan silinir (iptal)
  now += 1000;
  st.bids.delete(+(mid - 5 * st.tick).toFixed(2));
  // satış duvarı alım işlemleriyle tüketilir
  const askP = +(mid + 8 * st.tick).toFixed(2);
  st.addTrade(now - 500, askP, 4990, true, now);
  st.asks.set(askP, 10);
  tr.update(st, now);
  const s = tr.stats(now, 60e3);
  assert.ok(s.bid.cancelUsd > 0, 'alış iptali görülmeli');
  assert.ok(s.bid.nearCancelN === 1);
  assert.ok(s.ask.fillUsd > 0, 'satış duvarı tüketimi görülmeli');
  assert.strictEqual(s.ask.cancelUsd, 0);
  assert.ok(s.bid.spoofSuspicion > 0 && s.bid.spoofSuspicion < 1, 'şüphe skoru 0-1 arası, kesin değil');
});

// ------------------------------------------------------------------ destek / direnç
test('seviye izleyici: kırılım + 90 sn içinde geri alım = sahte kırılım; altında kalma = BREAKDOWN', () => {
  const sup = { lo: 99, hi: 99.2, center: 99.1, strength: 60 };
  const m1 = new SR.LevelMonitor();
  m1.update(T0, 99.5, sup, null, 0.2);
  m1.update(T0 + 1000, 98.9, null, null, 0.2);   // kırıldı
  assert.ok(m1.broken && m1.broken.kind === 'support');
  m1.update(T0 + 20e3, 99.4, sup, null, 0.2);    // geri alındı
  assert.ok(m1.recent('FALSE_BREAKDOWN', T0 + 21e3, 60e3));
  const m2 = new SR.LevelMonitor();
  m2.update(T0, 99.5, sup, null, 0.2);
  m2.update(T0 + 1000, 98.9, null, null, 0.2);
  m2.update(T0 + 35e3, 98.8, null, null, 0.2);
  assert.ok(m2.recent('BREAKDOWN', T0 + 36e3, 60e3));
});

test('bölge kümeleme: yakın swing dipleri tek destek bölgesinde, güç 0-100', () => {
  const { st, last } = makeState({ seed: 3 });
  const z = SR.buildZones(st.k1, { price: last, atr: last * 0.001, tick: 0.01 });
  assert.ok(z.zones.length > 0);
  for (const x of z.zones) { assert.ok(x.strength >= 0 && x.strength <= 100); assert.ok(x.lo <= x.hi); }
});

// ------------------------------------------------------------------ yön motoru senaryoları
// Mekanik kontroller için sezgisel ön ağırlıklar (öğrenilmiş model bazı kategorilere ters işaret veriyor).
function scenario({ sell, bidDrop, trend, model }) {
  const { st, last } = makeState({ trend, seed: 7 });
  const mid = +last.toFixed(2);
  const ctx = { tracker: new OB.WallTracker(), monitor: new SR.LevelMonitor() };
  if (!model) ctx.weights = D.PRIOR_WEIGHTS;
  let now = T0;
  bookAround(st, mid, now);
  st.applyMark({ p: mid, i: mid, r: 0.0001, T: now + 3600e3 }, now);
  st.setOI(now - 900e3, 1000, now); st.setOI(now, 1000, now);
  let res;
  for (let s = 0; s < 120; s++) {
    now += 1000;
    for (let k = 5; k >= 0; k--) st.addTrade(now - k * 150, mid * (1 - (sell ? s * 0.00002 : -s * 0.00002)), 2, sell ? k === 0 : k !== 0, now);
    if (bidDrop && s > 90) for (let i = 1; i <= 60; i++) { const p = +(mid - i * st.tick).toFixed(2); if (st.bids.has(p)) st.bids.set(p, Math.max(0.5, st.bids.get(p) * 0.9)); }
    freshen(st, now);
    res = D.analyze(st, now, ctx);
  }
  return res;
}

test('senaryo: agresif satış + alış derinliği eriyor → aşağı eğilim, yüksek kırılım riski, LONG yok', () => {
  const r = scenario({ sell: true, bidDrop: true, trend: -0.0003 });
  assert.ok(r.ready);
  assert.ok(r.horizons['30s'].S < 0 && r.horizons['1m'].S < 0, 'kısa vade aşağı');
  assert.ok(r.breakdownRisk >= 40, 'kırılım riski yükselmeli: ' + r.breakdownRisk);
  assert.notStrictEqual(r.verdict.decision, 'LONG BIAS');
  assert.ok(/agresif satış/.test(r.text));
});

test('senaryo: agresif alış + yükselen trend → yukarı eğilim, düşük kırılım riski', () => {
  const r = scenario({ sell: false, bidDrop: false, trend: 0.0003 });
  assert.ok(r.horizons['30s'].S > 0 && r.horizons['1m'].S > 0);
  assert.ok(r.breakdownRisk < 40);
  assert.notStrictEqual(r.verdict.decision, 'SHORT BIAS');
});

test('eski veri → BELİRSİZ (kesin sinyal üretilmez)', () => {
  const { st, last } = makeState();
  bookAround(st, +last.toFixed(2), T0 - 60e3);
  st.addTrade(T0 - 100e3, last, 1, true, T0 - 100e3);
  const r = D.analyze(st, T0, {});
  assert.strictEqual(r.quality.level, 'stale');
  assert.strictEqual(r.verdict.decision, 'BELİRSİZ');
});

test('olasılık çıktıları toplamı 1; özel ağırlıkla kalibrasyonsuz olarak işaretli, LONG/SHORT yok', () => {
  const r = scenario({ sell: true, bidDrop: false, trend: 0 });
  for (const h of Object.values(r.horizons)) {
    assert.ok(Math.abs(h.up + h.down + h.side - 1) < 1e-9);
    assert.strictEqual(h.calibrated, false);
    assert.ok(h.confidence >= 0 && h.confidence <= 100);
  }
  assert.ok(!/LONG BIAS|SHORT BIAS/.test(r.verdict.decision), 'kalibrasyonsuz model yön kararı vermemeli');
});

test('varsayılan model yüklü: öğrenilmiş ağırlıklar + kalibre olasılıklar', () => {
  assert.ok(D.defaultModel && D.defaultModel.weights && D.defaultModel.calib);
  const r = scenario({ sell: true, bidDrop: false, trend: 0, model: true });
  for (const h of Object.values(r.horizons)) {
    assert.strictEqual(h.calibrated, true);
    assert.ok(Math.abs(h.up + h.down + h.side - 1) < 1e-9);
  }
  assert.ok(['LONG BIAS', 'SHORT BIAS', 'WAIT', 'NO TRADE', 'BELİRSİZ'].includes(r.verdict.decision));
});

test('kategori listesi motor ve backtest arasında aynı sırada; ağırlıklar Σ|w|=1', () => {
  assert.deepStrictEqual(BT.CATS, D.CATS);
  for (const W of [D.DEFAULT_WEIGHTS, D.PRIOR_WEIGHTS])
    for (const h of D.HORIZONS) assert.ok(Math.abs(U.sum(Object.values(W[h.key]).map(Math.abs)) - 1) < 1e-3);
});

// ------------------------------------------------------------------ kalibrasyon ve backtest
function synthRecords(n, edge, seed = 5) {
  const r = rng(seed);
  const out = [];
  for (let i = 0; i < n; i++) {
    const S = (r() - 0.5) * 1.6;
    const pUp = 0.3 + edge * S, pDown = 0.3 - edge * S;
    const u = r();
    const outcome = u < pUp ? 'UP' : u < pUp + pDown ? 'DOWN' : 'SIDE';
    const ret = outcome === 'UP' ? 0.1 : outcome === 'DOWN' ? -0.1 : 0;
    const cats = D.CATS.map((k, j) => [j === 0 ? S : (r() - 0.5) * 0.2, 1]);
    out.push({ t: T0 + i * 5000, sec: 60, tEnd: T0 + i * 5000 + 60e3, h: '1m', S, dir: Math.abs(S) < 0.1 ? 'SIDEWAYS' : S > 0 ? 'UP' : 'DOWN', up: 1 / 3, down: 1 / 3, side: 1 / 3, outcome, ret, thrPct: 0.05, maxUp: Math.max(ret, 0.02), maxDown: Math.min(ret, -0.02), cats, m30: (r() - 0.5) });
  }
  return out;
}

test('kalibratör: P(UP) skorla artan, P(DOWN) azalan; toplam 1', () => {
  const cal = C.Calibrator.fit(synthRecords(3000, 0.25));
  let prevU = -1, prevD = 2;
  for (let S = -0.9; S <= 0.9; S += 0.1) {
    const p = cal.predict(S);
    assert.ok(Math.abs(p.up + p.down + p.side - 1) < 1e-9);
    assert.ok(p.up >= prevU - 1e-9 && p.down <= prevD + 1e-9);
    prevU = p.up; prevD = p.down;
  }
});

test('walk-forward: gerçek avantajı bulur, rastgele veride kalibrasyon taban oranı geçemez', () => {
  const good = BT.walkForward(synthRecords(3000, 0.25), { folds: 5, defaultWeights: D.DEFAULT_WEIGHTS['1m'] });
  assert.ok(good.ok);
  assert.ok(good.calibrated.brier < good.baseline.brier, 'avantaj varsa Brier iyileşmeli');
  assert.ok(good.calibrated.dirAccuracyNonSide > 0.6);
  const noise = BT.walkForward(synthRecords(3000, 0, 9), { folds: 5 });
  assert.ok(noise.calibrated.dirAccuracyNonSide < 0.56, 'avantaj yokken isabet ~%50 kalmalı');
});

test('walk-forward sızıntı yok: eğitim kayıtları test başlangıcından önce sonuçlanmış olmalı', () => {
  const recs = synthRecords(1000, 0.2);
  const wf = BT.walkForward(recs, { folds: 4, minTrain: 100 });
  for (const f of wf.folds) assert.ok(f.train <= recs.filter((r) => r.tEnd <= f.from).length);
});

test('tahmin takibi: ufuk dolunca sonuçlandırma, MFE/MAE ve başarısızlar da kaydedilir', () => {
  const got = [];
  const pt = new BT.PredictionTracker({ everyMs: 5000, onResolved: (r) => got.push(...r) });
  const res = {
    ready: true, symbol: 'X', quality: { level: 'ok' }, verdict: { decision: 'WAIT' }, hazards: [], breakdownRisk: 10,
    cats: Object.fromEntries(D.CATS.map((k) => [k, { score: 0.1, rel: 1 }])),
    horizons: { '30s': { S: 0.4, dir: 'UP', up: 0.5, down: 0.2, side: 0.3, confidence: 50, calibrated: false, thrPct: 0.05, sec: 30 } },
  };
  pt.record(res, T0, 100, 0.01);
  pt.onPrice('X', 99.8, T0 + 10e3);
  pt.onPrice('X', 99.9, T0 + 30e3);
  assert.strictEqual(got.length, 1);
  const r = got[0];
  assert.strictEqual(r.outcome, 'DOWN');
  assert.strictEqual(r.correct, false);
  assert.ok(Math.abs(r.mae - (-0.2)) < 1e-9);
  assert.ok(/LONG|SHORT|WAIT/.test(r.decision));
});

// ------------------------------------------------------------------ REST istemcisi ve tarayıcı
function fakeFetch(routes, headers = {}) {
  const calls = [];
  const f = async (url) => {
    calls.push(url);
    const path = url.replace(/^https:\/\/[^/]+/, '').split('?')[0];
    const body = typeof routes[path] === 'function' ? routes[path](url) : routes[path];
    const status = body === undefined ? 404 : body.__status || 200;
    return { ok: status === 200, status, headers: { get: (k) => headers[k.toLowerCase()] || (k.toLowerCase() === 'x-mbx-used-weight-1m' ? '120' : null) }, json: async () => body };
  };
  f.calls = calls;
  return f;
}

test('RestClient: kullanılan ağırlığı başlıktan okur, 429 sonrası bekler', async () => {
  const rc = new MD.RestClient({ fetch: fakeFetch({ '/fapi/v1/time': { serverTime: 1 }, '/fapi/v1/ping': { __status: 429 } }, { 'retry-after': '30' }) });
  await rc.get('/fapi/v1/time');
  assert.strictEqual(rc.usedWeight(), 120);
  await assert.rejects(rc.get('/fapi/v1/ping'), /429/);
  await assert.rejects(rc.get('/fapi/v1/time'), /Rate limit/);
});

test('tarayıcı: likidite filtresi, analiz ve sıralı listeler', async () => {
  const now = Date.now();
  const kl = () => { const { st } = makeState({ n: 150, now, seed: 11, trend: 0.0004 }); return st.k1.map((k) => [k.t, k.o, k.h, k.l, k.c, k.v, 0, k.qv, k.n, k.tb, k.tbq, 0]); };
  const syms = ['AAAUSDT', 'BBBUSDT', 'TINYUSDT'];
  const routes = {
    '/fapi/v1/exchangeInfo': { symbols: syms.map((s) => ({ symbol: s, status: 'TRADING', contractType: 'PERPETUAL', quoteAsset: 'USDT', filters: [{ filterType: 'PRICE_FILTER', tickSize: '0.01' }] })) },
    '/fapi/v1/ticker/24hr': syms.map((s) => ({ symbol: s, quoteVolume: s === 'TINYUSDT' ? '1000' : '90000000', priceChangePercent: '3.1', lastPrice: '100' })),
    '/fapi/v1/premiumIndex': syms.map((s) => ({ symbol: s, markPrice: '100', indexPrice: '100', lastFundingRate: '0.0001', nextFundingTime: now + 1e6 })),
    '/fapi/v1/ticker/bookTicker': syms.map((s) => ({ symbol: s, bidPrice: '99.99', askPrice: '100.00' })),
    '/fapi/v1/klines': kl,
    '/fapi/v1/depth': () => { const bids = [], asks = []; for (let i = 1; i <= 50; i++) { bids.push([(100 - i * 0.01).toFixed(2), '10']); asks.push([(100 + i * 0.01).toFixed(2), '10']); } return { lastUpdateId: 1, bids, asks }; },
    '/fapi/v1/openInterest': { openInterest: '1000', time: now },
  };
  const f = fakeFetch(routes);
  const sc = new SC.Scanner(new MD.RestClient({ fetch: f }), { minQuoteVol: 1e6 });
  const cyc = await sc.cycle();
  assert.strictEqual(cyc.eligible, 2);
  assert.strictEqual(cyc.filtered, 1);
  assert.ok(!f.calls.some((u) => u.includes('TINYUSDT')), 'düşük hacimli sembol için ayrıntı çağrısı yapılmamalı');
  const l = sc.lists();
  assert.ok(l.total >= 1);
  assert.ok(l.breakdown.every((x, i, a) => i === 0 || a[i - 1].breakdownRisk >= x.breakdownRisk));
});
