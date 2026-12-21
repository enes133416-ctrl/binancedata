/* Likidite davranışı: defterin zaman içindeki değişimi + gerçekleşen işlemlerle birleşimi.
 *  - Likidite değişim hızı (alış/satış tarafında son 20/60 sn'de % değişim)
 *  - Likidite çekilmesi (duvar iptalleri) ve tüketilmesi (duvarın işlemle erimesi)
 *  - Emilim (absorption): agresif satışa rağmen fiyat düşmüyor ve alış likiditesi korunuyor (alıcı emilimi),
 *    ya da tersi (satıcı emilimi)
 *  - Boşluk (vacuum): fiyatın altında/üstünde likiditenin her zamankinden ince olması
 */
(function (root, factory) {
  const U = (typeof module === 'object' && module.exports) ? require('./util.js') : root.BFA.util;
  const TF = (typeof module === 'object' && module.exports) ? require('./tradeFlowAnalyzer.js') : root.BFA.tradeFlow;
  const mod = factory(U, TF);
  root.BFA = root.BFA || {};
  root.BFA.liquidity = mod;
  if (typeof module === 'object' && module.exports) module.exports = mod;
})(typeof self !== 'undefined' ? self : globalThis, function (U, TF) {
  'use strict';

  function sampleAt(hist, ts) {
    const i = U.lowerBound(hist, ts);
    if (!hist.length) return null;
    return hist[Math.min(Math.max(0, i - 1), hist.length - 1)];
  }

  /** Bant derinliğinin son `secs` saniyedeki yüzde değişimi. */
  function depthChange(state, now, secs, band) {
    const h = state.depthHist;
    if (h.length < 2) return null;
    const cur = h[h.length - 1];
    const old = sampleAt(h, now - secs * 1000);
    if (!old || old === cur || cur.t - old.t < secs * 500) return null;
    const b = band in cur.bid ? band : Object.keys(cur.bid)[0];
    return { bidPct: U.pctChange(old.bid[b], cur.bid[b]), askPct: U.pctChange(old.ask[b], cur.ask[b]), secs: (cur.t - old.t) / 1000, band: b };
  }

  /** Mevcut derinliğin son 10 dk medyanına oranı (1'in altı = her zamankinden ince). */
  function thinness(state, band) {
    const h = state.depthHist;
    if (h.length < 20) return null;
    const cur = h[h.length - 1];
    const b = band in cur.bid ? band : Object.keys(cur.bid)[0];
    const mb = U.median(h.map((x) => x.bid[b])), ma = U.median(h.map((x) => x.ask[b]));
    return { bid: mb ? cur.bid[b] / mb : null, ask: ma ? cur.ask[b] / ma : null };
  }

  function analyze(state, now, ob, flow, vol) {
    const out = { ok: false };
    if (!ob || !ob.ok) return out;
    out.ok = true;
    const nearBand = '0.25' in (state.depthHist.length ? state.depthHist[state.depthHist.length - 1].bid : {}) ? '0.25' : null;
    out.ch20 = depthChange(state, now, 20, '0.5') || depthChange(state, now, 30, '1');
    out.ch60 = depthChange(state, now, 60, '0.5') || depthChange(state, now, 60, '1');
    out.chNear20 = nearBand ? depthChange(state, now, 20, nearBand) : null;
    out.thin = thinness(state, '0.5') || thinness(state, '1');

    // Duvar takibinden çekilme / tüketilme.
    const tk = ob.tracker;
    if (tk) {
      out.bidPulledUsd = tk.bid.cancelUsd; out.askPulledUsd = tk.ask.cancelUsd;
      out.bidConsumedUsd = tk.bid.fillUsd; out.askConsumedUsd = tk.ask.fillUsd;
      out.bidNearPulled = tk.bid.nearCancelUsd; out.askNearPulled = tk.ask.nearCancelUsd;
      out.bidReinforced = tk.bid.nearAddUsd; out.askReinforced = tk.ask.nearAddUsd;
      out.spoofBid = tk.bid.spoofSuspicion; out.spoofAsk = tk.ask.spoofSuspicion;
      out.cancelRateBid = tk.bid.cancelRate; out.cancelRateAsk = tk.ask.cancelRate;
    }

    // Emilim: 30 sn'lik net agresif akışa karşı fiyat tepkisi.
    if (flow && flow.ok && !flow.approx && vol && vol.ok) {
      const w30 = flow.w[30], w300 = flow.w[300];
      const p30 = TF.priceAt(state.sec, now - 30e3);
      const moveAtr = p30 ? (flow.last - p30) / p30 * 100 / Math.max(vol.atrPct, 1e-4) : 0;
      const active = w300.tot > 0 ? w30.tot / (w300.tot / 10) : 0; // 30 sn hacmi / 5 dk ortalama 30 sn hacmi
      const nearBid = out.chNear20 ? out.chNear20.bidPct : out.ch20 ? out.ch20.bidPct : null;
      const nearAsk = out.chNear20 ? out.chNear20.askPct : out.ch20 ? out.ch20.askPct : null;
      out.absorbBuy = 0; out.absorbSell = 0;
      if (w30.ratio < -0.25 && active > 0.8 && moveAtr > -0.15 && (nearBid == null || nearBid > -10)) {
        out.absorbBuy = U.clamp((-w30.ratio - 0.25) / 0.4 + 0.3, 0, 1) * U.clamp(active / 2, 0.4, 1);
      }
      if (w30.ratio > 0.25 && active > 0.8 && moveAtr < 0.15 && (nearAsk == null || nearAsk > -10)) {
        out.absorbSell = U.clamp((w30.ratio - 0.25) / 0.4 + 0.3, 0, 1) * U.clamp(active / 2, 0.4, 1);
      }
      out.moveAtr30 = moveAtr; out.activity30 = active;
    }

    // Kategori skoru (-1..1): alış likiditesi artıyor / satış eriyor = +.
    let s = 0, wsum = 0;
    const add = (x, w) => { if (U.isNum(x)) { s += x * w; wsum += w; } };
    if (out.ch20 && U.isNum(out.ch20.bidPct) && U.isNum(out.ch20.askPct)) add(U.tanh((out.ch20.bidPct - out.ch20.askPct) / 25), 0.35);
    if (tk) {
      const tot = (out.bidPulledUsd + out.askPulledUsd + out.bidConsumedUsd + out.askConsumedUsd) || 0;
      if (tot > 0) {
        // satış duvarı çekilmesi/tüketilmesi yukarı, alış duvarı çekilmesi/tüketilmesi aşağı baskı
        add(((out.askPulledUsd + out.askConsumedUsd) - (out.bidPulledUsd + out.bidConsumedUsd)) / tot, 0.3);
      }
    }
    if (U.isNum(out.absorbBuy)) add(out.absorbBuy - out.absorbSell, 0.35);
    out.score = wsum ? U.clamp(s / wsum, -1, 1) : 0;
    out.reliability = U.clamp(wsum / 1.0, 0, 1);
    return out;
  }

  return { analyze, depthChange, thinness };
});
