#!/usr/bin/env node
/* Gerçek Binance USDⓈ-M geçmiş verisiyle çevrimdışı walk-forward doğrulama.
 *
 * Eklentinin AYNI analiz kodunu (src/*.js) kullanır: işlemleri (aggTrades) zaman sırasıyla yeniden
 * oynatır, her 5 saniyede bir 30 sn / 1 / 3 / 5 dk tahmini üretir, ufuk dolunca gerçek fiyatla
 * sonuçlandırır ve walk-forward ile ölçer.
 *
 * Canlı eklentiye göre eksikler (geçmiş veride yok):
 *   - Tam emir defteri yok: yalnızca bookDepth'in ~30 sn'lik ±%0,2 ve ±%1 kümülatif derinliği var.
 *     Duvar takibi / spoofing / iptal oranı bu testte ÇALIŞMAZ.
 *   - Mark fiyat / funding akışı ve likidasyon akışı yok.
 *   - OI ve long/short oranları 5 dk'lık metrics dosyasından, gecikmeli (bir sonraki 5 dk'da) kullanılır.
 * Bu yüzden sonuç, canlı motorun "emir defteri davranışı hariç" alt kümesinin ölçümüdür.
 *
 * Kullanım:
 *   node tools/offline_backtest.js --data ./hist --symbols BTCUSDT,ETHUSDT --days 2026-12-18,2026-12-19 [--every 5] [--out rapor.json]
 */
'use strict';
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const SRC = path.join(__dirname, '..', 'src');
const MD = require(path.join(SRC, 'marketData.js'));
const D = require(path.join(SRC, 'directionEngine.js'));
const SR = require(path.join(SRC, 'supportResistance.js'));
const BT = require(path.join(SRC, 'backtestEngine.js'));

function args() {
  const a = process.argv.slice(2), o = { every: 5, folds: 5 };
  for (let i = 0; i < a.length; i += 2) o[a[i].replace(/^--/, '')] = a[i + 1];
  if (!o.data || !o.symbols || !o.days) {
    console.error('Kullanım: node tools/offline_backtest.js --data DIR --symbols BTCUSDT,ETHUSDT --days 2026-12-18,2026-12-19 [--every 5] [--out rapor.json]');
    process.exit(2);
  }
  o.every = +o.every; o.folds = +o.folds;
  return o;
}

const utc = (s) => Date.parse(s.replace(' ', 'T') + 'Z');

function readCsv(file) {
  if (!fs.existsSync(file)) return [];
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  const head = lines[0].split(',');
  const hasHeader = isNaN(+head[0]) && !/^\d{4}-/.test(head[0]);
  return (hasHeader ? lines.slice(1) : lines).map((l) => l.split(','));
}

function loadKlines(dir, sym, day) {
  return readCsv(path.join(dir, `${sym}-1m-${day}.csv`)).map((x) => ({ t: +x[0], o: +x[1], h: +x[2], l: +x[3], c: +x[4], v: +x[5], qv: +x[7], n: +x[8], tb: +x[9], tbq: +x[10], closed: true }));
}

function loadDepth(dir, sym, day) {
  // timestamp, percentage, depth, notional  (negatif yüzde = alış tarafı, kümülatif)
  const rows = readCsv(path.join(dir, `${sym}-bookDepth-${day}.csv`));
  const snaps = new Map();
  for (const [ts, pct, , notional] of rows) {
    const t = utc(ts);
    const s = snaps.get(t) || { t, bid: {}, ask: {} };
    const p = +pct;
    // ±%0,2 bandını '0.25' anahtarına, ±%1'i '1' anahtarına koyuyoruz (canlıdaki en yakın bantlar).
    const key = Math.abs(p) === 0.2 ? '0.25' : Math.abs(p) === 1 ? '1' : null;
    if (key) (p < 0 ? s.bid : s.ask)[key] = +notional;
    snaps.set(t, s);
  }
  return Array.from(snaps.values()).filter((s) => s.bid['1'] != null && s.ask['1'] != null).sort((a, b) => a.t - b.t);
}

function loadMetrics(dir, sym, day) {
  // create_time,symbol,sum_open_interest,sum_open_interest_value,count_toptrader_long_short_ratio,
  // sum_toptrader_long_short_ratio,count_long_short_ratio,sum_taker_long_short_vol_ratio
  return readCsv(path.join(dir, `${sym}-metrics-${day}.csv`)).map((x) => ({
    t: utc(x[0]), avail: utc(x[0]) + 5 * 60e3, oi: +x[2], oiv: +x[3], topLS: +x[4], globalLS: +x[6], taker: +x[7],
  })).sort((a, b) => a.t - b.t);
}

async function replay(o, sym) {
  const days = o.days.split(',');
  const prev = new Date(Date.parse(days[0] + 'T00:00:00Z') - 86400e3).toISOString().slice(0, 10);
  const hist = loadKlines(o.data, sym, prev);
  const depth = days.flatMap((d) => loadDepth(o.data, sym, d));
  const metr = days.flatMap((d) => loadMetrics(o.data, sym, d));
  const st = new MD.MarketState(sym, { tick: 0 });
  st.k1 = hist.slice(-600);
  const ctx = { monitor: new SR.LevelMonitor() };
  const resolved = [];
  const pt = new BT.PredictionTracker({ everyMs: o.every * 1000, onResolved: (r) => { for (const x of r) resolved.push(x); }, maxPending: 100000 });
  let di = 0, mi = 0, nextSec = 0, evals = 0, lastPrice = null;
  let cur = null; // biriken 1 dk mum
  const t0 = Date.now();

  const step = (now) => {
    while (di < depth.length && depth[di].t <= now) {
      const d = depth[di++];
      st.extBands = { mid: lastPrice, bid: d.bid, ask: d.ask };
      st.ts.depth = d.t;
    }
    while (mi < metr.length && metr[mi].avail <= now) {
      const m = metr[mi++];
      st.oiHist.push({ t: m.t, oi: m.oi, oiv: m.oiv });
      st.globalLS.push({ t: m.t, ratio: m.globalLS });
      st.topLS.push({ t: m.t, ratio: m.topLS });
      st.takerLS.push({ t: m.t, ratio: m.taker });
      st.ts.oi = now;
      for (const k of ['oiHist', 'globalLS', 'topLS', 'takerLS']) if (st[k].length > 60) st[k].shift();
    }
    if (lastPrice != null) pt.onPrice(sym, lastPrice, now);
    if (st.extBands && st.k1.length >= 200 && (now / 1000) % o.every === 0) {
      st.extBands.mid = lastPrice;
      const res = D.analyze(st, now, ctx);
      evals++;
      if (res.ready) {
        const p30 = st.sec.length > 31 ? st.sec[st.sec.length - 31].c : null;
        pt.record(res, now, lastPrice, p30 ? (lastPrice - p30) / p30 * 100 : null);
      }
    }
  };

  for (const day of days) {
    const file = path.join(o.data, `${sym}-aggTrades-${day}.csv`);
    if (!fs.existsSync(file)) { console.error(`yok: ${file}`); continue; }
    const rl = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
    for await (const line of rl) {
      if (line.charCodeAt(0) < 48 || line.charCodeAt(0) > 57) continue; // başlık
      const x = line.split(',');
      const T = +x[5], p = +x[1], q = +x[2], buy = x[6] === 'false';
      const sec = Math.floor(T / 1000) * 1000;
      if (!nextSec) nextSec = sec;
      while (nextSec < sec) { // önceki saniyelerin sonu: önce o ana kadar olan veriyle analiz
        step(nextSec);
        nextSec += 1000;
      }
      // 1 dk mum oluşturma
      const mt = Math.floor(T / 60e3) * 60e3;
      if (!cur || cur.t !== mt) {
        if (cur) { cur.closed = true; }
        cur = { t: mt, o: p, h: p, l: p, c: p, v: 0, qv: 0, tb: 0, tbq: 0, n: 0, closed: false };
        if (st.k1.length && st.k1[st.k1.length - 1].t >= mt) st.k1 = st.k1.filter((k) => k.t < mt);
        st.k1.push(cur);
        if (st.k1.length > 700) st.k1.shift();
      }
      cur.h = Math.max(cur.h, p); cur.l = Math.min(cur.l, p); cur.c = p; cur.v += q; cur.qv += p * q; cur.n++;
      if (buy) { cur.tb += q; cur.tbq += p * q; }
      st.ts.kline = T;
      st.addTrade(T, p, q, buy, T);
      lastPrice = p;
    }
    process.stderr.write(`${sym} ${day}: ${evals} analiz, ${resolved.length} sonuç, ${((Date.now() - t0) / 1000).toFixed(0)} sn\n`);
  }
  return resolved;
}

function pct(x, d = 1) { return x == null ? '—' : (x * 100).toFixed(d) + '%'; }
function num(x, d = 4) { return x == null ? '—' : x.toFixed(d); }

function summarize(name, m) {
  if (!m || !m.n) return `| ${name} | — |`;
  return `| ${name} | ${m.n} | ${m.directional} | ${pct(m.dirAccuracy)} | ${pct(m.dirAccuracyNonSide)} | ${pct(m.falseSignalRate)} | ${num(m.brier)} | ${pct(m.perClass.UP.f1)} / ${pct(m.perClass.DOWN.f1)} / ${pct(m.perClass.SIDE.f1)} | ${num(m.avgMFE, 3)} / ${num(m.avgMAE, 3)} |`;
}

(async () => {
  const o = args();
  const all = [];
  for (const sym of o.symbols.split(',')) for (const r of await replay(o, sym)) all.push(r);
  if (o.dump) fs.writeFileSync(o.dump, all.map((r) => JSON.stringify(r)).join('\n'));
  const report = { generatedAt: new Date().toISOString(), symbols: o.symbols, days: o.days, every: o.every, horizons: {} };
  const md = [`# Çevrimdışı walk-forward doğrulama`, '', `Semboller: ${o.symbols} · Günler: ${o.days} · Örnekleme: ${o.every} sn · Kat: ${o.folds}`, ''];
  for (const h of D.HORIZONS) {
    const recs = all.filter((r) => r.h === h.key);
    const wf = BT.walkForward(recs, { folds: o.folds, defaultWeights: D.DEFAULT_WEIGHTS[h.key] });
    const full = BT.metrics(recs);
    // Yalnızca LONG/SHORT BIAS kararları (1m ve 3m ufukları için anlamlı)
    const bias = recs.filter((r) => r.decision === 'LONG BIAS' || r.decision === 'SHORT BIAS');
    const biasM = BT.metrics(bias.map((r) => Object.assign({}, r, { dir: r.decision === 'LONG BIAS' ? 'UP' : 'DOWN' })));
    report.horizons[h.key] = { n: recs.length, inSample: full, walkForward: { raw: wf.raw, calibrated: wf.calibrated, optimized: wf.optimized, baseline: wf.baseline, folds: wf.folds, weights: wf.weights, weightsImprove: wf.weightsImprove, calibratorReady: wf.calibrator && wf.calibrator.ready, why: wf.why }, biasDecisions: biasM };
    md.push(`## ${h.label}`, '', `Kayıt: ${recs.length} · Sınıf dağılımı (UP/DOWN/SIDE): ${pct(full.base && full.base.UP)} / ${pct(full.base && full.base.DOWN)} / ${pct(full.base && full.base.SIDE)}`, '');
    md.push('| Model (örneklem dışı) | n | yönlü tahmin | yön isabeti | yön isabeti (yatay hariç) | yanlış sinyal | Brier | F1 UP/DOWN/SIDE | MFE / MAE (%) |', '|---|---|---|---|---|---|---|---|---|');
    if (wf.ok) {
      md.push(summarize('Ham model skoru', wf.raw), summarize('Kalibre (önceki katlarla)', wf.calibrated), summarize('Optimize ağırlık + kalibre', wf.optimized), summarize('Kıyas: son 30 sn momentum', wf.baseline.momentum30));
      md.push('', `Taban oran Brier: ${num(wf.baseline.brier)} · Kalibrasyon kullanılabilir mi: ${wf.calibrator.ready ? 'evet' : 'hayır'} · Optimize ağırlık örneklem dışında iyileştirdi mi: ${wf.weightsImprove ? 'evet' : 'hayır'}`);
    } else md.push(`| — | ${wf.why} |`);
    md.push('', `LONG/SHORT BIAS kararları: ${biasM.n || 0} adet, yön isabeti ${pct(biasM.dirAccuracy)}, yanlış sinyal ${pct(biasM.falseSignalRate)}`, '');
  }
  const out = o.out || 'offline_backtest_report.json';
  fs.writeFileSync(out, JSON.stringify(report, null, 1));
  fs.writeFileSync(out.replace(/\.json$/, '') + '.md', md.join('\n') + '\n');
  console.log(md.join('\n'));
})();
