// Kaldıraç sıralaması testleri (çevrimdışı): node --test tests/test_leverage.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const L = require('../web/leverage.js');

const info = { symbols: [
  { symbol: 'BTCUSDT', status: 'TRADING', contractType: 'PERPETUAL', baseAsset: 'BTC', quoteAsset: 'USDT' },
  { symbol: 'ETHUSDT', status: 'TRADING', contractType: 'PERPETUAL', baseAsset: 'ETH', quoteAsset: 'USDT' },
  { symbol: 'SOLUSDT', status: 'TRADING', contractType: 'PERPETUAL', baseAsset: 'SOL', quoteAsset: 'USDT' },
  { symbol: 'BTCUSDC', status: 'TRADING', contractType: 'PERPETUAL', baseAsset: 'BTC', quoteAsset: 'USDC' },
  { symbol: 'OLDUSDT', status: 'SETTLING', contractType: 'PERPETUAL', baseAsset: 'OLD', quoteAsset: 'USDT' },
  { symbol: 'BTCUSDT_261225', status: 'TRADING', contractType: 'CURRENT_QUARTER', baseAsset: 'BTC', quoteAsset: 'USDT' },
] };
const brackets = [
  { symbol: 'SOLUSDT', brackets: [{ initialLeverage: 50, notionalCap: 1e6 }, { initialLeverage: 75, notionalCap: 5e4 }] },
  { symbol: 'ETHUSDT', brackets: [{ initialLeverage: 125, notionalCap: 8e4 }] },
  { symbol: 'BTCUSDT', brackets: [{ initialLeverage: 125, notionalCap: 3e5 }] },
  { symbol: 'BTCUSDC', brackets: [{ initialLeverage: 125, notionalCap: 1e5 }] },
  { symbol: 'OLDUSDT', brackets: [{ initialLeverage: 200, notionalCap: 1 }] },
  { symbol: 'BTCUSDT_261225', brackets: [{ initialLeverage: 150, notionalCap: 1 }] },
];
const tickers = [
  { symbol: 'BTCUSDT', quoteVolume: '9e9', lastPrice: '100000', priceChangePercent: '1.5' },
  { symbol: 'ETHUSDT', quoteVolume: '5e9' }, { symbol: 'SOLUSDT', quoteVolume: '1e9' },
];

test('sıralama: kaldıraç, eşitlikte hacim; sadece aktif perpetual', () => {
  const r = L.rank(brackets, info, tickers, 'USDT');
  assert.deepStrictEqual(r.map((x) => x.symbol), ['BTCUSDT', 'ETHUSDT', 'SOLUSDT']);
  assert.strictEqual(r[0].maxLeverage, 125);
  assert.strictEqual(r[0].capAtMax, 3e5);
  assert.strictEqual(r[2].maxLeverage, 75);
  assert.strictEqual(r[2].capAtMax, 5e4);
  assert.strictEqual(r[0].last, 100000);
});

test('teminat filtresi', () => {
  assert.strictEqual(L.rank(brackets, info, tickers, 'ALL').length, 4);
  assert.deepStrictEqual(L.rank(brackets, info, tickers, 'USDC').map((x) => x.symbol), ['BTCUSDC']);
});

test('hata mesajları', () => {
  assert.match(L.errorText(401, { code: -2015 }), /API anahtarı/);
  assert.match(L.errorText(451, null), /451/);
  assert.match(L.errorText(400, { code: -1021 }), /saat/i);
});
