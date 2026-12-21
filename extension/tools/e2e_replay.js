#!/usr/bin/env node
/* Uçtan uca test: eklentiyi gerçek Chromium'a yükler, panel.html'i açar ve Binance REST/WebSocket
 * uç noktalarını Playwright ile taklit eder. İşlemler data.binance.vision'dan indirilen GERÇEK
 * aggTrades kaydından (zamanı bugüne kaydırılarak) gerçek hızında oynatılır; emir defteri o anki
 * fiyat etrafında üretilir ve resmi diff-depth formatında (U/u/pu) gönderilir.
 * Binance vadeli API'sine erişilemeyen ortamlarda (ör. ABD sunucuları, HTTP 451) eklentiyi
 * denemek için kullanılır.
 *
 * node tools/e2e_replay.js --data HIST_DIR --symbol BTCUSDT --day 2026-12-19 --start 13:30 --secs 120 --shot panel.png
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const a = process.argv.slice(2), o = { symbol: 'BTCUSDT', secs: 120, start: '12:00', shot: 'panel.png', scenario: '' };
for (let i = 0; i < a.length; i += 2) o[a[i].replace(/^--/, '')] = a[i + 1];
o.secs = +o.secs;
const EXT = path.join(__dirname, '..');

function readCsv(f) { return fs.readFileSync(f, 'utf8').trim().split('\n').slice(1).map((l) => l.split(',')); }

(async () => {
  const sym = o.symbol;
  const dayStart = Date.parse(o.day + 'T00:00:00Z');
  const startAt = dayStart + (+o.start.split(':')[0] * 60 + +o.start.split(':')[1]) * 60e3;
  // Gerçek işlemler: başlangıçtan önceki 10 dk (REST ısınma) + oynatma süresi
  const trades = [];
  for (const x of readCsv(path.join(o.data, `${sym}-aggTrades-${o.day}.csv`))) {
    const T = +x[5];
    if (T < startAt - 600e3) continue;
    if (T > startAt + o.secs * 1000 + 5000) break;
    trades.push({ a: +x[0], p: +x[1], q: +x[2], T, m: x[6] === 'true' });
  }
  const prevDay = new Date(dayStart - 86400e3).toISOString().slice(0, 10);
  const kl = [...readCsv(path.join(o.data, `${sym}-1m-${prevDay}.csv`)), ...readCsv(path.join(o.data, `${sym}-1m-${o.day}.csv`))]
    .map((x) => x.map(Number)).filter((x) => x[0] < startAt - 60e3).slice(-500);
  const shift = Date.now() + 5000 - startAt; // veri zamanı → şimdiki zaman
  const tick = 0.1;
  const r2 = (p) => +(Math.round(p / tick) * tick).toFixed(1);

  let price = trades.find((t) => t.T >= startAt).p;
  let uid = 1000;
  const book = { bids: new Map(), asks: new Map() };
  const rebuild = (mid) => {
    book.bids.clear(); book.asks.clear();
    for (let i = 1; i <= 400; i++) {
      book.bids.set(r2(mid - i * tick), +(0.5 + Math.random() * 3 + (i % 50 === 0 ? 40 : 0)).toFixed(3));
      book.asks.set(r2(mid + i * tick), +(0.5 + Math.random() * 3 + (i % 50 === 0 ? 40 : 0)).toFixed(3));
    }
  };
  rebuild(price);

  const ctx = await chromium.launchPersistentContext('', {
    headless: true, channel: 'chromium', args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`], viewport: { width: 420, height: 1500 }, deviceScaleFactor: 2,
  });
  let [sw] = ctx.serviceWorkers();
  if (!sw) sw = await ctx.waitForEvent('serviceworker');
  const extId = sw.url().split('/')[2];

  const nowMs = () => Date.now();
  const json = (route, body) => route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*', 'x-mbx-used-weight-1m': '35' }, body: JSON.stringify(body) });
  await ctx.route('https://fapi.binance.com/**', (route) => {
    const u = new URL(route.request().url());
    const p = u.pathname;
    if (p === '/fapi/v1/exchangeInfo') return json(route, { symbols: [{ symbol: sym, status: 'TRADING', contractType: 'PERPETUAL', quoteAsset: 'USDT', filters: [{ filterType: 'PRICE_FILTER', tickSize: String(tick) }] }] });
    if (p === '/fapi/v1/klines') return json(route, kl.map((x) => [x[0] + shift, String(x[1]), String(x[2]), String(x[3]), String(x[4]), String(x[5]), x[6] + shift, String(x[7]), x[8], String(x[9]), String(x[10]), '0']));
    if (p === '/fapi/v1/aggTrades') return json(route, trades.filter((t) => t.T < startAt).slice(-1000).map((t) => ({ a: t.a, p: String(t.p), q: String(t.q), T: t.T + shift, m: t.m })));
    if (p === '/fapi/v1/depth') return json(route, { lastUpdateId: uid, bids: [...book.bids].sort((x, y) => y[0] - x[0]).map(([a, b]) => [String(a), String(b)]), asks: [...book.asks].sort((x, y) => x[0] - y[0]).map(([a, b]) => [String(a), String(b)]) });
    if (p === '/fapi/v1/openInterest') return json(route, { openInterest: '114500.0', time: nowMs() });
    if (p === '/futures/data/openInterestHist') return json(route, Array.from({ length: 30 }, (_, i) => ({ timestamp: nowMs() - (30 - i) * 300e3, sumOpenInterest: String(114000 + i * 15), sumOpenInterestValue: String((114000 + i * 15) * price) })));
    if (p === '/futures/data/takerlongshortRatio') return json(route, [{ timestamp: nowMs(), buySellRatio: '0.95', buyVol: '100', sellVol: '105' }]);
    if (p.includes('LongShortAccountRatio')) return json(route, [{ timestamp: nowMs(), longShortRatio: '1.9', longAccount: '0.655', shortAccount: '0.345' }]);
    if (p === '/fapi/v1/fundingRate') return json(route, [{ fundingTime: nowMs() - 3600e3, fundingRate: '0.0001' }]);
    if (p === '/fapi/v1/premiumIndex') return json(route, { markPrice: String(price), indexPrice: String(price), lastFundingRate: '0.0001', nextFundingTime: nowMs() + 3600e3 });
    return route.fulfill({ status: 404, body: '{}' });
  });

  const sockets = { pub: [], mkt: [] };
  await ctx.routeWebSocket(/wss:\/\/fstream\.binance\.com\/.*/, (ws) => {
    (ws.url().includes('/public/') ? sockets.pub : sockets.mkt).push(ws);
  });
  const send = (list, stream, data) => { for (const ws of list) { try { ws.send(JSON.stringify({ stream, data })); } catch { /* kapalı */ } } };

  const page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error') console.error('[panel]', m.text()); });
  await page.goto(`chrome-extension://${extId}/panel.html?symbol=${sym}`);

  const ls = sym.toLowerCase();
  let ti = trades.findIndex((t) => t.T >= startAt);
  const t0 = nowMs();
  let lastDepth = 0, lastMark = 0, prevU = uid, pulled = false;
  console.log(`oynatma: ${sym} ${o.day} ${o.start} UTC'den itibaren ${o.secs} sn, ${trades.length} gerçek işlem`);
  while (nowMs() - t0 < o.secs * 1000) {
    const simT = startAt + (nowMs() - t0);
    const batch = [];
    while (ti < trades.length && trades[ti].T <= simT) batch.push(trades[ti++]);
    for (const t of batch) {
      price = t.p;
      send(sockets.mkt, `${ls}@aggTrade`, { e: 'aggTrade', E: t.T + shift, s: sym, a: t.a, p: String(t.p), q: String(t.q), T: t.T + shift, m: t.m });
    }
    if (nowMs() - lastDepth >= 100) {
      lastDepth = nowMs();
      // Defteri fiyatın etrafında tut: fiyatın geçtiği seviyeleri sil, uçlara yeni seviye ekle, rastgele değişiklik.
      const b = [], as = [];
      for (const [p] of book.bids) if (p >= price) { book.bids.delete(p); b.push([String(p), '0']); }
      for (const [p] of book.asks) if (p <= price) { book.asks.delete(p); as.push([String(p), '0']); }
      for (let i = 1; i <= 30; i++) {
        const pb = r2(price - i * tick), pa = r2(price + i * tick);
        if (!book.bids.has(pb) || Math.random() < 0.15) { const q = +(0.5 + Math.random() * 3).toFixed(3); book.bids.set(pb, q); b.push([String(pb), String(q)]); }
        if (!book.asks.has(pa) || Math.random() < 0.15) { const q = +(0.5 + Math.random() * 3).toFixed(3); book.asks.set(pa, q); as.push([String(pa), String(q)]); }
      }
      // Senaryo: 60. saniyede fiyatın hemen altındaki büyük alış duvarı işlem olmadan çekilir.
      if (o.scenario === 'pull' && !pulled && nowMs() - t0 > 60e3) {
        pulled = true;
        for (let i = 3; i <= 6; i++) { const p = r2(price - i * tick); book.bids.delete(p); b.push([String(p), '0']); }
      }
      if (o.scenario === 'pull' && !pulled && nowMs() - t0 > 20e3) {
        for (let i = 3; i <= 6; i++) { const p = r2(price - i * tick); book.bids.set(p, 60); b.push([String(p), '60']); }
      }
      const U = prevU + 1; uid = U + 3;
      send(sockets.pub, `${ls}@depth@100ms`, { e: 'depthUpdate', E: nowMs(), T: nowMs(), s: sym, U, u: uid, pu: prevU, b, a: as });
      prevU = uid;
      const bb = Math.max(...book.bids.keys()), ba = Math.min(...book.asks.keys());
      send(sockets.pub, `${ls}@bookTicker`, { e: 'bookTicker', u: uid, E: nowMs(), T: nowMs(), s: sym, b: String(bb), B: String(book.bids.get(bb)), a: String(ba), A: String(book.asks.get(ba)) });
    }
    if (nowMs() - lastMark >= 1000) {
      lastMark = nowMs();
      send(sockets.mkt, `${ls}@markPrice@1s`, { e: 'markPriceUpdate', E: nowMs(), s: sym, p: String(price), i: String(price), P: String(price), r: '0.00010000', T: nowMs() + 3600e3 });
      const mt = Math.floor(simT / 60e3) * 60e3;
      const cur = trades.filter((t) => t.T >= mt && t.T <= simT);
      if (cur.length) {
        const v = cur.reduce((s, t) => s + t.q, 0), qv = cur.reduce((s, t) => s + t.q * t.p, 0);
        const V = cur.filter((t) => !t.m).reduce((s, t) => s + t.q, 0), Q = cur.filter((t) => !t.m).reduce((s, t) => s + t.q * t.p, 0);
        send(sockets.mkt, `${ls}@kline_1m`, { e: 'kline', E: nowMs(), s: sym, k: { t: mt + shift, T: mt + shift + 59999, s: sym, i: '1m', o: String(cur[0].p), c: String(price), h: String(Math.max(...cur.map((t) => t.p))), l: String(Math.min(...cur.map((t) => t.p))), v: String(v), n: cur.length, x: false, q: String(qv), V: String(V), Q: String(Q) } });
      }
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  await page.waitForTimeout(1200);
  const info = await page.evaluate(() => ({ text: document.querySelector('.text') && document.querySelector('.text').textContent, verdict: document.querySelector('.verdict') && document.querySelector('.verdict').textContent, quality: document.querySelector('.badge') && document.querySelector('.badge').textContent, hazards: [...document.querySelectorAll('.chip b')].map((x) => x.textContent) }));
  console.log(JSON.stringify(info, null, 1));
  await page.screenshot({ path: o.shot, fullPage: true });
  if (o.scanShot) {
    await page.click('button[data-tab="validation"]');
    await page.waitForTimeout(500);
    await page.screenshot({ path: o.scanShot, fullPage: true });
  }
  await ctx.close();
})().catch((e) => { console.error(e); process.exit(1); });
