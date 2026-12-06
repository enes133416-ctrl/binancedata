// Sinyal motoru testleri (çevrimdışı): node --test tests/test_engine.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const E = require('../web/engine.js');

const S = { minTarget: 0.5, maxMin: 15, rr: 1.6, takerFee: 0.05, mmr: 1.0 };

function candles(n, start, step, noise = 0.001, t0 = 0, dt = 60000) {
  const out = [];
  let p = start;
  for (let i = 0; i < n; i++) {
    const o = p;
    p = p * (1 + step) * (1 + (i % 2 ? noise : -noise) * 0.2);
    out.push({ t: t0 + i * dt, o, h: Math.max(o, p) * (1 + noise), l: Math.min(o, p) * (1 - noise), c: p, v: 100 });
  }
  return out;
}

function coin(step, buyShare, bookTilt) {
  const now = 10_000_000;
  const k1 = candles(120, 100, step, 0.0015, now - 120 * 60000);
  const last = k1[k1.length - 1].c;
  const trades = [];
  for (let i = 0; i < 60; i++) trades.push({ T: now - 60000 + i * 1000, p: last, q: 10, buy: i / 60 < buyShare });
  // karıştır: alım payı sabit kalsın ama zamana yayılsın
  trades.forEach((t, i) => { t.buy = (i * 7919) % 100 < buyShare * 100; });
  const sec = [];
  for (let i = 0; i < 90; i++) sec.push({ t: now - 90000 + i * 1000, o: last, h: last, l: last, c: last * (1 + step * (i - 90) / 60), v: 1 });
  const tick = 0.01;
  const bids = [], asks = [];
  for (let i = 1; i <= 20; i++) {
    bids.push([last - i * tick, 100 * (1 + bookTilt)]);
    asks.push([last + i * tick, 100 * (1 - bookTilt)]);
  }
  return {
    now,
    c: {
      k: { '1m': k1, '3m': candles(100, 100, step * 3, 0.002), '5m': candles(100, 100, step * 5, 0.003), '15m': candles(100, 100, step * 15, 0.004) },
      sec, trades, book: { bids, asks }, last, tick,
    },
  };
}

test('ema / rsi / atr basics', () => {
  assert.deepStrictEqual(E.emaSeries([1, 2, 3], 3), [null, null, 2]);
  assert.strictEqual(E.rsi([1, 2, 3, 4, 5, 6], 3), 100);
  const a = E.atr([{ h: 2, l: 1, c: 1.5 }, { h: 2, l: 1, c: 1.5 }, { h: 2, l: 1, c: 1.5 }], 2);
  assert.strictEqual(a, 1);
});

test('book imbalance and flow signs', () => {
  assert.ok(E.bookImbalance([[99, 10]], [[101, 1]], 100) > 0.5);
  assert.ok(E.bookImbalance([[99, 1]], [[101, 10]], 100) < -0.5);
  const f = E.flow([{ T: 1000, p: 1, q: 1, buy: true }, { T: 2000, p: 1, q: 3, buy: false }], 2000, 5000);
  assert.strictEqual(f.ratio, -0.5);
});

test('not ready without data', () => {
  const ev = E.evaluate({ k: {}, sec: [], trades: [], book: null, last: null }, S, 0);
  assert.strictEqual(ev.ready, false);
});

test('uptrend + buy flow + bid-heavy book => LONG', () => {
  const { c, now } = coin(0.0008, 0.85, 0.5);
  const ev = E.evaluate(c, S, now);
  assert.ok(ev.ready);
  assert.strictEqual(ev.side, 'LONG');
  // Kesintisiz yükselişte RSI 100 olur: motor aşırı alım cezası uygular ama yön LONG kalır.
  assert.ok(ev.score > 40, 'score ' + ev.score);
  assert.ok(ev.warn.includes('RSI aşırı alımda'));
  const p = E.plan(ev, S, c.tick);
  assert.ok(p.tp > p.entry && p.sl < p.entry);
  assert.ok(p.tpPct >= 0.5 - 0.02);
  const l20 = p.levs.find((l) => l.lev === 20);
  assert.ok(Math.abs(l20.win - (p.tpPct - 0.1) * 20) < 1e-9);
  assert.ok(l20.liq < p.sl, 'likidasyon stopun altında olmalı');
});

test('downtrend + sell flow + ask-heavy book => SHORT', () => {
  const { c, now } = coin(-0.0008, 0.15, -0.5);
  const ev = E.evaluate(c, S, now);
  assert.strictEqual(ev.side, 'SHORT');
  assert.ok(ev.score < -40, 'score ' + ev.score);
  assert.ok(ev.warn.includes('RSI aşırı satımda'));
  const p = E.plan(ev, S, c.tick);
  assert.ok(p.tp < p.entry && p.sl > p.entry);
});

test('stop never tighter than spread/tick floor and time estimate sane', () => {
  const { c, now } = coin(0.0008, 0.85, 0.5);
  const ev = E.evaluate(c, S, now);
  assert.ok(ev.stopPct >= 0.15);
  assert.ok(ev.tMax >= ev.tMid && ev.tMid >= ev.tMin && ev.tMin >= 1);
  assert.match(E.fmtEta(3, 6, 12), /~6 dk \(3–12 dk\)/);
});

test('roundTick and decimals', () => {
  assert.strictEqual(E.roundTick(1.234, 0.01, 'up'), 1.24);
  assert.strictEqual(E.roundTick(1.236, 0.01, 'down'), 1.23);
  assert.strictEqual(E.decimals(0.0001), 4);
  assert.strictEqual(E.decimals(1e-8), 8);
});
