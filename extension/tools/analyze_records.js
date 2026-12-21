#!/usr/bin/env node
/* offline_backtest.js --dump çıktılarını birlikte inceler:
 *  1) Kategori bazında yön isabeti (yatay sonuçlar hariç) — hangi sinyal gerçekten bilgi taşıyor?
 *  2) Coin-dışarıda (leave-one-symbol-out) ağırlık öğrenimi: 4 coinle öğren, 5.'de ölç.
 *     İşaretli (negatif olabilen) ağırlık: veri bir kategorinin ters çalıştığını gösterirse öğrenir.
 *  3) Kırılım riski ve tehlike etiketleri: sonrasındaki en büyük düşüş (MAE) ve DOWN oranı.
 * Kullanım: node tools/analyze_records.js --out sonuc.json a.jsonl b.jsonl ...
 */
'use strict';
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const SRC = path.join(__dirname, '..', 'src');
const BT = require(path.join(SRC, 'backtestEngine.js'));
const C = require(path.join(SRC, 'probabilityCalibration.js'));
const U = require(path.join(SRC, 'util.js'));
const CATS = BT.CATS;
const HS = ['30s', '1m', '3m', '5m'];

const args = process.argv.slice(2);
let out = null, step = 2;
const files = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--out') out = args[++i];
  else if (args[i] === '--step') step = +args[++i];
  else files.push(args[i]);
}

async function load(f) {
  const recs = [];
  let i = 0;
  const rl = readline.createInterface({ input: fs.createReadStream(f), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line) continue;
    const r = JSON.parse(line);
    // aynı anın 4 ufku ardışık; örtüşmeyi azaltmak için her `step`. anı al
    if (r.h === '30s') i++;
    if (i % step) continue;
    recs.push({ t: r.t, tEnd: r.tEnd, sym: r.sym, h: r.h, sec: r.sec, S: r.S, cats: r.cats, outcome: r.outcome, ret: r.ret, thrPct: r.thrPct, maxUp: r.maxUp, maxDown: r.maxDown, br: r.breakdownRisk, hz: r.hazards, dir: r.dir, up: r.up, down: r.down, side: r.side, m30: r.m30, decision: r.decision });
  }
  return recs;
}

/** İşaretli L2 lojistik: UP=1, DOWN=0 (SIDE hariç). */
function logistic(X, y, l2 = 0.02, iters = 300, lr = 0.8) {
  const k = X[0].length; const w = new Array(k).fill(0); let b = 0; const n = X.length;
  for (let it = 0; it < iters; it++) {
    const g = new Array(k).fill(0); let gb = 0;
    for (let i = 0; i < n; i++) { let z = b; for (let j = 0; j < k; j++) z += w[j] * X[i][j]; const e = U.sigmoid(z) - y[i]; for (let j = 0; j < k; j++) g[j] += e * X[i][j]; gb += e; }
    for (let j = 0; j < k; j++) w[j] -= lr * (g[j] / n + l2 * w[j]);
    b -= lr * gb / n;
  }
  return { w, b };
}

const feat = (r) => r.cats.map(([s, rel]) => s * rel);

(async () => {
  const all = [];
  for (const f of files) { for (const r of await load(f)) all.push(r); process.stderr.write(`${f}: ${all.length}\n`); }
  const syms = [...new Set(all.map((r) => r.sym))];
  const report = { symbols: syms, n: all.length, step, horizons: {} };

  for (const h of HS) {
    const R = all.filter((r) => r.h === h);
    const H = report.horizons[h] = { n: R.length, base: BT.classFreq(R), categories: {}, loso: {}, risk: {}, hazards: {} };
    // 1) kategori isabeti
    CATS.forEach((c, j) => {
      let hit = 0, n = 0;
      for (const r of R) { const x = r.cats[j][0] * r.cats[j][1]; if (r.outcome === 'SIDE' || Math.abs(x) <= 0.1) continue; n++; if ((x > 0) === (r.outcome === 'UP')) hit++; }
      H.categories[c] = { hit: n ? hit / n : null, n };
    });
    { let hit = 0, n = 0; for (const r of R) { if (r.outcome === 'SIDE' || Math.abs(r.S) <= 0.1) continue; n++; if ((r.S > 0) === (r.outcome === 'UP')) hit++; } H.categories.S_default = { hit: hit / n, n }; }

    // 2) coin-dışarıda öğrenme
    const pooled = { hit: 0, n: 0, hitStrong: 0, nStrong: 0, brier: 0, baseBrier: 0, m: 0 };
    for (const s of syms) {
      const tr = R.filter((r) => r.sym !== s && r.outcome !== 'SIDE');
      const te = R.filter((r) => r.sym === s);
      if (!tr.length || !te.length) continue;
      const fit = logistic(tr.map(feat), tr.map((r) => (r.outcome === 'UP' ? 1 : 0)));
      const score = (r) => { let z = 0; feat(r).forEach((x, j) => { z += fit.w[j] * x; }); return z; };
      // eğitim verisinden kalibrasyon: S yerine öğrenilen doğrusal skor (tanh ile -1..1)
      const trAll = R.filter((r) => r.sym !== s);
      const scale = U.quantile(trAll.map((r) => Math.abs(score(r))), 0.9) || 1;
      const sc = (r) => Math.tanh(score(r) / scale);
      const cal = C.Calibrator.fit(trAll.map((r) => ({ S: sc(r), outcome: r.outcome })));
      const freq = BT.classFreq(trAll);
      let hit = 0, n = 0, hs = 0, ns = 0, br = 0, bb = 0;
      for (const r of te) {
        const v = sc(r), p = cal.predict(v);
        br += (p.up - (r.outcome === 'UP')) ** 2 + (p.down - (r.outcome === 'DOWN')) ** 2 + (p.side - (r.outcome === 'SIDE')) ** 2;
        bb += (freq.UP - (r.outcome === 'UP')) ** 2 + (freq.DOWN - (r.outcome === 'DOWN')) ** 2 + (freq.SIDE - (r.outcome === 'SIDE')) ** 2;
        if (r.outcome === 'SIDE') continue;
        if (Math.abs(v) > 0.1) { n++; if ((v > 0) === (r.outcome === 'UP')) hit++; }
        if (Math.abs(v) > 0.5) { ns++; if ((v > 0) === (r.outcome === 'UP')) hs++; }
      }
      H.loso[s] = { hit: n ? hit / n : null, n, hitStrong: ns ? hs / ns : null, nStrong: ns, brier: br / te.length, baseBrier: bb / te.length, weights: Object.fromEntries(CATS.map((c, j) => [c, +fit.w[j].toFixed(3)])) };
      pooled.hit += hit; pooled.n += n; pooled.hitStrong += hs; pooled.nStrong += ns; pooled.brier += br; pooled.baseBrier += bb; pooled.m += te.length;
    }
    H.losoPooled = { hit: pooled.hit / pooled.n, n: pooled.n, hitStrong: pooled.nStrong ? pooled.hitStrong / pooled.nStrong : null, nStrong: pooled.nStrong, brier: pooled.brier / pooled.m, baseBrier: pooled.baseBrier / pooled.m };
    // tüm veriyle son ağırlıklar
    const trF = R.filter((r) => r.outcome !== 'SIDE');
    const fitAll = logistic(trF.map(feat), trF.map((r) => (r.outcome === 'UP' ? 1 : 0)));
    H.weightsAll = Object.fromEntries(CATS.map((c, j) => [c, +fitAll.w[j].toFixed(4)]));

    // 3) kırılım riski → sonraki düşüş
    const buckets = [[0, 20], [20, 35], [35, 50], [50, 65], [65, 101]];
    const allMae = R.map((r) => r.maxDown / Math.max(r.thrPct, 1e-6));
    for (const [a, b] of buckets) {
      const xs = R.filter((r) => r.br >= a && r.br < b);
      if (!xs.length) continue;
      H.risk[`${a}-${b}`] = {
        n: xs.length, pDown: xs.filter((r) => r.outcome === 'DOWN').length / xs.length, pUp: xs.filter((r) => r.outcome === 'UP').length / xs.length,
        meanRet: U.mean(xs.map((r) => r.ret)), medMaxDownThr: U.median(xs.map((r) => r.maxDown / Math.max(r.thrPct, 1e-6))),
        pBigDrop: xs.filter((r) => r.maxDown < -3 * r.thrPct).length / xs.length,
      };
    }
    H.riskAll = { pBigDrop: R.filter((r) => r.maxDown < -3 * r.thrPct).length / R.length, medMaxDownThr: U.median(allMae) };
    const codes = new Set(R.flatMap((r) => r.hz || []));
    for (const c of codes) {
      const xs = R.filter((r) => (r.hz || []).includes(c));
      H.hazards[c] = { n: xs.length, pDown: xs.filter((r) => r.outcome === 'DOWN').length / xs.length, pUp: xs.filter((r) => r.outcome === 'UP').length / xs.length, meanRet: U.mean(xs.map((r) => r.ret)), pBigDrop: xs.filter((r) => r.maxDown < -3 * r.thrPct).length / xs.length, pBigRise: xs.filter((r) => r.maxUp > 3 * r.thrPct).length / xs.length };
    }
    H.hazardBase = { pBigRise: R.filter((r) => r.maxUp > 3 * r.thrPct).length / R.length };
  }
  const txt = JSON.stringify(report, null, 1);
  if (out) fs.writeFileSync(out, txt);
  // kısa özet
  for (const h of HS) {
    const H = report.horizons[h];
    console.log(`\n== ${h} n=${H.n} base UP/DOWN/SIDE ${(H.base.UP * 100).toFixed(1)}/${(H.base.DOWN * 100).toFixed(1)}/${(H.base.SIDE * 100).toFixed(1)}`);
    console.log('kategori isabeti:', Object.entries(H.categories).map(([k, v]) => `${k} ${(v.hit * 100).toFixed(1)}`).join(' | '));
    console.log('LOSO:', JSON.stringify(Object.fromEntries(Object.entries(H.loso).map(([k, v]) => [k, `${(v.hit * 100).toFixed(1)}% (güçlü ${v.hitStrong == null ? '-' : (v.hitStrong * 100).toFixed(1) + '% n' + v.nStrong}) brier ${v.brier.toFixed(4)} vs ${v.baseBrier.toFixed(4)}`]))));
    console.log('LOSO toplam:', JSON.stringify(H.losoPooled));
    console.log('ağırlıklar (tüm veri):', JSON.stringify(H.weightsAll));
    console.log('kırılım riski:', JSON.stringify(H.risk), 'genel', JSON.stringify(H.riskAll));
    console.log('tehlikeler:', JSON.stringify(H.hazards), 'genel', JSON.stringify(H.hazardBase));
  }
})();
