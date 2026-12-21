#!/usr/bin/env node
/* Geçmiş veriden varsayılan modeli kurar ve doğrular.
 * Girdi: offline_backtest.js --dump çıktıları (her satır bir sonuçlanmış tahmin; kategori skorları dahil).
 * Her zaman aralığı için:
 *   - ZAMAN AYRIMI: son gün hariç tüm günlerle öğren (işaretli ağırlık + kalibrasyon), son günde ölç
 *   - COIN AYRIMI (leave-one-symbol-out): 4 coinle öğren, dışarıda kalan coinde ölç
 *   - Karar düzeyi: kalibre P(yön) - P(ters) ≥ marj olduğunda sinyal; isabet, yanlış sinyal, ortalama
 *     yönlü getiri (maliyet öncesi) ve tahmini maliyet sonrası beklenti
 *   - Son model: tüm veriyle ağırlık + kalibratör → src/defaultModel.js
 * Kullanım: node tools/build_default_model.js --step 3 --margin 0.10 --cost 0.08 --report docs/VALIDATION.md a.jsonl b.jsonl ...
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
const HS = [['30s', '30 SN'], ['1m', '1 DK'], ['3m', '3 DK'], ['5m', '5 DK']];

const o = { step: 3, margin: 0.10, minP: 0.33, cost: 0.08, report: null, model: path.join(SRC, 'defaultModel.js') };
const files = [];
const a = process.argv.slice(2);
for (let i = 0; i < a.length; i++) {
  if (a[i].startsWith('--')) { const k = a[i].slice(2); o[k] = isNaN(+a[i + 1]) ? a[i + 1] : +a[i + 1]; i++; } else files.push(a[i]);
}

async function load(f, sink) {
  let i = 0;
  const rl = readline.createInterface({ input: fs.createReadStream(f), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line) continue;
    const r = JSON.parse(line);
    if (r.h === '30s') i++;
    if (i % o.step) continue;
    sink.push({ t: r.t, tEnd: r.tEnd, sym: r.sym, day: new Date(r.t).toISOString().slice(0, 10), h: r.h, sec: r.sec, cats: r.cats, outcome: r.outcome, ret: r.ret, thrPct: r.thrPct, maxUp: r.maxUp, maxDown: r.maxDown, m30: r.m30, S0: r.S });
  }
}

function fitModel(train) {
  const w = C.fitWeights(train, CATS, { minRows: 500 });
  if (!w) return null;
  const S = train.map((r) => C.scoreWith(r.cats, CATS, w));
  const cal = C.Calibrator.fit(train.map((r, i) => ({ S: S[i], outcome: r.outcome })));
  return { w, cal, freq: BT.classFreq(train) };
}

function evaluate(m, test) {
  let hit = 0, n = 0, br = 0, bb = 0;
  let sN = 0, sHit = 0, sOpp = 0, sRet = 0, sRetNet = 0;
  for (const r of test) {
    const S = C.scoreWith(r.cats, CATS, m.w);
    const p = m.cal.predict(S);
    const y = { UP: r.outcome === 'UP' ? 1 : 0, DOWN: r.outcome === 'DOWN' ? 1 : 0, SIDE: r.outcome === 'SIDE' ? 1 : 0 };
    br += (p.up - y.UP) ** 2 + (p.down - y.DOWN) ** 2 + (p.side - y.SIDE) ** 2;
    bb += (m.freq.UP - y.UP) ** 2 + (m.freq.DOWN - y.DOWN) ** 2 + (m.freq.SIDE - y.SIDE) ** 2;
    if (r.outcome !== 'SIDE' && Math.abs(S) > 0.1) { n++; if ((S > 0) === (r.outcome === 'UP')) hit++; }
    const dir = p.up - p.down >= o.margin && p.up >= o.minP ? 1 : p.down - p.up >= o.margin && p.down >= o.minP ? -1 : 0;
    if (dir) {
      sN++;
      if ((dir > 0 && r.outcome === 'UP') || (dir < 0 && r.outcome === 'DOWN')) sHit++;
      if ((dir > 0 && r.outcome === 'DOWN') || (dir < 0 && r.outcome === 'UP')) sOpp++;
      sRet += dir * r.ret; sRetNet += dir * r.ret - o.cost;
    }
  }
  return {
    n: test.length, dirN: n, dirHit: n ? hit / n : null, brier: br / test.length, baseBrier: bb / test.length,
    signals: sN, coverage: sN / test.length, sigHit: sN ? sHit / sN : null, sigFalse: sN ? sOpp / sN : null,
    sigRet: sN ? sRet / sN : null, sigRetNet: sN ? sRetNet / sN : null,
  };
}

function defaultS(test) {
  let hit = 0, n = 0;
  for (const r of test) if (r.outcome !== 'SIDE' && Math.abs(r.S0) > 0.1) { n++; if ((r.S0 > 0) === (r.outcome === 'UP')) hit++; }
  return n ? hit / n : null;
}
function momentum(test) {
  let hit = 0, n = 0;
  for (const r of test) if (r.outcome !== 'SIDE' && r.m30) { n++; if ((r.m30 > 0) === (r.outcome === 'UP')) hit++; }
  return n ? hit / n : null;
}

const P = (x, d = 1) => (x == null ? '—' : (x * 100).toFixed(d) + '%');
const N = (x, d = 4) => (x == null ? '—' : x.toFixed(d));

(async () => {
  const all = [];
  for (const f of files) { await load(f, all); process.stderr.write(`${path.basename(f)}: toplam ${all.length}\n`); }
  const syms = [...new Set(all.map((r) => r.sym))].sort();
  const days = [...new Set(all.map((r) => r.day))].sort();
  const lastDay = days[days.length - 1];
  const model = { builtAt: new Date().toISOString(), source: 'data.binance.vision USDⓈ-M (aggTrades, bookDepth, metrics)', symbols: syms, days, step: o.step, weights: {}, calib: {}, validation: {} };
  const md = ['# Doğrulama raporu (gerçek geçmiş veri, örneklem dışı)', '',
    `Veri: Binance USDⓈ-M resmi toplu veri (data.binance.vision): aggTrades (tüm işlemler), bookDepth (~30 sn'de bir ±%0,2 / ±%1 kümülatif derinlik), metrics (5 dk OI ve long/short oranları).`,
    `Coinler: ${syms.join(', ')} · Günler: ${days.join(', ')} (UTC) · Tahmin aralığı: 5 sn, örtüşmeyi azaltmak için her ${o.step}. an alındı.`,
    '', 'Canlı eklentiden farkı: tam emir defteri olmadığı için duvar takibi / iptal oranı / spoofing şüphesi bu testte yok; mark fiyat, funding akışı ve likidasyon akışı yok.', '',
    `Sinyal kuralı: kalibre P(yön) − P(ters yön) ≥ ${o.margin} ve P(yön) ≥ ${o.minP}. Maliyet varsayımı: gidiş-dönüş %${o.cost}.`, '',
    '**Ölçütler.** Yön isabeti: yatay (eşik içinde) kapanan ufuklar hariç, |skor| > 0,1 iken yönün doğru olma oranı (yazı-tura = %50). Brier: 3 sınıflı olasılık hatası (düşük = iyi); taban oran = her zaman geçmiş sınıf frekansını söylemek.', ''];
  for (const [h, label] of HS) {
    const R = all.filter((r) => r.h === h);
    const V = model.validation[h] = { n: R.length, base: BT.classFreq(R) };
    // zaman ayrımı
    const trT = R.filter((r) => r.day < lastDay && r.tEnd <= Date.parse(lastDay + 'T00:00:00Z'));
    const teT = R.filter((r) => r.day === lastDay);
    const mT = fitModel(trT);
    V.time = mT ? Object.assign(evaluate(mT, teT), { prior: defaultS(teT), momentum: momentum(teT) }) : null;
    // coin ayrımı
    V.loso = {};
    for (const s of syms) {
      const m = fitModel(R.filter((r) => r.sym !== s));
      const te = R.filter((r) => r.sym === s);
      if (m) V.loso[s] = Object.assign(evaluate(m, te), { prior: defaultS(te), momentum: momentum(te) });
    }
    // son model
    const mAll = fitModel(R);
    model.weights[h] = mAll.w;
    model.calib[h] = Object.assign(mAll.cal.toJSON(), { ready: true });
    V.inSample = evaluate(mAll, R);

    md.push(`## ${label}`, '', `Kayıt: ${R.length} · Gerçekleşen sınıflar UP/DOWN/YATAY: ${P(V.base.UP)} / ${P(V.base.DOWN)} / ${P(V.base.SIDE)}`, '',
      '| Test | n | Yön isabeti (öğrenilmiş) | İlk sürüm ağırlıkları | 30 sn momentum | Brier / taban | Sinyal oranı | Sinyal isabeti | Ters sinyal | Ort. yönlü getiri | Maliyet sonrası |',
      '|---|---|---|---|---|---|---|---|---|---|---|');
    const row = (name, e) => `| ${name} | ${e.n} | ${P(e.dirHit)} | ${P(e.prior)} | ${P(e.momentum)} | ${N(e.brier)} / ${N(e.baseBrier)} | ${P(e.coverage)} | ${P(e.sigHit)} | ${P(e.sigFalse)} | ${e.sigRet == null ? '—' : e.sigRet.toFixed(4) + '%'} | ${e.sigRetNet == null ? '—' : e.sigRetNet.toFixed(4) + '%'} |`;
    if (V.time) md.push(row(`Zaman: ${lastDay} (öncekilerle öğrenildi)`, V.time));
    for (const s of syms) if (V.loso[s]) md.push(row(`Coin dışarıda: ${s}`, V.loso[s]));
    md.push('', 'Öğrenilen ağırlıklar (tüm veri, işaretli; negatif = geçmişte ters çalıştı): ' + CATS.map((c) => `${c} ${mAll.w[c] > 0 ? '+' : ''}${mAll.w[c].toFixed(3)}`).join(', '), '');
  }
  model.margin = o.margin; model.minP = o.minP;
  // İsteğe bağlı: analyze_records.js çıktısından tehlike etiketlerinin geçmiş sonuçları (panelde gösterilir).
  if (o.hazards) {
    const an = JSON.parse(fs.readFileSync(o.hazards, 'utf8'));
    model.hazardStats = {};
    for (const h of ['30s', '1m', '5m']) {
      const H = an.horizons[h];
      if (!H) continue;
      const r = (v) => ({ n: v.n, pDown: +v.pDown.toFixed(4), pUp: +v.pUp.toFixed(4), pBigDrop: +v.pBigDrop.toFixed(4), pBigRise: v.pBigRise == null ? null : +v.pBigRise.toFixed(4) });
      model.hazardStats[h] = { base: { n: H.n, pDown: +H.base.DOWN.toFixed(4), pUp: +H.base.UP.toFixed(4), pBigDrop: +H.riskAll.pBigDrop.toFixed(4), pBigRise: +H.hazardBase.pBigRise.toFixed(4) }, codes: {}, risk: {} };
      for (const [k, v] of Object.entries(H.hazards)) if (v.n >= 20) model.hazardStats[h].codes[k] = r(v);
      for (const [k, v] of Object.entries(H.risk)) if (v.n >= 20) model.hazardStats[h].risk[k] = r(v);
    }
  }
  const js = `/* OTOMATİK ÜRETİLDİ: tools/build_default_model.js (${model.builtAt}).
 * Geçmiş gerçek veriyle öğrenilmiş işaretli kategori ağırlıkları ve skor→olasılık kalibrasyonu.
 * Kaynak: ${model.source}; ${syms.join(', ')}; ${days[0]} … ${lastDay}. Doğrulama: docs/VALIDATION.md */
(function (root) {
  const m = ${JSON.stringify(model)};
  root.BFA = root.BFA || {};
  root.BFA.defaultModel = m;
  if (typeof module === 'object' && module.exports) module.exports = m;
})(typeof self !== 'undefined' ? self : globalThis);
`;
  fs.writeFileSync(o.model, js);
  if (o.report) fs.writeFileSync(o.report, md.join('\n') + '\n');
  console.log(md.join('\n'));
})();
