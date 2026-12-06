/* Sinyal Paneli: 10 coin için canlı Binance verisi, sinyal, Telegram, kayıt defteri.
 * Tamamen tarayıcıda çalışır; anahtar/token sadece bu tarayıcının localStorage'ında durur.
 */
'use strict';

const E = window.Engine;
const DEFAULT_COINS = ['SUN', 'TRX', 'JST', 'GENIUS', 'SC', 'KMNO', 'HYPE', 'LUNC', 'NIGHT', 'LISTA'];
const LIVE_TF = ['1m', '3m', '5m', '15m'];
const CHART_TF = ['1s', '1m', '3m', '5m', '15m', '1h', '1d'];
const LS = 'sinyalpaneli.';
const params = new URLSearchParams(location.search);

const DEFAULTS = {
  coins: DEFAULT_COINS, lev: 20, threshold: 60, minTarget: 0.5, maxMin: 15, rr: 1.6,
  takerFee: 0.05, mmr: 1.0, hold: 3, cooldownSec: 180, timeoutMin: 30,
  sound: true, desktop: false, tgToken: '', tgChat: '', tgOutcome: true, sortByScore: true,
};
const S = Object.assign({}, DEFAULTS, load('settings', {}));
if (params.get('coins')) S.coins = params.get('coins').split(',').map((x) => x.trim().toUpperCase()).filter(Boolean);
const FORCE_SPOT = params.get('mode') === 'spot';

const EP = {
  futures: {
    rest: ['https://fapi.binance.com'],
    wsPublic: ['wss://fstream.binance.com/public/stream?streams=', 'wss://fstream.binance.com/stream?streams='],
    wsMarket: ['wss://fstream.binance.com/market/stream?streams=', 'wss://fstream.binance.com/stream?streams='],
  },
  spot: {
    rest: ['https://api.binance.com', 'https://data-api.binance.vision'],
    ws: ['wss://stream.binance.com:9443/stream?streams=', 'wss://data-stream.binance.vision/stream?streams='],
  },
};
const KL = { futures: '/fapi/v1/klines', spot: '/api/v3/klines' };

const coins = [];          // coin state listesi
const bySym = {};          // 'HYPEUSDT' -> coin
const feeds = [];
let selected = null;
let chartTf = '1m';
let journal = load('journal', []);
const notes = [];

// ------------------------------------------------------------------ yardımcılar
function load(key, def) {
  try { const v = localStorage.getItem(LS + key); return v ? JSON.parse(v) : def; } catch { return def; }
}
function save(key, v) { try { localStorage.setItem(LS + key, JSON.stringify(v)); } catch { /* dolu */ } }
const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
const tzLabel = (() => { const o = -new Date().getTimezoneOffset() / 60; return 'UTC' + (o >= 0 ? '+' : '') + o; })();
const fmtTime = (ts) => new Date(ts).toLocaleTimeString('tr-TR', { hour12: false });
const fmtDT = (ts) => new Date(ts).toLocaleString('tr-TR', { hour12: false });
function fp(coin, p) { return p == null || !isFinite(p) ? '—' : Number(p).toFixed(coin ? coin.dec : 6); }
function pc(x, d = 2) { return x == null || !isFinite(x) ? '—' : (x > 0 ? '+' : '') + x.toFixed(d) + '%'; }
function cls(x) { return x > 0 ? 'up' : x < 0 ? 'dn' : ''; }
function note(msg, kind = 'warn') { notes.push({ msg, kind }); renderNotes(); }

async function getJSON(url, ms = 9000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { signal: ctl.signal });
    if (!r.ok) throw new Error('HTTP ' + r.status + (r.status === 451 ? ' (bölge engeli)' : ''));
    return await r.json();
  } finally { clearTimeout(t); }
}
const preferred = { futures: 0, spot: 0 };
async function rest(market, path) {
  const bases = EP[market].rest;
  let err;
  for (let i = 0; i < bases.length; i++) {
    const idx = (preferred[market] + i) % bases.length;
    try {
      const j = await getJSON(bases[idx] + path);
      preferred[market] = idx;
      return j;
    } catch (e) { err = e; }
  }
  throw err;
}
async function pool(items, n, fn) {
  const q = items.slice();
  await Promise.all(Array.from({ length: n }, async () => { while (q.length) { const it = q.shift(); try { await fn(it); } catch (e) { console.warn(e); } } }));
}
const parseK = (x) => ({ t: +x[0], o: +x[1], h: +x[2], l: +x[3], c: +x[4], v: +x[5], tb: +x[9] });

// ------------------------------------------------------------------ sembol çözümleme
function tickOf(info) {
  const f = (info.filters || []).find((x) => x.filterType === 'PRICE_FILTER');
  return f ? +f.tickSize : 0;
}
const candidates = (base) => [base + 'USDT', '1000' + base + 'USDT', '1000000' + base + 'USDT', '1M' + base + 'USDT'];
const multOf = (sym) => (sym.startsWith('1000000') || sym.startsWith('1M') ? 1e6 : sym.startsWith('1000') ? 1000 : 1);

/** Vadeli REST tarayıcıdan okunamazsa (CORS / ağ), vadeli WebSocket'te hangi kontratların yayın yaptığına bakar. */
function probeFuturesWs(ms = 7000) {
  return new Promise((resolve) => {
    const seen = new Set();
    const streams = S.coins.flatMap((b) => candidates(b).map((s) => s.toLowerCase() + '@markPrice@1s'));
    let ws;
    const done = () => { try { ws.close(); } catch { /* */ } resolve(seen); };
    try { ws = new WebSocket(EP.futures.wsMarket[0] + streams.join('/')); } catch { resolve(seen); return; }
    ws.onmessage = (e) => { try { const m = JSON.parse(e.data); if (m.data && m.data.s) seen.add(m.data.s); } catch { /* */ } };
    ws.onerror = () => done();
    setTimeout(done, ms);
  });
}

async function resolveSymbols() {
  let fut = null, wsOnly = null;
  if (!FORCE_SPOT) {
    try { fut = await rest('futures', '/fapi/v1/exchangeInfo'); }
    catch (e) {
      $('#loading').textContent = 'Vadeli REST okunamadı, vadeli WebSocket deneniyor…';
      const seen = await probeFuturesWs();
      if (seen.size) {
        wsOnly = seen;
        note(`Vadeli REST bu tarayıcıdan okunamadı (${e.message}), ama vadeli canlı akış çalışıyor: fiyat, defter, işlemler ve fonlama vadeliden; mum geçmişi spottan tamamlandı.`, 'info');
      } else {
        note(`Vadeli (USDⓈ-M) veriye ulaşılamadı: ${e.message}. Spot verisi kullanılıyor; sinyaller yine çalışır ama fonlama/OI yok. (Binance bazı ülkelerden vadeliyi engeller; VPN açıksa kapatmayı dene.)`);
      }
    }
  }
  for (const base of S.coins) {
    const c = newCoin(base);
    if (fut) {
      const m = candidates(base).map((s) => fut.symbols.find((x) => x.symbol === s && x.contractType === 'PERPETUAL' && x.status === 'TRADING')).find(Boolean);
      if (m) { c.sym = m.symbol; c.mkt = 'futures'; c.tick = tickOf(m); }
    }
    let spotInfo = null;
    if (!c.sym || wsOnly) {
      try {
        const sp = await rest('spot', '/api/v3/exchangeInfo?symbol=' + base + 'USDT');
        const m = sp.symbols && sp.symbols[0];
        if (m && m.status === 'TRADING') spotInfo = m;
      } catch { /* yok */ }
    }
    if (!c.sym && wsOnly) {
      const s = candidates(base).find((x) => wsOnly.has(x));
      if (s && spotInfo) {
        // Mum geçmişi ve fiyat adımı spottan (çarpanla ölçeklenerek) alınır.
        c.sym = s; c.mkt = 'futures'; c.restMkt = 'spot'; c.restSym = spotInfo.symbol; c.restMult = multOf(s);
        c.tick = tickOf(spotInfo) * multOf(s);
      }
    }
    if (!c.sym && spotInfo) { c.sym = spotInfo.symbol; c.mkt = 'spot'; c.tick = tickOf(spotInfo); if (fut || wsOnly) c.noFut = true; }
    if (!c.sym) { note(`${base}: Binance'te USDT paritesi bulunamadı, listeden çıkarıldı.`); continue; }
    c.dec = E.decimals(c.tick);
    c.mult = multOf(c.sym);
    coins.push(c);
    bySym[c.sym] = c;
  }
  const spotOnly = coins.filter((c) => c.noFut).map((c) => c.base);
  if (spotOnly.length) note(`Vadeli kontratı olmayan coinler (spot verisi kullanılıyor): ${spotOnly.join(', ')}`, 'info');
}
function newCoin(base) {
  return {
    base, sym: null, mkt: null, tick: 0, dec: 6, mult: 1,
    k: { '1m': [], '3m': [], '5m': [], '15m': [], '1h': [], '1d': [] },
    sec: [], trades: [], book: null, last: null, lastTs: 0,
    mark: null, funding: null, nextFunding: null, oiChg15: null, oi: null, lsr: null, liq: [],
    ev: null, streak: 0, streakSide: null, lastSignalAt: 0,
  };
}

// ------------------------------------------------------------------ veri yükleme
async function fetchK(c, tf, limit) {
  const m = c.restMkt || c.mkt, sym = c.restSym || c.sym, mult = c.restMult || 1;
  const raw = await rest(m, `${KL[m]}?symbol=${sym}&interval=${tf}&limit=${limit}`);
  return raw.map(parseK).map((k) => (mult === 1 ? k : { ...k, o: k.o * mult, h: k.h * mult, l: k.l * mult, c: k.c * mult, v: k.v / mult, tb: k.tb / mult }));
}
async function seedKlines() {
  const jobs = [];
  for (const c of coins) for (const tf of LIVE_TF) jobs.push([c, tf]);
  let done = 0;
  await pool(jobs, 6, async ([c, tf]) => {
    c.k[tf] = await fetchK(c, tf, tf === '1m' ? 500 : 200);
    if (tf === '1m' && !c.last && c.k[tf].length) c.last = c.k[tf][c.k[tf].length - 1].c;
    done++;
    $('#loading').textContent = `Mumlar yükleniyor… ${done}/${jobs.length}`;
  });
  $('#loading').textContent = '';
}
async function loadSlowTf(c, tf) {
  try {
    c.k[tf] = await fetchK(c, tf, 200);
  } catch (e) { console.warn(e); }
}
async function refreshDerivs() {
  for (const c of coins.filter((x) => x.mkt === 'futures' && !x.restMkt)) {
    try {
      const h = await rest('futures', `/futures/data/openInterestHist?symbol=${c.sym}&period=5m&limit=4`);
      if (h.length >= 2) {
        const a = +h[0].sumOpenInterestValue || +h[0].sumOpenInterest, b = +h[h.length - 1].sumOpenInterestValue || +h[h.length - 1].sumOpenInterest;
        c.oi = b; c.oiChg15 = a ? (b - a) / a * 100 : null;
      }
    } catch { /* yok */ }
    try {
      const r = await rest('futures', `/futures/data/globalLongShortAccountRatio?symbol=${c.sym}&period=5m&limit=1`);
      if (r.length) c.lsr = +r[0].longShortRatio;
    } catch { /* yok */ }
    await new Promise((r) => setTimeout(r, 150));
  }
}

// ------------------------------------------------------------------ WebSocket
class Feed {
  constructor(name, urls) { this.name = name; this.urls = urls; this.i = 0; this.status = 'bağlanıyor'; this.retry = 0; this.lastMsg = 0; this.connect(); }
  connect() {
    const url = this.urls[this.i % this.urls.length];
    this.status = 'bağlanıyor';
    this.got = false;
    let ws;
    try { ws = new WebSocket(url); } catch (e) { this.fail(); return; }
    this.ws = ws;
    this.openedAt = Date.now();
    clearTimeout(this.noDataTimer);
    this.noDataTimer = setTimeout(() => { if (!this.got) { this.i++; ws.close(); } }, 12000);
    ws.onopen = () => { this.status = 'açık'; };
    ws.onmessage = (e) => {
      if (!this.got) { this.got = true; this.retry = 0; this.status = 'canlı'; }
      this.lastMsg = Date.now();
      let m; try { m = JSON.parse(e.data); } catch { return; }
      if (m && m.data) onStream(m.stream || '', m.data);
    };
    ws.onerror = () => {};
    ws.onclose = () => { if (this.ws !== ws) return; this.fail(); };
  }
  fail() {
    if (!this.got) this.i++;
    this.status = 'koptu, yeniden bağlanıyor';
    const wait = Math.min(30000, 1000 * Math.pow(2, this.retry++));
    clearTimeout(this.reconTimer);
    this.reconTimer = setTimeout(() => this.connect(), wait);
  }
  watchdog() {
    if (this.ws && this.got && Date.now() - this.lastMsg > 30000) { this.status = 'sessiz, yenileniyor'; this.ws.close(); }
    if (this.ws && Date.now() - this.openedAt > 23 * 3600e3) this.ws.close(); // Binance 24 saatte bağlantıyı keser
  }
}
function startFeeds() {
  const fut = coins.filter((c) => c.mkt === 'futures').map((c) => c.sym.toLowerCase());
  const spot = coins.filter((c) => c.mkt === 'spot').map((c) => c.sym.toLowerCase());
  if (fut.length) {
    const pub = fut.map((s) => `${s}@depth20@100ms`);
    const mkt = [];
    for (const s of fut) mkt.push(`${s}@aggTrade`, `${s}@markPrice@1s`, ...LIVE_TF.map((tf) => `${s}@kline_${tf}`));
    mkt.push('!forceOrder@arr');
    feeds.push(new Feed('Vadeli defter', EP.futures.wsPublic.map((u) => u + pub.join('/'))));
    feeds.push(new Feed('Vadeli işlem/mum', EP.futures.wsMarket.map((u) => u + mkt.join('/'))));
  }
  if (spot.length) {
    const st = [];
    for (const s of spot) st.push(`${s}@depth20@100ms`, `${s}@aggTrade`, ...LIVE_TF.map((tf) => `${s}@kline_${tf}`));
    feeds.push(new Feed('Spot', EP.spot.ws.map((u) => u + st.join('/'))));
  }
}

function onStream(stream, d) {
  const sym = (d.s || (d.o && d.o.s) || stream.split('@')[0]).toUpperCase();
  if (d.e === 'forceOrder') { onLiq(d.o); return; }
  const c = bySym[sym];
  if (!c) return;
  if (d.e === 'aggTrade') onTrade(c, +d.p, +d.q, !d.m, d.T);
  else if (d.e === 'kline') onKline(c, d.k);
  else if (d.e === 'markPriceUpdate') { c.mark = +d.p; c.funding = +d.r; c.nextFunding = d.T; }
  else if (d.b && d.a) c.book = { bids: d.b.map(([p, q]) => [+p, +q]), asks: d.a.map(([p, q]) => [+p, +q]), ts: d.E || Date.now() };
  else if (d.bids && d.asks) c.book = { bids: d.bids.map(([p, q]) => [+p, +q]), asks: d.asks.map(([p, q]) => [+p, +q]), ts: Date.now() };
}
function onTrade(c, p, q, buy, T) {
  c.last = p; c.lastTs = T;
  c.trades.push({ T, p, q, buy });
  if (c.trades.length > 4000 || (c.trades.length && c.trades[0].T < T - 180000)) {
    const cut = T - 180000;
    let i = 0; while (i < c.trades.length && c.trades[i].T < cut) i++;
    c.trades.splice(0, Math.max(i, c.trades.length - 4000));
  }
  const t = Math.floor(T / 1000) * 1000;
  const s = c.sec[c.sec.length - 1];
  if (s && s.t === t) { s.h = Math.max(s.h, p); s.l = Math.min(s.l, p); s.c = p; s.v += q; }
  else if (!s || t > s.t) { c.sec.push({ t, o: s ? s.c : p, h: Math.max(p, s ? s.c : p), l: Math.min(p, s ? s.c : p), c: p, v: q }); if (c.sec.length > 900) c.sec.shift(); }
  checkJournal(c, p, T);
  for (const tf of ['1h', '1d']) { const arr = c.k[tf]; const k = arr[arr.length - 1]; if (k) { k.c = p; k.h = Math.max(k.h, p); k.l = Math.min(k.l, p); } }
}
function onKline(c, k) {
  const arr = c.k[k.i];
  if (!arr) return;
  const row = { t: k.t, o: +k.o, h: +k.h, l: +k.l, c: +k.c, v: +k.v, tb: +k.V };
  const lastK = arr[arr.length - 1];
  if (lastK && lastK.t === row.t) arr[arr.length - 1] = row;
  else if (!lastK || row.t > lastK.t) { arr.push(row); if (arr.length > 600) arr.shift(); }
  if (!c.last) c.last = row.c;
}
function onLiq(o) {
  const c = bySym[o.s];
  if (!c) return;
  // SELL emri = long pozisyon tasfiye edildi
  c.liq.push({ T: o.T, side: o.S === 'SELL' ? 'long' : 'short', usd: +o.ap * +o.z });
  const cut = Date.now() - 15 * 60e3;
  while (c.liq.length && c.liq[0].T < cut) c.liq.shift();
}

// ------------------------------------------------------------------ sinyal döngüsü
function tick() {
  const now = Date.now();
  for (const c of coins) {
    const ev = E.evaluate(c, S, now);
    c.ev = ev;
    if (!ev.ready) { c.streak = 0; continue; }
    const strong = Math.abs(ev.score) >= S.threshold && ev.rrOk && !ev.slow;
    if (strong && c.streakSide === ev.side) c.streak++;
    else { c.streak = strong ? 1 : 0; c.streakSide = strong ? ev.side : null; }
    const open = journal.some((j) => j.status === 'open' && j.sym === c.sym);
    if (strong && c.streak >= S.hold && !open && now - c.lastSignalAt > S.cooldownSec * 1000) fire(c, ev, now);
  }
}

function fire(c, ev, now) {
  const p = E.plan(ev, S, c.tick);
  if (!p) return;
  c.lastSignalAt = now;
  const j = {
    id: now + '-' + c.sym, ts: now, coin: c.base, sym: c.sym, mkt: c.mkt, side: p.side, score: ev.score,
    entry: p.entry, tp: p.tp, sl: p.sl, tpPct: p.tpPct, slPct: p.slPct, tMin: ev.tMin, tMid: ev.tMid, tMax: ev.tMax,
    status: 'open', mfe: 0, mae: 0, reasons: ev.reasons, warn: ev.warn,
  };
  journal.push(j);
  if (journal.length > 3000) journal = journal.slice(-3000);
  save('journal', journal);
  alertSignal(c, j, p);
}

function checkJournal(c, price, T) {
  let changed = false;
  for (const j of journal) {
    if (j.status !== 'open' || j.sym !== c.sym) continue;
    const d = j.side === 'LONG' ? 1 : -1;
    const move = (price - j.entry) / j.entry * 100 * d;
    if (move > j.mfe) j.mfe = move;
    if (move < j.mae) j.mae = move;
    let st = null;
    if (d > 0 ? price >= j.tp : price <= j.tp) st = 'win';
    else if (d > 0 ? price <= j.sl : price >= j.sl) st = 'loss';
    else if (T - j.ts > S.timeoutMin * 60e3) st = 'timeout';
    if (st) {
      j.status = st; j.exit = st === 'win' ? j.tp : st === 'loss' ? j.sl : price; j.exitTs = T;
      j.result = (j.exit - j.entry) / j.entry * 100 * d - 2 * S.takerFee;
      changed = true;
      if (S.tgOutcome) tg(outcomeText(j));
    }
  }
  if (changed) save('journal', journal);
}
function expireStale() {
  // Sayfa kapalıyken açık kalmış kayıtlar: sonucu bilinmiyor.
  const now = Date.now();
  let ch = false;
  for (const j of journal) if (j.status === 'open' && now - j.ts > S.timeoutMin * 60e3 + 60e3) { j.status = 'unknown'; ch = true; }
  if (ch) save('journal', journal);
}

function stats(filter = () => true) {
  const done = journal.filter((j) => ['win', 'loss', 'timeout'].includes(j.status) && filter(j));
  const win = done.filter((j) => j.status === 'win').length;
  const avg = done.length ? done.reduce((a, j) => a + (j.result || 0), 0) / done.length : 0;
  const mins = done.filter((j) => j.status === 'win').map((j) => (j.exitTs - j.ts) / 60e3);
  return { n: done.length, win, rate: done.length ? win / done.length * 100 : null, avg, avgMin: mins.length ? mins.reduce((a, b) => a + b, 0) / mins.length : null };
}
function bucket(score) { const a = Math.abs(score); return a >= 80 ? '80+' : a >= 70 ? '70-79' : a >= 60 ? '60-69' : a >= 50 ? '50-59' : '<50'; }

// ------------------------------------------------------------------ uyarılar
function signalText(c, j, p) {
  const icon = j.side === 'LONG' ? '🟢' : '🔴';
  const lev = p.levs.map((l) => `${l.lev}x: ${pc(l.win, 1)} / ${pc(l.loss, 1)}`).join('\n');
  const liq = p.levs.find((l) => l.lev === S.lev) || p.levs[2];
  const st = stats((x) => bucket(x.score) === bucket(j.score));
  return `${icon} <b>${j.side} ${c.sym}</b> (skor ${j.score > 0 ? '+' : ''}${j.score})\n` +
    `Giriş (limit): <code>${fp(c, j.entry)}</code>\n` +
    `Hedef: <code>${fp(c, j.tp)}</code> (${pc(j.side === 'LONG' ? j.tpPct : -j.tpPct)})\n` +
    `Stop: <code>${fp(c, j.sl)}</code> (${pc(j.side === 'LONG' ? -j.slPct : j.slPct)})\n` +
    `Tahmini süre: ${E.fmtEta(j.tMin, j.tMid, j.tMax)}\n` +
    `Marjin getirisi (hedef / stop, komisyon dahil):\n${lev}\n` +
    `${liq.lev}x izole likidasyon ≈ <code>${fp(c, liq.liq)}</code>\n` +
    (j.reasons.length ? `Neden: ${esc(j.reasons.join(', '))}\n` : '') +
    (j.warn.length ? `⚠️ ${esc(j.warn.join(', '))}\n` : '') +
    (st.n >= 10 ? `Bu skor aralığında geçmiş isabet: %${st.rate.toFixed(0)} (${st.n} sinyal)\n` : '') +
    `🕒 ${fmtTime(j.ts)} (${tzLabel}) · ${c.mkt === 'futures' ? 'USDⓈ-M vadeli' : 'spot verisi'}\n<i>Yatırım tavsiyesi değildir.</i>`;
}
function outcomeText(j) {
  const m = Math.round((j.exitTs - j.ts) / 60e3);
  const head = j.status === 'win' ? '✅ Hedefe ulaştı' : j.status === 'loss' ? '❌ Stop oldu' : '⌛ Süre doldu';
  return `${head}: ${j.side} ${j.sym}\n${m} dk · fiyat hareketi (komisyon sonrası) ${pc(j.result)} · ${S.lev}x marjin: ${pc(j.result * S.lev, 1)}`;
}
function alertSignal(c, j, p) {
  if (S.sound) beep(j.side === 'LONG');
  if (S.desktop && 'Notification' in window && Notification.permission === 'granted') {
    try { new Notification(`${j.side} ${c.sym} (skor ${j.score})`, { body: `Giriş ${fp(c, j.entry)} → Hedef ${fp(c, j.tp)} · Stop ${fp(c, j.sl)}` }); } catch { /* */ }
  }
  tg(signalText(c, j, p));
  flash(c.sym);
}
let audioCtx;
function beep(up) {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    const f = up ? [660, 880] : [880, 520];
    f.forEach((hz, i) => {
      const o = audioCtx.createOscillator(), g = audioCtx.createGain();
      o.frequency.value = hz; o.connect(g); g.connect(audioCtx.destination);
      const t0 = audioCtx.currentTime + i * 0.18;
      g.gain.setValueAtTime(0.0001, t0); g.gain.exponentialRampToValueAtTime(0.25, t0 + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.16);
      o.start(t0); o.stop(t0 + 0.17);
    });
  } catch { /* */ }
}
async function tg(text, token = S.tgToken, chat = S.tgChat) {
  if (!token || !chat) return { ok: false, description: 'Token veya chat id girilmemiş' };
  try {
    const body = new URLSearchParams({ chat_id: chat, text, parse_mode: 'HTML', disable_web_page_preview: 'true' });
    const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, { method: 'POST', body });
    return await r.json();
  } catch (e) { return { ok: false, description: e.message }; }
}

// ------------------------------------------------------------------ çizim
function cbar(x, w = 60) {
  const v = Math.max(-1, Math.min(1, x || 0));
  const width = Math.abs(v) * 50;
  const left = v >= 0 ? 50 : 50 - width;
  return `<span class="cbar" style="width:${w}px"><i class="${v >= 0 ? 'bu' : 'bd'}" style="left:${left}%;width:${width}%"></i></span>`;
}
function chg(c, tf) {
  const arr = c.k[tf];
  if (!arr || !arr.length || !c.last) return null;
  return (c.last - arr[arr.length - 1].o) / arr[arr.length - 1].o * 100;
}
function statusCell(c) {
  const ev = c.ev;
  if (!ev || !ev.ready) return `<span class="muted">${ev ? ev.why : 'bekleniyor'}</span>`;
  const open = journal.find((j) => j.status === 'open' && j.sym === c.sym);
  if (open) return `<span class="pill ${open.side === 'LONG' ? 'pl' : 'ps'}">${open.side} açık</span>`;
  if (ev.slow) return `<span class="muted" title="Bu coin %${ev.targetPct.toFixed(2)} hareketi şu anki oynaklıkla tipik ${E.fmtEta(ev.tMin, ev.tMid, ev.tMax)} içinde yapar">yavaş (~${E.fmtMin(ev.tMid)})</span>`;
  if (Math.abs(ev.score) >= S.threshold && ev.rrOk) return `<span class="pill ${ev.side === 'LONG' ? 'pl' : 'ps'}">${ev.side} ${c.streak}/${S.hold}</span>`;
  if (Math.abs(ev.score) >= S.threshold * 0.75) return `<span class="muted">${ev.side === 'LONG' ? 'long' : 'short'} yaklaşıyor</span>`;
  return '<span class="muted">izleniyor</span>';
}
function renderTable() {
  const list = coins.slice();
  if (S.sortByScore) list.sort((a, b) => Math.abs(b.ev && b.ev.ready ? b.ev.score : 0) - Math.abs(a.ev && a.ev.ready ? a.ev.score : 0));
  const rows = list.map((c) => {
    const ev = c.ev && c.ev.ready ? c.ev : null;
    const p15 = ev ? ev.ch15 : null;
    const sc = ev ? ev.score : 0;
    return `<tr data-sym="${c.sym}" class="${selected === c ? 'sel' : ''} ${c.flashUntil > Date.now() ? 'flash' : ''}">
      <td class="coin"><b>${c.base}</b><small>${c.sym !== c.base + 'USDT' ? c.sym : ''} ${c.mkt === 'spot' ? '<em>spot</em>' : ''}</small></td>
      <td class="num">${fp(c, c.last)}</td>
      <td class="score">${cbar(sc / 100, 80)}<b class="${cls(sc)}">${ev ? (sc > 0 ? '+' : '') + sc : '—'}</b></td>
      <td>${statusCell(c)}</td>
      <td class="num ${cls(p15)}">${pc(p15)}</td>
      ${LIVE_TF.map((tf) => { const x = chg(c, tf); return `<td class="num ${cls(x)}">${pc(x)}</td>`; }).join('')}
      <td class="num">${ev ? ev.spreadPct.toFixed(3) + '%' : '—'}</td>
      <td>${cbar(ev && ev.comps.book)}</td>
      <td>${cbar(ev && ev.comps.flow30)}</td>
      <td class="num">${c.funding != null ? (c.funding * 100).toFixed(4) + '%' : '—'}</td>
      <td class="num ${cls(c.oiChg15)}">${pc(c.oiChg15)}</td>
      <td class="num">${ev ? ev.atr1Pct.toFixed(2) + '%' : '—'}</td>
</tr>`;
  });
  $('#tbody').innerHTML = rows.join('');
}
function renderFeeds() {
  $('#feeds').innerHTML = feeds.map((f) => `<span class="feed ${f.status === 'canlı' ? 'ok' : 'bad'}" title="${esc(f.urls[f.i % f.urls.length].split('?')[0])}">${f.name}: ${f.status}</span>`).join('') +
    `<span class="clock">${fmtTime(Date.now())} ${tzLabel}</span>`;
}
function renderNotes() {
  $('#notes').innerHTML = notes.map((n) => `<div class="note ${n.kind}">${esc(n.msg)}</div>`).join('');
}
function flash(sym) { const c = bySym[sym]; if (c) c.flashUntil = Date.now() + 6000; }

function renderDetail() {
  const box = $('#detail');
  if (!selected) { box.hidden = true; return; }
  box.hidden = false;
  const c = selected, ev = c.ev && c.ev.ready ? c.ev : null;
  $('#dtitle').innerHTML = `${c.sym} <small>${c.mkt === 'futures' ? 'USDⓈ-M vadeli' : 'spot'}${c.mult > 1 ? ` · fiyat ${c.mult} adet ${c.base} içindir` : ''}</small>`;
  drawChart();
  // defter
  if (c.book) {
    const asks = c.book.asks.slice(0, 10).reverse(), bids = c.book.bids.slice(0, 10);
    const mx = Math.max(...asks.concat(bids).map(([p, q]) => p * q), 1);
    const row = ([p, q], side) => `<div class="lv ${side}"><i style="width:${(p * q / mx * 100).toFixed(1)}%"></i><span>${fp(c, p)}</span><span>${fmtQ(p * q)}</span></div>`;
    $('#book').innerHTML = asks.map((x) => row(x, 'ask')).join('') + `<div class="lv mid">${fp(c, c.last)}${ev ? ` · spread ${ev.spreadPct.toFixed(3)}%` : ''}</div>` + bids.map((x) => row(x, 'bid')).join('');
  }
  // plan
  if (!ev) { $('#plan').innerHTML = '<p class="muted">Veri yükleniyor…</p>'; return; }
  const p = E.plan(ev, S, c.tick);
  const comps = Object.keys(E.WEIGHTS).map((k) => `<div class="comp"><span>${E.LABELS[k]}</span>${cbar(ev.comps[k], 90)}<span class="num">${(ev.comps[k] * 100).toFixed(0)}</span></div>`).join('');
  const st = stats((x) => x.sym === c.sym);
  const stB = stats((x) => bucket(x.score) === bucket(ev.score));
  const liqs = c.liq.reduce((a, l) => { a[l.side] += l.usd; return a; }, { long: 0, short: 0 });
  const side = p && p.side;
  $('#plan').innerHTML = `
    <div class="planhead ${side === 'LONG' ? 'up' : side === 'SHORT' ? 'dn' : ''}">
      <b>${side || 'Yön yok'}</b> · skor ${ev.score > 0 ? '+' : ''}${ev.score} / eşik ±${S.threshold}
      ${ev.slow ? `<span class="pill">yavaş: %${ev.targetPct.toFixed(2)} ≈ ~${E.fmtMin(ev.tMid)}</span>` : ''}
      ${!ev.rrOk ? '<span class="pill">kâr/risk oranı zayıf</span>' : ''}
    </div>
    ${p ? `<table class="pt">
      <tr><td>Giriş (limit)</td><td class="num">${fp(c, p.entry)}</td><td></td></tr>
      <tr><td>Hedef</td><td class="num up">${fp(c, p.tp)}</td><td class="num">${pc(side === 'LONG' ? p.tpPct : -p.tpPct)}</td></tr>
      <tr><td>Stop</td><td class="num dn">${fp(c, p.sl)}</td><td class="num">${pc(side === 'LONG' ? -p.slPct : p.slPct)}</td></tr>
      <tr><td>Tahmini süre</td><td colspan="2">${E.fmtEta(p.tMin, p.tMid, p.tMax)} · kâr/risk ${p.rr.toFixed(2)}</td></tr>
    </table>
    <table class="pt lev"><tr><th>Kaldıraç</th><th>Hedefte</th><th>Stopta</th><th>Likidasyon ≈</th></tr>
      ${p.levs.map((l) => `<tr class="${l.lev === S.lev ? 'cur' : ''}"><td>${l.lev}x izole</td><td class="num up">${pc(l.win, 1)}</td><td class="num dn">${pc(l.loss, 1)}</td><td class="num">${fp(c, l.liq)} (${l.liqPct.toFixed(1)}%)</td></tr>`).join('')}
    </table>
    <p class="muted small">Getiriler marjine göre, giriş+çıkış ${p.fee.toFixed(2)}% komisyon dahil. Likidasyon yaklaşıktır (bakım marjini ~%${S.mmr}).</p>` : ''}
    ${ev.reasons.length ? `<p><b>Neden:</b> ${esc(ev.reasons.join(' · '))}</p>` : ''}
    ${ev.warn.length ? `<p class="dn">⚠️ ${esc(ev.warn.join(' · '))}</p>` : ''}
    <div class="comps">${comps}</div>
    <p class="small">RSI 1dk ${ev.rsi1 != null ? ev.rsi1.toFixed(0) : '—'} · RSI 5dk ${ev.rsi5 != null ? ev.rsi5.toFixed(0) : '—'} · hacim x${ev.volRatio.toFixed(1)} · ATR 1dk ${ev.atr1Pct.toFixed(3)}% · ATR 5dk ${ev.atr5Pct.toFixed(3)}%
    ${c.mkt === 'futures' ? `<br>Fonlama ${c.funding != null ? (c.funding * 100).toFixed(4) + '%' : '—'} · OI 15dk ${pc(c.oiChg15)} · Long/Short hesap oranı ${c.lsr != null ? c.lsr.toFixed(2) : '—'} · Son 15dk tasfiye: long ${fmtQ(liqs.long)} / short ${fmtQ(liqs.short)}` : ''}</p>
    <p class="small">Geçmiş: bu coin ${st.n ? `%${st.rate.toFixed(0)} isabet (${st.n})` : 'kayıt yok'} · bu skor aralığı ${stB.n >= 5 ? `%${stB.rate.toFixed(0)} (${stB.n})` : 'yetersiz kayıt'}</p>`;
}
function fmtQ(v) { return v >= 1e6 ? (v / 1e6).toFixed(2) + 'M$' : v >= 1e3 ? (v / 1e3).toFixed(1) + 'K$' : v.toFixed(0) + '$'; }

function chartData(c) {
  if (chartTf === '1s') return c.sec.slice(-150);
  return (c.k[chartTf] || []).slice(-120);
}
function drawChart() {
  const cv = $('#chart'), c = selected;
  if (!c) return;
  const dpr = window.devicePixelRatio || 1;
  const W = cv.clientWidth, H = cv.clientHeight;
  if (cv.width !== W * dpr || cv.height !== H * dpr) { cv.width = W * dpr; cv.height = H * dpr; }
  const g = cv.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, W, H);
  const data = chartData(c);
  if (data.length < 2) { g.fillStyle = '#8a93a6'; g.font = '13px system-ui'; g.fillText(chartTf === '1s' ? 'Saniyelik mumlar canlı işlemlerden oluşuyor…' : 'Yükleniyor…', 16, 24); return; }
  const padR = 70, volH = H * 0.18, top = 10, bot = H - volH - 18;
  const j = journal.slice().reverse().find((x) => x.sym === c.sym && (x.status === 'open' || Date.now() - x.ts < 15 * 60e3));
  let lo = Math.min(...data.map((k) => k.l)), hi = Math.max(...data.map((k) => k.h));
  if (j) { lo = Math.min(lo, j.sl, j.tp); hi = Math.max(hi, j.sl, j.tp); }
  const pad = (hi - lo) * 0.05 || hi * 0.001; lo -= pad; hi += pad;
  const y = (p) => top + (hi - p) / (hi - lo) * (bot - top);
  const cw = (W - padR) / data.length;
  const vmax = Math.max(...data.map((k) => k.v), 1e-12);
  g.strokeStyle = '#232a36'; g.lineWidth = 1; g.fillStyle = '#8a93a6'; g.font = '11px ui-monospace, monospace';
  for (let i = 0; i <= 4; i++) { const p = lo + (hi - lo) * i / 4; const yy = Math.round(y(p)) + 0.5; g.beginPath(); g.moveTo(0, yy); g.lineTo(W - padR, yy); g.stroke(); g.fillText(fp(c, p), W - padR + 4, yy + 4); }
  data.forEach((k, i) => {
    const x = i * cw + cw / 2, up = k.c >= k.o;
    g.strokeStyle = g.fillStyle = up ? '#2ebd85' : '#f6465d';
    g.beginPath(); g.moveTo(Math.round(x) + 0.5, y(k.h)); g.lineTo(Math.round(x) + 0.5, y(k.l)); g.stroke();
    const bh = Math.max(1, Math.abs(y(k.o) - y(k.c)));
    g.fillRect(x - cw * 0.35, Math.min(y(k.o), y(k.c)), Math.max(1, cw * 0.7), bh);
    g.globalAlpha = 0.35; const vh = k.v / vmax * volH; g.fillRect(x - cw * 0.35, H - 16 - vh, Math.max(1, cw * 0.7), vh); g.globalAlpha = 1;
  });
  const closes = data.map((k) => k.c);
  [[9, '#f0b90b'], [21, '#5b8def']].forEach(([n, col]) => {
    const e = E.emaSeries(closes, n); g.strokeStyle = col; g.lineWidth = 1.2; g.beginPath();
    let st = false; e.forEach((v, i) => { if (v == null) return; const x = i * cw + cw / 2; if (!st) { g.moveTo(x, y(v)); st = true; } else g.lineTo(x, y(v)); }); g.stroke();
  });
  const hline = (p, col, label) => { const yy = Math.round(y(p)) + 0.5; g.strokeStyle = col; g.setLineDash([4, 3]); g.beginPath(); g.moveTo(0, yy); g.lineTo(W - padR, yy); g.stroke(); g.setLineDash([]); g.fillStyle = col; g.fillRect(W - padR, yy - 8, padR, 16); g.fillStyle = '#0b0e14'; g.fillText(label, W - padR + 3, yy + 4); };
  if (j) { hline(j.tp, '#2ebd85', 'TP ' + fp(c, j.tp).slice(0, 8)); hline(j.sl, '#f6465d', 'SL ' + fp(c, j.sl).slice(0, 8)); hline(j.entry, '#c9d1e0', 'GİR ' + fp(c, j.entry).slice(0, 7)); }
  if (c.last) hline(c.last, '#f0b90b', fp(c, c.last));
  g.fillStyle = '#8a93a6';
  g.fillText(`${chartTf} · EMA9 sarı · EMA21 mavi`, 6, H - 3);
}

function renderJournal() {
  const all = stats();
  const open = journal.filter((j) => j.status === 'open');
  const recent = journal.filter((j) => j.status !== 'open').slice(-40).reverse();
  const byCoin = coins.map((c) => ({ c, s: stats((x) => x.sym === c.sym) })).filter((x) => x.s.n);
  const buckets = ['50-59', '60-69', '70-79', '80+'].map((b) => ({ b, s: stats((x) => bucket(x.score) === b) })).filter((x) => x.s.n);
  const live = (j) => { const c = bySym[j.sym]; if (!c || !c.last) return '—'; const m = (c.last - j.entry) / j.entry * 100 * (j.side === 'LONG' ? 1 : -1) - 2 * S.takerFee; return `<span class="${cls(m)}">${pc(m)} · ${S.lev}x ${pc(m * S.lev, 1)}</span>`; };
  $('#journal').innerHTML = `
    <div class="jstats">
      <div><b>${all.n}</b><span>sonuçlanan sinyal</span></div>
      <div><b>${all.rate != null ? '%' + all.rate.toFixed(0) : '—'}</b><span>hedefe ulaşma</span></div>
      <div><b class="${cls(all.avg)}">${all.n ? pc(all.avg) : '—'}</b><span>ort. fiyat getirisi (kom. sonrası)</span></div>
      <div><b>${all.avgMin != null ? all.avgMin.toFixed(1) + ' dk' : '—'}</b><span>hedefe ort. süre</span></div>
    </div>
    ${all.n < 30 ? '<p class="note info">En az 30-50 sinyal birikmeden gerçek parayla işlem açma. İsabet oranı ve ortalama getiri pozitif mi, önce onu gör.</p>' : ''}
    ${open.length ? `<h4>Açık sinyaller</h4><table class="jt"><tr><th>Saat</th><th>Coin</th><th>Yön</th><th>Skor</th><th>Giriş</th><th>Hedef</th><th>Stop</th><th>Şu an</th><th>Geçen</th></tr>
      ${open.map((j) => `<tr><td>${fmtTime(j.ts)}</td><td>${j.sym}</td><td class="${j.side === 'LONG' ? 'up' : 'dn'}">${j.side}</td><td>${j.score}</td><td class="num">${fp(bySym[j.sym], j.entry)}</td><td class="num">${fp(bySym[j.sym], j.tp)}</td><td class="num">${fp(bySym[j.sym], j.sl)}</td><td class="num">${live(j)}</td><td>${Math.floor((Date.now() - j.ts) / 60e3)} dk</td></tr>`).join('')}</table>` : ''}
    ${byCoin.length ? `<h4>Coin bazında</h4><table class="jt"><tr><th>Coin</th><th>Sinyal</th><th>İsabet</th><th>Ort. getiri</th><th>Ort. süre</th></tr>${byCoin.map(({ c, s }) => `<tr><td>${c.sym}</td><td>${s.n}</td><td>%${s.rate.toFixed(0)}</td><td class="${cls(s.avg)}">${pc(s.avg)}</td><td>${s.avgMin != null ? s.avgMin.toFixed(1) + ' dk' : '—'}</td></tr>`).join('')}</table>` : ''}
    ${buckets.length ? `<h4>Skor aralığına göre</h4><table class="jt"><tr><th>|Skor|</th><th>Sinyal</th><th>İsabet</th><th>Ort. getiri</th></tr>${buckets.map(({ b, s }) => `<tr><td>${b}</td><td>${s.n}</td><td>%${s.rate.toFixed(0)}</td><td class="${cls(s.avg)}">${pc(s.avg)}</td></tr>`).join('')}</table>` : ''}
    <h4>Son sonuçlar</h4>
    ${recent.length ? `<table class="jt"><tr><th>Tarih</th><th>Coin</th><th>Yön</th><th>Skor</th><th>Giriş</th><th>Çıkış</th><th>Sonuç</th><th>Süre</th></tr>
      ${recent.map((j) => `<tr><td>${fmtDT(j.ts)}</td><td>${j.sym}</td><td class="${j.side === 'LONG' ? 'up' : 'dn'}">${j.side}</td><td>${j.score}</td><td class="num">${fp(bySym[j.sym], j.entry)}</td><td class="num">${j.exit != null ? fp(bySym[j.sym], j.exit) : '—'}</td><td>${{ win: '✅ hedef', loss: '❌ stop', timeout: '⌛ süre', unknown: '? sayfa kapalıydı' }[j.status]} ${j.result != null ? `<span class="${cls(j.result)}">${pc(j.result)}</span>` : ''}</td><td>${j.exitTs ? Math.round((j.exitTs - j.ts) / 60e3) + ' dk' : '—'}</td></tr>`).join('')}</table>` : '<p class="muted">Henüz sonuçlanan sinyal yok. Sayfa açık kaldıkça kayıtlar birikir.</p>'}`;
}

// ------------------------------------------------------------------ ayarlar / olaylar
function bindUI() {
  document.querySelectorAll('[data-lev]').forEach((b) => b.addEventListener('click', () => { S.lev = +b.dataset.lev; save('settings', S); syncControls(); }));
  const num = (id, key) => { const el = $(id); el.value = S[key]; el.addEventListener('change', () => { const v = parseFloat(el.value); if (isFinite(v)) { S[key] = v; save('settings', S); syncControls(); } }); };
  num('#threshold', 'threshold'); num('#minTarget', 'minTarget'); num('#maxMin', 'maxMin'); num('#hold', 'hold');
  num('#takerFee', 'takerFee'); num('#mmr', 'mmr'); num('#rr', 'rr'); num('#timeoutMin', 'timeoutMin'); num('#cooldownSec', 'cooldownSec');
  $('#threshold').addEventListener('input', () => { $('#thv').textContent = $('#threshold').value; });
  $('#sound').checked = S.sound; $('#sound').addEventListener('change', (e) => { S.sound = e.target.checked; save('settings', S); if (S.sound) beep(true); });
  $('#desktop').checked = S.desktop;
  $('#desktop').addEventListener('change', async (e) => {
    S.desktop = e.target.checked; save('settings', S);
    if (S.desktop && 'Notification' in window && Notification.permission !== 'granted') await Notification.requestPermission();
  });
  $('#sortScore').checked = S.sortByScore; $('#sortScore').addEventListener('change', (e) => { S.sortByScore = e.target.checked; save('settings', S); });
  $('#coinsInput').value = S.coins.join(', ');
  $('#saveCoins').addEventListener('click', () => {
    const v = $('#coinsInput').value.split(/[,\s]+/).map((x) => x.trim().toUpperCase().replace(/USDT$/, '')).filter(Boolean);
    if (v.length) { S.coins = v; save('settings', S); location.reload(); }
  });
  $('#tbody').addEventListener('click', (e) => {
    const tr = e.target.closest('tr'); if (!tr) return;
    const c = bySym[tr.dataset.sym];
    selected = selected === c ? null : c;
    if (selected) { ['1h', '1d'].forEach((tf) => loadSlowTf(selected, tf)); setTimeout(() => $('#detail').scrollIntoView({ behavior: 'smooth', block: 'nearest' }), 50); }
    renderDetail(); renderTable();
  });
  $('#tfs').innerHTML = CHART_TF.map((tf) => `<button data-tf="${tf}" class="${tf === chartTf ? 'on' : ''}">${tf}</button>`).join('');
  $('#tfs').addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    chartTf = b.dataset.tf;
    document.querySelectorAll('#tfs button').forEach((x) => x.classList.toggle('on', x === b));
    if (selected && (chartTf === '1h' || chartTf === '1d')) loadSlowTf(selected, chartTf).then(drawChart);
    drawChart();
  });
  document.querySelectorAll('[data-tab]').forEach((b) => b.addEventListener('click', () => {
    document.querySelectorAll('[data-tab]').forEach((x) => x.classList.toggle('on', x === b));
    document.querySelectorAll('.tab').forEach((t) => { t.hidden = t.id !== b.dataset.tab; });
    if (b.dataset.tab === 'tabJournal') renderJournal();
  }));
  // Telegram
  $('#tgToken').value = S.tgToken; $('#tgChat').value = S.tgChat; $('#tgOutcome').checked = S.tgOutcome;
  const saveTg = () => { S.tgToken = $('#tgToken').value.trim(); S.tgChat = $('#tgChat').value.trim(); S.tgOutcome = $('#tgOutcome').checked; save('settings', S); tgState(); };
  ['#tgToken', '#tgChat', '#tgOutcome'].forEach((id) => $(id).addEventListener('change', saveTg));
  $('#tgFind').addEventListener('click', async () => {
    saveTg();
    const out = $('#tgMsg');
    if (!S.tgToken) { out.textContent = 'Önce bot token\'ını yapıştır.'; return; }
    out.textContent = 'Aranıyor…';
    try {
      const r = await getJSON(`https://api.telegram.org/bot${S.tgToken}/getUpdates`);
      if (!r.ok) { out.textContent = 'Telegram hatası: ' + (r.description || 'token geçersiz olabilir'); return; }
      const chats = {};
      for (const u of r.result) { const m = u.message || u.channel_post || u.my_chat_member; if (m && m.chat) chats[m.chat.id] = m.chat.first_name || m.chat.title || m.chat.username || m.chat.id; }
      const ids = Object.keys(chats);
      if (!ids.length) { out.textContent = 'Sohbet bulunamadı. Telegram\'da botunu açıp "Başlat"a (/start) bas, sonra tekrar dene.'; return; }
      $('#tgChat').value = ids[ids.length - 1]; saveTg();
      out.textContent = 'Bulundu: ' + ids.map((id) => `${chats[id]} (${id})`).join(', ');
    } catch (e) { out.textContent = 'Hata: ' + e.message; }
  });
  $('#tgTest').addEventListener('click', async () => {
    saveTg();
    const r = await tg(`✅ Sinyal Paneli bağlandı.\nSinyaller bu sohbete gelecek. 🕒 ${fmtTime(Date.now())} (${tzLabel})`);
    $('#tgMsg').textContent = r.ok ? 'Test mesajı gönderildi ✅' : 'Gönderilemedi: ' + (r.description || 'bilinmeyen hata');
  });
  $('#exportCsv').addEventListener('click', () => {
    const cols = ['ts', 'coin', 'sym', 'mkt', 'side', 'score', 'entry', 'tp', 'sl', 'tpPct', 'slPct', 'tMin', 'tMax', 'status', 'exit', 'exitTs', 'result', 'mfe', 'mae'];
    const csv = [cols.join(',')].concat(journal.map((j) => cols.map((k) => (k === 'ts' || k === 'exitTs') && j[k] ? new Date(j[k]).toISOString() : j[k] ?? '').join(','))).join('\n');
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' })); a.download = 'sinyal-kayitlari.csv'; a.click();
  });
  $('#clearJournal').addEventListener('click', () => { if (confirm('Tüm sinyal kayıtları silinsin mi?')) { journal = []; save('journal', journal); renderJournal(); } });
  syncControls(); tgState();
}
function syncControls() {
  document.querySelectorAll('[data-lev]').forEach((b) => b.classList.toggle('on', +b.dataset.lev === S.lev));
  $('#thv').textContent = S.threshold;
}
function tgState() { $('#tgBadge').textContent = S.tgToken && S.tgChat ? 'Telegram: açık' : 'Telegram: kurulmadı'; $('#tgBadge').className = 'feed ' + (S.tgToken && S.tgChat ? 'ok' : 'bad'); }

// ------------------------------------------------------------------ başlat
async function main() {
  bindUI();
  expireStale();
  $('#loading').textContent = 'Semboller çözülüyor…';
  await resolveSymbols();
  if (!coins.length) { $('#loading').textContent = 'Hiç coin bulunamadı.'; return; }
  renderTable();
  startFeeds();
  await seedKlines();
  refreshDerivs();
  setInterval(refreshDerivs, 60e3);
  setInterval(tick, 1000);
  setInterval(() => { renderTable(); renderFeeds(); feeds.forEach((f) => f.watchdog()); }, 500);
  setInterval(() => { renderDetail(); if (!$('#tabJournal').hidden) renderJournal(); }, 1000);
  setInterval(() => { if (selected) ['1h', '1d'].forEach((tf) => loadSlowTf(selected, tf)); }, 60e3);
  window.addEventListener('resize', drawChart);
}
main();
window.__app = { coins, bySym, S, journal: () => journal, feeds, tick, fire };
