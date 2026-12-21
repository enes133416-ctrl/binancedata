/* Open Interest, funding, long/short oranları ve likidasyonlar.
 * OI + fiyat kombinasyonları yalnızca olasılık belirtir, tek başına kesin yön sinyali değildir.
 * Not: !forceOrder akışı her sembol için 1 sn içindeki yalnızca EN BÜYÜK likidasyonu gönderir;
 * bu yüzden likidasyon toplamları gerçek toplamın altında kalır (alt sınır).
 */
(function (root, factory) {
  const U = (typeof module === 'object' && module.exports) ? require('./util.js') : root.BFA.util;
  const mod = factory(U);
  root.BFA = root.BFA || {};
  root.BFA.openInterest = mod;
  if (typeof module === 'object' && module.exports) module.exports = mod;
})(typeof self !== 'undefined' ? self : globalThis, function (U) {
  'use strict';

  const QUAD_TEXT = {
    PRICE_UP_OI_UP: 'Fiyat ↑ + OI ↑: yeni pozisyon girişleri olabilir (yükselişe katılım)',
    PRICE_DOWN_OI_UP: 'Fiyat ↓ + OI ↑: yeni short pozisyonları açılıyor olabilir',
    PRICE_UP_OI_DOWN: 'Fiyat ↑ + OI ↓: short kapanışları (zorunlu alım) olabilir',
    PRICE_DOWN_OI_DOWN: 'Fiyat ↓ + OI ↓: long kapanışları / tasfiyeleri olabilir',
    FLAT: 'OI ve fiyat belirgin değişmiyor',
  };

  /** ts anındaki (ya da hemen önceki) değer. */
  function valueAt(series, ts, key) {
    let v = null;
    for (const x of series) { if (x.t <= ts) v = x[key]; else break; }
    return v;
  }

  function oiChange(state, now, mins) {
    const live = state.oi;
    if (live.length >= 2 && live[0].t <= now - mins * 60e3 + 15e3) {
      const a = valueAt(live, now - mins * 60e3, 'oi'), b = live[live.length - 1].oi;
      return U.pctChange(a, b);
    }
    const h = state.oiHist;
    if (h.length >= 2) {
      const lastT = h[h.length - 1].t;
      const a = valueAt(h, lastT - mins * 60e3, 'oi');
      let b = h[h.length - 1].oi;
      // canlı OI varsa en güncel değeri kullan (aynı birim: kontrat)
      if (live.length) b = live[live.length - 1].oi;
      return U.pctChange(a, b);
    }
    return null;
  }

  function priceChange(k1, mins) {
    if (k1.length < mins + 1) return null;
    const last = k1[k1.length - 1].c;
    return U.pctChange(k1[k1.length - 1 - mins].c, last);
  }

  function analyze(state, now, vol, flow) {
    const out = { ok: false, reliability: 0 };
    const k1 = state.k1;
    out.oiChg5 = oiChange(state, now, 5);
    out.oiChg15 = oiChange(state, now, 15);
    out.oiChg30 = oiChange(state, now, 30);
    out.pChg5 = priceChange(k1, 5);
    out.pChg15 = priceChange(k1, 15);
    out.funding = state.funding;
    out.fundingPct = U.isNum(state.funding) ? state.funding * 100 : null;
    out.nextFunding = state.nextFunding;
    out.basisPct = U.isNum(state.mark) && U.isNum(state.index) && state.index ? (state.mark - state.index) / state.index * 100 : null;
    const g = U.lastOf(state.globalLS), tp = U.lastOf(state.topLS), tk = U.lastOf(state.takerLS);
    out.globalLS = g ? g.ratio : null; out.topLS = tp ? tp.ratio : null; out.takerLS = tk ? tk.ratio : null;
    out.globalLSChg = state.globalLS.length >= 4 ? U.pctChange(state.globalLS[state.globalLS.length - 4].ratio, g.ratio) : null;

    let liqLong = 0, liqShort = 0;
    for (const l of state.liqs) if (l.T >= now - 5 * 60e3) { if (l.side === 'long') liqLong += l.usd; else liqShort += l.usd; }
    out.liqLongUsd5m = liqLong; out.liqShortUsd5m = liqShort;

    const atrPct = vol && vol.ok ? vol.atrPct : 0.1;
    const pTh = Math.max(atrPct * 1.0, 0.05), oiTh = 0.3;
    let quad = 'FLAT';
    const pc = out.pChg15, oc = out.oiChg15 != null ? out.oiChg15 : out.oiChg5;
    if (U.isNum(pc) && U.isNum(oc) && Math.abs(pc) >= pTh && Math.abs(oc) >= oiTh) {
      quad = pc > 0 ? (oc > 0 ? 'PRICE_UP_OI_UP' : 'PRICE_UP_OI_DOWN') : (oc > 0 ? 'PRICE_DOWN_OI_UP' : 'PRICE_DOWN_OI_DOWN');
    }
    out.quadrant = quad; out.quadText = QUAD_TEXT[quad];

    // Kalabalık taraf: funding (8 saatlik tipik 0.01%) ve hesap oranı.
    let crowd = 0; // + = long kalabalık, - = short kalabalık
    if (U.isNum(out.fundingPct)) crowd += U.tanh((out.fundingPct - 0.01) / 0.03);
    if (U.isNum(out.globalLS)) crowd += 0.5 * U.tanh(Math.log(out.globalLS) / 0.5);
    out.crowding = U.clamp(crowd / 1.5, -1, 1);

    // Squeeze riskleri (0..1).
    const flowUp = flow && flow.ok ? flow.w[60].ratio : 0;
    const p5 = out.pChg5 || 0;
    const liqTot = liqLong + liqShort;
    out.shortSqueeze = U.clamp(
      0.35 * Math.max(0, -out.crowding) + 0.25 * (p5 > atrPct ? 1 : p5 > 0 ? 0.4 : 0) +
      0.2 * (liqTot > 0 ? liqShort / liqTot : 0) + 0.2 * Math.max(0, flowUp) + (quad === 'PRICE_UP_OI_DOWN' ? 0.15 : 0), 0, 1);
    out.longSqueeze = U.clamp(
      0.35 * Math.max(0, out.crowding) + 0.25 * (p5 < -atrPct ? 1 : p5 < 0 ? 0.4 : 0) +
      0.2 * (liqTot > 0 ? liqLong / liqTot : 0) + 0.2 * Math.max(0, -flowUp) + (quad === 'PRICE_DOWN_OI_DOWN' ? 0.15 : 0), 0, 1);

    // Kategori skoru: OI/fiyat çeyreği + likidasyon akışı + kalabalığa karşı hafif ters eğilim.
    const qScore = { PRICE_UP_OI_UP: 0.5, PRICE_DOWN_OI_UP: -0.5, PRICE_UP_OI_DOWN: 0.2, PRICE_DOWN_OI_DOWN: -0.2, FLAT: 0 }[quad];
    const liqScore = liqTot > 0 ? (liqShort - liqLong) / liqTot * Math.min(1, Math.log10(1 + liqTot / 50000)) : 0;
    out.score = U.clamp(0.55 * qScore + 0.3 * liqScore - 0.15 * out.crowding, -1, 1);
    let rel = 0;
    if (U.isNum(oc)) rel += 0.5;
    if (U.isNum(out.fundingPct)) rel += 0.2;
    if (U.isNum(out.globalLS)) rel += 0.15;
    if (state.ts.mark || state.liqs.length) rel += 0.15;
    out.reliability = rel;
    out.ok = rel > 0;
    return out;
  }

  return { analyze, oiChange, QUAD_TEXT };
});
