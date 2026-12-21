/* Yön motoru: tüm analizleri 10 açıklanabilir kategoriye indirger, her zaman aralığı (30 sn, 1, 3, 5 dk)
 * için ayrı ağırlıklarla birleştirir, tehlike durumlarını tespit eder ve son kararı üretir.
 *
 * Tekrar sayımı önleme: her kategori farklı bir girdiyi ya da farklı bir zaman ölçeğini kullanır.
 *   Order Book      : bekleyen emir dengesi (yalnızca defter)
 *   Aggressive      : ≤30 sn agresif alım/satım oranı (işlemler, kısa pencere)
 *   CVD             : 3 dk CVD eğimi, CVD-fiyat uyumsuzluğu, CVD ivmesi (işlemler, uzun pencere/şekil)
 *   Volume Momentum : hacim patlamasının büyüklüğü × patlama sırasındaki fiyat yönü
 *   Price Structure : EMA dizilimi, EMA21/VWAP'a uzaklık, MACD, ROC (mumlar)
 *   Support/Resist. : bölge gücü, test sayısı, kırılım/geri alım
 *   Open Interest   : OI-fiyat çeyreği, likidasyon akışı, kalabalık taraf
 *   Volatility      : oynaklık genişlemesinin yönü
 *   Liquidity       : defterin ZAMAN içindeki değişimi, duvar çekilme/tüketilme, emilim
 *   Market Regime   : trend gücü (ADX) ya da yatay piyasada Bollinger konumu (ortalamaya dönüş)
 * Skorlar "model skoru"dur; gerçek olasılık değildir. Yeterli kayıt birikince probabilityCalibration
 * ile ölçülmüş olasılığa çevrilir.
 */
(function (root, factory) {
  const node = typeof module === 'object' && module.exports;
  const req = (n, k) => (node ? require('./' + n) : root.BFA[k]);
  const mod = factory(req('util.js', 'util'), req('orderBookAnalyzer.js', 'orderBook'), req('tradeFlowAnalyzer.js', 'tradeFlow'),
    req('liquidityAnalyzer.js', 'liquidity'), req('supportResistance.js', 'supportResistance'), req('volatilityAnalyzer.js', 'volatility'),
    req('openInterestAnalyzer.js', 'openInterest'), req('probabilityCalibration.js', 'calibration'),
    (() => { try { return node ? require('./defaultModel.js') : root.BFA.defaultModel; } catch { return null; } })());
  root.BFA = root.BFA || {};
  root.BFA.direction = mod;
  if (node) module.exports = mod;
})(typeof self !== 'undefined' ? self : globalThis, function (U, OB, TF, LQ, SR, VOL, OI, CAL, DM) {
  'use strict';

  const CATS = ['orderBook', 'aggressive', 'cvd', 'volumeMomentum', 'priceStructure', 'supportResistance', 'openInterest', 'volatility', 'liquidity', 'regime'];
  const CAT_LABELS = {
    orderBook: 'Emir defteri baskısı', aggressive: 'Agresif alım/satım', cvd: 'CVD', volumeMomentum: 'Hacim momentumu',
    priceStructure: 'Fiyat yapısı', supportResistance: 'Destek/Direnç', openInterest: 'Open Interest', volatility: 'Volatilite',
    liquidity: 'Likidite değişimi', regime: 'Piyasa rejimi',
  };
  const HORIZONS = [{ key: '30s', sec: 30, label: '30 SN' }, { key: '1m', sec: 60, label: '1 DK' }, { key: '3m', sec: 180, label: '3 DK' }, { key: '5m', sec: 300, label: '5 DK' }];

  // İlk sürüm (öncül) ağırlıklar: piyasa mikro yapısı sezgisiyle seçildi. Gerçek geçmiş veride
  // (docs/VALIDATION.md) yön isabeti %50'nin altında kaldığı için varsayılan olarak kullanılmıyor;
  // kıyas ve sıfırdan öğrenme başlangıcı olarak duruyor.
  const PRIOR_WEIGHTS = {
    '30s': { orderBook: 0.20, aggressive: 0.24, cvd: 0.08, volumeMomentum: 0.10, priceStructure: 0.06, supportResistance: 0.08, openInterest: 0.02, volatility: 0.04, liquidity: 0.14, regime: 0.04 },
    '1m': { orderBook: 0.16, aggressive: 0.18, cvd: 0.12, volumeMomentum: 0.10, priceStructure: 0.10, supportResistance: 0.10, openInterest: 0.04, volatility: 0.04, liquidity: 0.12, regime: 0.04 },
    '3m': { orderBook: 0.10, aggressive: 0.10, cvd: 0.16, volumeMomentum: 0.08, priceStructure: 0.18, supportResistance: 0.14, openInterest: 0.08, volatility: 0.04, liquidity: 0.08, regime: 0.04 },
    '5m': { orderBook: 0.08, aggressive: 0.07, cvd: 0.15, volumeMomentum: 0.07, priceStructure: 0.22, supportResistance: 0.15, openInterest: 0.10, volatility: 0.04, liquidity: 0.06, regime: 0.06 },
  };

  // Varsayılan model: gerçek geçmiş veriyle öğrenilmiş işaretli ağırlıklar + kalibrasyon (defaultModel.js).
  const DEFAULT_WEIGHTS = DM && DM.weights ? DM.weights : PRIOR_WEIGHTS;
  const DEFAULT_CALIB = {};
  if (DM && DM.calib && CAL) for (const k in DM.calib) DEFAULT_CALIB[k] = new CAL.Calibrator(DM.calib[k]);

  const DEFAULT_SETTINGS = {
    edgeMargin: 0.10,      // kalibre P(yön) - P(ters) en az bu kadar olmalı (LONG/SHORT BIAS için)
    minProb: 0.33,         // kalibre P(yön) alt sınırı
    waitThreshold: 0.12,   // |skor| bunun altındaysa: avantaj yok
    requireCostEdge: 1,    // 1: beklenen avantaj maliyeti karşılamıyorsa NO TRADE
    minConfidence: 45,
    maxSpreadBps: 10,
    costPct: 0.08,         // gidiş-dönüş tahmini maliyet (%), komisyon + kayma
  };

  const HAZARD_LABELS = {
    SUPPORT_HOLDING: 'SUPPORT HOLDING · Destek korunuyor',
    SUPPORT_WEAKENING: 'SUPPORT WEAKENING · Destek zayıflıyor',
    SUPPORT_BREAKDOWN: 'SUPPORT BREAKDOWN · Destek kırılıyor',
    POSSIBLE_FREE_FALL: 'POSSIBLE FREE FALL · Sert aşağı hareket riski',
    SHORT_SQUEEZE: 'SHORT SQUEEZE · Short sıkışması ihtimali',
    LONG_SQUEEZE: 'LONG SQUEEZE · Long sıkışması ihtimali',
    BUYER_ABSORPTION: 'BUYER ABSORPTION · Alıcılar satışları karşılıyor',
    SELLER_ABSORPTION: 'SELLER ABSORPTION · Satıcılar alışları karşılıyor',
    LIQUIDITY_TRAP: 'LIQUIDITY TRAP · Likidite tuzağı ihtimali',
    FALSE_BREAKOUT: 'FALSE BREAKOUT · Sahte kırılım ihtimali',
    MOMENTUM_REVERSAL: 'MOMENTUM REVERSAL · Momentum dönüşü',
    BREAKOUT_UP: 'UPSIDE BREAKOUT · Yukarı kırılım ihtimali',
  };

  // ------------------------------------------------------------------ özellik çıkarımı
  function extract(state, now, ctx = {}) {
    const f = { now, symbol: state.symbol };
    f.quality = state.quality(now);
    if (ctx.tracker) ctx.tracker.update(state, now);
    state.sampleDepth(now);
    f.vol = VOL.analyze(state, now);
    f.ob = OB.analyze(state, now, ctx.tracker);
    const hasTrades = state.sec.length && now - state.sec[state.sec.length - 1].t < 120e3 && !ctx.klineFlowOnly;
    f.flow = hasTrades ? TF.analyze(state, now, f.vol.ok ? f.vol.atrPct : null) : TF.fromKlines(state.k1);
    f.liq = LQ.analyze(state, now, f.ob, f.flow, f.vol);
    f.sr = SR.analyze(state, now, f.vol, f.ob, ctx.monitor);
    f.oi = OI.analyze(state, now, f.vol, f.flow);
    f.supState = SR.supportState(f.sr, f.flow, f.liq, f.vol, f.oi);
    f.price = state.lastPrice();
    f.mark = state.mark;
    f.tick = state.tick;
    return f;
  }

  // ------------------------------------------------------------------ kategoriler
  function categories(f) {
    const c = {};
    const set = (k, score, rel, note) => { c[k] = { score: U.clamp(U.isNum(score) ? score : 0, -1, 1), rel: U.clamp(rel || 0, 0, 1), note }; };
    const { ob, flow, vol, sr, oi, liq } = f;

    if (ob && ob.ok) {
      let s = ob.pressure;
      // Baskın taraftaki duvarlar fiyat yaklaşınca çekiliyorsa defter baskısına daha az güven.
      if (liq && liq.ok) { if (s > 0 && liq.spoofBid) s *= 1 - 0.6 * liq.spoofBid; if (s < 0 && liq.spoofAsk) s *= 1 - 0.6 * liq.spoofAsk; }
      set('orderBook', s, ob.full ? 0.85 : 0.5, `yakın denge ${Math.round(ob.wImb * 100)}%`);
    } else set('orderBook', 0, 0, 'defter yok');

    if (flow && flow.ok) {
      const s = 0.4 * flow.w[10 in flow.w ? 10 : 30].conf + 0.6 * flow.w[30].conf + 0.2 * (flow.large ? flow.large.ratio : 0);
      set('aggressive', s, flow.approx ? 0.45 : 1, `30 sn alım %${Math.round(flow.buyPressure)}`);
      const cv = 0.45 * U.tanh(2 * flow.cvdSlope180) + 0.35 * flow.divergence + 0.2 * U.tanh(3 * (flow.cvdAccel || 0));
      set('cvd', cv, flow.approx ? 0.4 : 1, flow.divergence ? 'CVD-fiyat uyumsuzluğu' : 'CVD eğimi');
      const vm = flow.volSpike > 1.5 ? flow.spikeDir * U.tanh((flow.volSpike - 1) / 2) : 0;
      set('volumeMomentum', vm, 0.9, `hacim x${(flow.volSpike || 1).toFixed(1)}`);
    } else { set('aggressive', 0, 0, 'işlem yok'); set('cvd', 0, 0, 'işlem yok'); set('volumeMomentum', 0, 0, 'işlem yok'); }

    if (vol && vol.ok) {
      const a = vol.atr || 1e-12, last = vol.last;
      const vw = vol.vwap ? vol.vwap.vwap : null;
      const ps = 0.25 * vol.aligned + 0.2 * U.tanh((last - vol.ema21) / a) + 0.2 * (vol.macd ? U.tanh(vol.macd.hist / (0.2 * a)) : 0) +
        0.2 * (U.isNum(vol.roc5) ? U.tanh(vol.roc5 / Math.max(vol.atrPct, 1e-6) / 2) : 0) + 0.15 * (vw ? U.tanh((last - vw) / Math.max(vol.vwap.sd || a, a)) : 0);
      set('priceStructure', ps, 1, `EMA dizilimi ${vol.aligned > 0 ? '↑' : vol.aligned < 0 ? '↓' : 'karışık'}`);
      const vx = vol.volExpansion && vol.volExpansion > 1.3 && U.isNum(vol.roc5) ? U.sign(f.flow && f.flow.ok && f.flow.pMove180Atr != null ? f.flow.pMove180Atr : vol.roc5) * U.tanh(vol.volExpansion - 1) * 0.6 : 0;
      set('volatility', vx, vol.volExpansion ? 0.6 : 0.3, `oynaklık ${vol.volLabel}`);
      let rg = 0;
      if (vol.regime.includes('TREND') && vol.adx) rg = vol.aligned * U.clamp((vol.adx.adx - 15) / 25, 0, 1);
      else if (vol.bb) rg = -U.tanh((vol.bb.pctB - 0.5) * 2) * 0.5; // yatay: banda göre ortalamaya dönüş
      set('regime', rg, 0.7, vol.regime);
    } else { set('priceStructure', 0, 0, 'mum yok'); set('volatility', 0, 0, ''); set('regime', 0, 0, ''); }

    if (sr && sr.ok) {
      let s = 0;
      const st = f.supState.state;
      const sup = sr.support, res = sr.resistance;
      if (sr.falseBreakdown) s += 0.5;
      if (sr.falseBreakout) s -= 0.5;
      if (st === 'BREAKDOWN' && !sr.falseBreakdown) s -= 0.8;
      else if (st === 'WEAKENING') s -= 0.4;
      else if (st === 'HOLDING' && sup) s += 0.4 * sup.strength / 100 + 0.1;
      if (sr.broken && sr.broken.kind === 'resistance' && !sr.falseBreakout) s += 0.6;
      else if (res && sr.distResAtr != null && sr.distResAtr < 0.7) s -= 0.3 * res.strength / 100;
      set('supportResistance', s, sup || res ? 0.9 : 0.3, st ? st : 'bölge dışı');
    } else set('supportResistance', 0, 0, '');

    if (oi && oi.ok) set('openInterest', oi.score, oi.reliability * 0.8, oi.quadrant);
    else set('openInterest', 0, 0, 'OI yok');

    if (liq && liq.ok) set('liquidity', liq.score, liq.reliability, '');
    else set('liquidity', 0, 0, '');
    return c;
  }

  // ------------------------------------------------------------------ zaman aralığı skorları
  function horizonScore(cats, w) {
    // Ağırlıklar işaretli olabilir (geçmiş veride ters çalışan kategori negatif ağırlık alır).
    let num = 0, den = 0, wsum = 0;
    const contrib = {};
    for (const k of CATS) {
      const ww = w[k] || 0;
      wsum += Math.abs(ww);
      contrib[k] = ww * cats[k].rel * cats[k].score;
      num += contrib[k];
      den += Math.abs(ww) * cats[k].rel;
    }
    const S = den > 0 ? num / den : 0;
    const coverage = wsum > 0 ? den / wsum : 0;
    let agreeW = 0, totW = 0;
    for (const k of CATS) {
      totW += Math.abs(contrib[k]);
      if (Math.sign(contrib[k]) === Math.sign(S)) agreeW += Math.abs(contrib[k]);
    }
    const agreement = totW > 0 ? agreeW / totW : 0;
    return { S, coverage, agreement, conflict: 1 - agreement, contrib };
  }

  /** Erf yaklaşıklaması (Abramowitz-Stegun). */
  function erf(x) {
    const s = Math.sign(x); x = Math.abs(x);
    const t = 1 / (1 + 0.3275911 * x);
    const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
    return s * y;
  }

  /** Yatay eşiği: beklenen hareketin yarısı (rastgele yürüyüş σ√t) ve maliyet/spread tabanı. */
  function sidewaysThreshold(atrPct, sec, spreadBps) {
    const sigma = Math.max(atrPct || 0.05, 1e-4) * Math.sqrt(sec / 60) * 0.8; // ATR ≈ 1.25σ
    return { thrPct: Math.max(0.5 * sigma, 2 * (spreadBps || 0) / 100, 0.01), sigma };
  }

  function modelScores(hs, h, f, calib) {
    const atrPct = f.vol && f.vol.ok ? f.vol.atrPct : null;
    const { thrPct, sigma } = sidewaysThreshold(atrPct, h.sec, f.ob && f.ob.ok ? f.ob.spreadBps : 0);
    if (calib && calib.ready) {
      const p = calib.predict(hs.S);
      return { up: p.up, down: p.down, side: p.side, calibrated: true, thrPct, sigma };
    }
    // Rastgele yürüyüşte |getiri| < eşik olasılığı, yatay için taban.
    let side = erf(thrPct / (sigma * Math.SQRT2));
    if (f.vol && f.vol.ok && f.vol.regime === 'RANGE') side *= 1.1;
    side = U.clamp(side * (1 + 0.4 * hs.conflict) * (1 - 0.5 * Math.min(Math.abs(hs.S) / 0.6, 1)), 0.05, 0.9);
    const pu = U.sigmoid(4 * hs.S);
    return { up: (1 - side) * pu, down: (1 - side) * (1 - pu), side, calibrated: false, thrPct, sigma };
  }

  // ------------------------------------------------------------------ tehlikeler
  function hazards(f, cats, hz) {
    const out = [];
    const add = (code, severity, evidence) => out.push({ code, label: HAZARD_LABELS[code], severity: Math.round(U.clamp(severity, 0, 1) * 100), evidence });
    const { flow, liq, vol, sr, oi, ob } = f;
    const ss = f.supState;

    if (ss.state === 'HOLDING') add('SUPPORT_HOLDING', 0.4 + 0.1 * ss.reasons.length, ss.reasons);
    if (ss.state === 'WEAKENING') add('SUPPORT_WEAKENING', 0.4 + 0.12 * ss.reasons.length, ss.reasons);
    if (ss.state === 'BREAKDOWN') add('SUPPORT_BREAKDOWN', 0.8, ss.reasons);

    // Aşağı kırılım riski bileşenleri (0..1 her biri) — POSSIBLE FREE FALL için öncelikli.
    const comp = [];
    const c = (w, x, txt) => { const v = U.clamp(x, 0, 1); comp.push({ w, v, txt }); };
    c(0.18, ss.state === 'BREAKDOWN' ? 1 : ss.state === 'WEAKENING' ? 0.5 : 0, 'destek zayıf/kırık');
    if (flow && flow.ok) {
      c(0.15, (-flow.w[30].ratio - 0.1) / 0.5, `agresif satış %${Math.round(flow.sellPressure)}`);
      c(0.10, -cats.cvd.score / 0.6, 'CVD negatif ve hızlanıyor');
      c(0.06, flow.spikeDir < 0 ? (flow.volSpike - 1.3) / 2 : 0, 'satış yönlü hacim patlaması');
    }
    if (liq && liq.ok) {
      const ch = liq.chNear20 || liq.ch20;
      c(0.12, ch && U.isNum(ch.bidPct) ? -ch.bidPct / 30 : 0, ch && U.isNum(ch.bidPct) ? `alış derinliği ${Math.round(ch.secs)} sn'de %${Math.round(ch.bidPct)}` : '');
      c(0.07, (liq.bidNearPulled > 0 ? 0.6 : 0) + (liq.spoofBid || 0) * 0.4, 'alış duvarları çekiliyor');
      c(0.05, liq.thin && liq.thin.bid ? (1 - liq.thin.bid) / 0.5 : 0, 'alış tarafı her zamankinden ince');
    }
    if (vol && vol.ok) {
      c(0.05, vol.vwap && f.price < vol.vwap.vwap ? 1 : 0, 'fiyat VWAP altında');
      c(0.07, vol.volExpansion && U.isNum(vol.roc5) && vol.roc5 < 0 ? (vol.volExpansion - 1.2) / 1.5 : 0, 'oynaklık aşağı yönde genişliyor');
    }
    if (oi && oi.ok) {
      c(0.07, oi.quadrant === 'PRICE_DOWN_OI_UP' ? 1 : 0, 'fiyat düşerken OI artıyor');
      c(0.04, oi.liqLongUsd5m > 0 ? Math.log10(1 + oi.liqLongUsd5m / 20000) / 2 : 0, 'long likidasyonları');
    }
    if (sr && sr.ok) c(0.04, (sr.lvnBelow ? 0.6 : 0) + (sr.bidBelowRatio != null && sr.bidBelowRatio < 0.5 ? 0.4 : 0), 'destek altında boşluk');
    const wsum = U.sum(comp.map((x) => x.w));
    const breakdownRisk = Math.round(100 * U.sum(comp.map((x) => x.w * x.v)) / wsum);
    const active = comp.filter((x) => x.v >= 0.5 && x.txt);
    const downMomentum = hz['30s'].S < -0.15 && hz['1m'].S < -0.1;
    if (breakdownRisk >= 60 && active.length >= 4 && downMomentum) add('POSSIBLE_FREE_FALL', breakdownRisk / 100, active.map((x) => x.txt));

    // Yukarı kırılım ihtimali (simetrik, daha sade).
    const up = [];
    const u = (w, x, txt) => up.push({ w, v: U.clamp(x, 0, 1), txt });
    if (flow && flow.ok) { u(0.25, (flow.w[30].ratio - 0.1) / 0.5, `agresif alış %${Math.round(flow.buyPressure)}`); u(0.15, cats.cvd.score / 0.6, 'CVD pozitif'); }
    if (liq && liq.ok) { const ch = liq.chNear20 || liq.ch20; u(0.2, ch && U.isNum(ch.askPct) ? -ch.askPct / 30 : 0, 'satış emirleri eriyor'); u(0.1, liq.askConsumedUsd > 0 ? 0.7 : 0, 'satış duvarları tüketiliyor'); }
    if (sr && sr.ok) u(0.15, sr.resistance && sr.distResAtr != null && sr.distResAtr < 0.8 ? 1 : 0, 'dirence yakın');
    if (oi && oi.ok) u(0.15, oi.quadrant === 'PRICE_UP_OI_UP' ? 1 : oi.shortSqueeze, 'OI/sıkışma destekliyor');
    const breakoutChance = Math.round(100 * U.sum(up.map((x) => x.w * x.v)) / U.sum(up.map((x) => x.w)));
    if (breakoutChance >= 60 && hz['30s'].S > 0.15) add('BREAKOUT_UP', breakoutChance / 100, up.filter((x) => x.v >= 0.5).map((x) => x.txt));
    if (sr && sr.broken && sr.broken.kind === 'resistance' && !sr.falseBreakout) add('BREAKOUT_UP', 0.7, ['direnç üstüne çıkıldı']);

    if (oi && oi.ok && oi.shortSqueeze >= 0.6) add('SHORT_SQUEEZE', oi.shortSqueeze, [`funding %${U.isNum(oi.fundingPct) ? oi.fundingPct.toFixed(4) : '—'}`, `short likidasyon ${U.fmtUsd(oi.liqShortUsd5m)}`, oi.quadText]);
    if (oi && oi.ok && oi.longSqueeze >= 0.6) add('LONG_SQUEEZE', oi.longSqueeze, [`funding %${U.isNum(oi.fundingPct) ? oi.fundingPct.toFixed(4) : '—'}`, `long likidasyon ${U.fmtUsd(oi.liqLongUsd5m)}`, oi.quadText]);
    if (liq && liq.absorbBuy >= 0.5) add('BUYER_ABSORPTION', liq.absorbBuy, ['agresif satışa rağmen fiyat düşmüyor', 'yakın alış likiditesi korunuyor']);
    if (liq && liq.absorbSell >= 0.5) add('SELLER_ABSORPTION', liq.absorbSell, ['agresif alışa rağmen fiyat yükselmiyor', 'yakın satış likiditesi korunuyor']);
    if (sr && (sr.falseBreakdown || sr.falseBreakout)) {
      const ev = sr.falseBreakdown ? 'destek altına sarkıp geri alındı (aşağı sahte kırılım)' : 'direnç üstüne çıkıp geri düştü (yukarı sahte kırılım)';
      add('FALSE_BREAKOUT', 0.6, [ev]);
      if (flow && flow.ok && flow.volSpike > 1.5) add('LIQUIDITY_TRAP', 0.55, [ev, `kırılım anında hacim x${flow.volSpike.toFixed(1)}: stoplar tetiklenip geri dönülmüş olabilir`]);
    }
    if (liq && ((liq.spoofBid || 0) > 0.5 || (liq.spoofAsk || 0) > 0.5)) {
      add('LIQUIDITY_TRAP', Math.max(liq.spoofBid || 0, liq.spoofAsk || 0) * 0.7, [`fiyat yaklaşınca çekilen büyük ${liq.spoofBid > liq.spoofAsk ? 'alış' : 'satış'} emirleri (spoofing ŞÜPHESİ, kesin değil)`]);
    }
    // Momentum dönüşü: kısa vade orta vadeye ters ve CVD kısa vadeyle aynı yönde dönüyor.
    const s30 = hz['30s'].S, s5 = hz['5m'].S;
    if (Math.sign(s30) !== Math.sign(s5) && Math.abs(s30) > 0.25 && Math.abs(s5) > 0.15 && flow && flow.ok && Math.sign(flow.cvdAccel) === Math.sign(s30)) {
      const ev = [`30 sn eğilim ${s30 > 0 ? 'yukarı' : 'aşağı'}, 5 dk eğilim ${s5 > 0 ? 'yukarı' : 'aşağı'}`, 'CVD kısa vadede dönüyor'];
      if (vol && vol.ok && vol.rsi != null && ((s30 > 0 && vol.rsi < 35) || (s30 < 0 && vol.rsi > 65))) ev.push(`RSI ${Math.round(vol.rsi)}`);
      add('MOMENTUM_REVERSAL', Math.min(Math.abs(s30), 1), ev);
    }
    // Aynı koddan birden fazla varsa en güçlüsünü tut.
    const best = {};
    for (const h of out) if (!best[h.code] || best[h.code].severity < h.severity) best[h.code] = h;
    return { list: Object.values(best).sort((a, b) => b.severity - a.severity), breakdownRisk, breakdownComponents: comp, breakoutChance };
  }

  /** Büyük oyuncuların tarafı: büyük işlemler (gerçekleşmiş) + büyük duvarlar (bekleyen, daha az güvenilir). */
  function bigPlayers(f) {
    const fl = f.flow, ob = f.ob;
    let s = 0, w = 0;
    const ev = [];
    if (fl && fl.ok && fl.large && (fl.large.buyUsd + fl.large.sellUsd) > 0) {
      s += 0.7 * fl.large.ratio; w += 0.7;
      ev.push(`büyük işlemler (60 sn): alış ${U.fmtUsd(fl.large.buyUsd)} / satış ${U.fmtUsd(fl.large.sellUsd)}`);
    }
    if (ob && ob.ok && ob.walls) {
      const b = U.sum(ob.walls.bid.map((x) => x.usd)), a = U.sum(ob.walls.ask.map((x) => x.usd));
      if (a + b > 0) { s += 0.3 * (b - a) / (a + b); w += 0.3; ev.push(`büyük bekleyen emirler: alış ${U.fmtUsd(b)} / satış ${U.fmtUsd(a)}`); }
    }
    const v = w ? s / w : 0;
    return { score: v, side: v > 0.2 ? 'ALIŞ' : v < -0.2 ? 'SATIŞ' : 'DENGELİ', evidence: ev };
  }

  // ------------------------------------------------------------------ karar
  function verdict(f, hz, hzd, settings) {
    const s = Object.assign({}, DEFAULT_SETTINGS, settings || {});
    const reasons = [];
    if (f.quality.level === 'stale') return { decision: 'BELİRSİZ', reasons: ['Veri eski/eksik: ' + f.quality.issues.map((x) => x.msg).join(', ')] };
    const cov = (hz['1m'].coverage + hz['3m'].coverage) / 2;
    if (cov < 0.5) return { decision: 'BELİRSİZ', reasons: [`Kategorilerin yalnızca %${Math.round(cov * 100)}'i için veri var`] };
    if (f.ob && f.ob.ok && f.ob.spreadBps > s.maxSpreadBps) return { decision: 'NO TRADE', reasons: [`Spread çok geniş (${f.ob.spreadBps.toFixed(1)} bps)`] };
    const atrPct = f.vol && f.vol.ok ? f.vol.atrPct : null;
    if (atrPct != null && atrPct * Math.sqrt(5) * 0.8 < s.costPct) return { decision: 'NO TRADE', reasons: [`5 dk beklenen hareket (~%${(atrPct * Math.sqrt(5) * 0.8).toFixed(3)}) maliyetin (%${s.costPct}) altında`] };

    const Sx = 0.5 * hz['1m'].S + 0.5 * hz['3m'].S;
    const conf = Math.round((hz['1m'].confidence + hz['3m'].confidence) / 2);
    const s30 = hz['30s'].S, s5 = hz['5m'].S;
    const codes = new Set(hzd.list.map((x) => x.code));
    if (Math.sign(s30) !== Math.sign(s5) && Math.abs(s30) > 0.25 && Math.abs(s5) > 0.25) return { decision: 'WAIT', reasons: ['Kısa (30 sn) ve orta (5 dk) vade çelişiyor'], Sx, conf };
    const calibrated = hz['1m'].calibrated && hz['3m'].calibrated;
    if (!calibrated) {
      // Ölçülmüş olasılık yokken yön kararı verilmez: en fazla WAIT.
      if (Math.abs(Sx) >= s.waitThreshold) return { decision: 'WAIT', reasons: [`Eğilim ${Sx > 0 ? 'yukarı' : 'aşağı'} ama model kalibre değil (doğrulanmamış skor)`], Sx, conf };
      return { decision: 'NO TRADE', reasons: ['Belirgin eğilim yok'], Sx, conf };
    }
    const pUp = (hz['1m'].up + hz['3m'].up) / 2, pDown = (hz['1m'].down + hz['3m'].down) / 2;
    const edge = pUp - pDown;
    let side = edge >= s.edgeMargin && pUp >= s.minProb ? 'LONG BIAS' : -edge >= s.edgeMargin && pDown >= s.minProb ? 'SHORT BIAS' : null;
    if (side === 'LONG BIAS' && (codes.has('POSSIBLE_FREE_FALL') || codes.has('LONG_SQUEEZE'))) { reasons.push('Aşağı yönlü tehlike aktif, long engellendi'); side = null; }
    if (side === 'SHORT BIAS' && codes.has('SHORT_SQUEEZE')) { reasons.push('Short sıkışması aktif, short engellendi'); side = null; }
    if (side && conf < s.minConfidence) { reasons.push(`Güven ${conf} < ${s.minConfidence}`); side = null; }
    if (side && s.requireCostEdge) {
      // Beklenen yönlü getiri ≈ (P(yön) - P(ters)) × ortalama |hareket| (σ·√(2/π)), 3 dk ufku.
      const expEdge = Math.abs(edge) * hz['3m'].sigma * 0.8;
      if (expEdge < s.costPct) { reasons.push(`Beklenen avantaj ~%${expEdge.toFixed(3)} < maliyet %${s.costPct}`); side = null; }
    }
    if (side) {
      reasons.push(`Kalibre olasılık (1-3 dk): yukarı %${Math.round(pUp * 100)}, aşağı %${Math.round(pDown * 100)}`);
      if (side === 'SHORT BIAS' && codes.has('POSSIBLE_FREE_FALL')) reasons.push('Sert hareket: kayma (slippage) riski yüksek');
      return { decision: side, reasons, Sx, conf, pUp, pDown };
    }
    if (Math.abs(edge) >= s.edgeMargin / 2) { reasons.unshift(`Eğilim ${edge > 0 ? 'yukarı' : 'aşağı'} (yukarı %${Math.round(pUp * 100)} / aşağı %${Math.round(pDown * 100)}) ama yeterli değil`); return { decision: 'WAIT', reasons, Sx, conf, pUp, pDown }; }
    reasons.push(`Ölçülmüş avantaj yok (yukarı %${Math.round(pUp * 100)} / aşağı %${Math.round(pDown * 100)})`);
    return { decision: 'NO TRADE', reasons, Sx, conf, pUp, pDown };
  }

  // ------------------------------------------------------------------ açıklama metni
  function narrative(f, hz, hzd, v, big) {
    const dec = f.tick ? U.decimals(f.tick) : undefined;
    const P = (x) => U.fmtPrice(x, dec);
    const parts = [];
    const sr = f.sr, ss = f.supState, flow = f.flow, liq = f.liq, oi = f.oi;
    if (sr && sr.ok && sr.support) {
      const d = sr.distSupAtr;
      if (ss.state === 'BREAKDOWN') parts.push(`Fiyat ${P(sr.broken ? sr.broken.center : sr.support.center)} desteğinin altına indi.`);
      else if (d != null && d <= 1) parts.push(`Fiyat ${P(sr.support.lo)}–${P(sr.support.hi)} destek bölgesine yakın (güç ${sr.support.strength}/100${sr.supTests ? `, ${sr.supTests}. test` : ''}).`);
      else parts.push(`En yakın destek ${P(sr.support.center)}, direnç ${sr.resistance ? P(sr.resistance.center) : '—'}.`);
    }
    const ch = liq && liq.ok ? (liq.chNear20 || liq.ch20) : null;
    if (ch && U.isNum(ch.bidPct) && Math.abs(ch.bidPct) >= 10) parts.push(`Alış emirleri son ${Math.round(ch.secs)} saniyede %${Math.abs(Math.round(ch.bidPct))} ${ch.bidPct < 0 ? 'azaldı' : 'arttı'}.`);
    if (ch && U.isNum(ch.askPct) && Math.abs(ch.askPct) >= 10) parts.push(`Satış emirleri son ${Math.round(ch.secs)} saniyede %${Math.abs(Math.round(ch.askPct))} ${ch.askPct < 0 ? 'azaldı' : 'arttı'}.`);
    if (flow && flow.ok) {
      const cv = flow.cvdSign > 0 ? 'pozitif' : flow.cvdSign < 0 ? 'negatif' : 'nötr';
      const agg = flow.w[30].ratio < -0.2 ? 've agresif satış hacmi baskın' : flow.w[30].ratio > 0.2 ? 've agresif alışlar baskın' : 've agresif akış dengeli';
      parts.push(`CVD ${cv} ${agg} (30 sn alım %${Math.round(flow.buyPressure)}).`);
      if (flow.divergence < -0.3) parts.push('Fiyat yükselirken CVD düşüyor: yükseliş agresif alımla desteklenmiyor.');
      if (flow.divergence > 0.3) parts.push('Fiyat düşerken CVD yükseliyor: satışlar karşılanıyor olabilir.');
      if (f.ob && f.ob.ok && f.ob.pressure > 0.2 && flow.w[30].ratio < -0.2) parts.push('Çelişki: defter alıcı ağırlıklı görünse de gerçekleşen işlemlerde satıcılar baskın.');
      if (f.ob && f.ob.ok && f.ob.pressure < -0.2 && flow.w[30].ratio > 0.2) parts.push('Çelişki: defter satıcı ağırlıklı görünse de gerçekleşen işlemlerde alıcılar baskın.');
    }
    for (const h of hzd.list.slice(0, 3)) {
      if (h.code === 'SUPPORT_WEAKENING') parts.push('Mevcut destek zayıflıyor.');
      else if (h.code === 'SUPPORT_HOLDING') parts.push('Destek şimdilik korunuyor.');
      else if (h.code === 'POSSIBLE_FREE_FALL') parts.push(`Aşağı yönlü kırılım riski yüksek (${hzd.breakdownRisk}/100). Destek altında kalıcılık oluşursa düşüş hızlanabilir.`);
      else if (h.code === 'BUYER_ABSORPTION') parts.push('Agresif satışlar karşılanıyor; destekten tepki ihtimali güçleniyor.');
      else if (h.code === 'SELLER_ABSORPTION') parts.push('Agresif alışlar satıcılar tarafından karşılanıyor; yukarı hareket zorlanıyor.');
      else if (h.code === 'FALSE_BREAKOUT') parts.push('Son kırılım geri alındı (sahte kırılım ihtimali).');
      else if (h.code === 'SHORT_SQUEEZE') parts.push('Short sıkışması ihtimali var.');
      else if (h.code === 'LONG_SQUEEZE') parts.push('Long sıkışması ihtimali var.');
      else if (h.code === 'BREAKOUT_UP') parts.push('Yukarı kırılım ihtimali artıyor ancak kalıcılık henüz doğrulanmadı.');
    }
    if (oi && oi.ok && oi.quadrant !== 'FLAT') parts.push(oi.quadText + '.');
    if (big.side !== 'DENGELİ') parts.push(`Büyük oyuncu baskısı ${big.side === 'ALIŞ' ? 'alış' : 'satış'} tarafında.`);
    if (v.decision === 'WAIT' || v.decision === 'NO TRADE' || v.decision === 'BELİRSİZ') parts.push(`Karar: ${v.decision} — ${v.reasons.join('; ')}.`);
    return parts.join(' ');
  }

  // ------------------------------------------------------------------ ana giriş
  /**
   * ctx: {tracker, monitor, weights, calib: {'30s': calibrator,...}, settings, klineFlowOnly}
   */
  function analyze(state, now, ctx = {}) {
    const f = extract(state, now, ctx);
    if (!f.vol.ok) return { ready: false, why: f.vol.why, quality: f.quality, price: f.price, ts: now };
    const cats = categories(f);
    // Özel ağırlık verildiyse yalnızca onunla birlikte verilen kalibrasyon geçerlidir.
    const weights = ctx.weights || DEFAULT_WEIGHTS;
    const calib = ctx.calib || (ctx.weights ? null : (ctx.useDefaultModel === false ? null : DEFAULT_CALIB));
    const hz = {};
    const qf = f.quality.level === 'ok' ? 1 : f.quality.level === 'degraded' ? 0.8 : 0.4;
    for (const h of HORIZONS) {
      const hs = horizonScore(cats, weights[h.key] || DEFAULT_WEIGHTS[h.key]);
      const p = modelScores(hs, h, f, calib && calib[h.key]);
      let confidence, dir;
      if (p.calibrated) {
        const e = p.up - p.down;
        confidence = Math.round(100 * U.clamp(Math.abs(e) / 0.3, 0, 1) * (0.5 + 0.5 * hs.agreement) * hs.coverage * qf);
        dir = e >= 0.05 ? 'UP' : e <= -0.05 ? 'DOWN' : 'SIDEWAYS';
      } else {
        confidence = Math.round(100 * U.clamp(Math.abs(hs.S) / 0.5, 0, 1) * (0.4 + 0.6 * hs.agreement) * hs.coverage * qf);
        dir = Math.max(p.up, p.down, p.side) === p.side || Math.abs(hs.S) < 0.08 ? 'SIDEWAYS' : p.up > p.down ? 'UP' : 'DOWN';
      }
      hz[h.key] = { ...hs, ...p, confidence, dir, sec: h.sec, label: h.label };
    }
    const hzd = hazards(f, cats, hz);
    const big = bigPlayers(f);
    const v = verdict(f, hz, hzd, ctx.settings);
    const overall = 0.25 * hz['30s'].S + 0.25 * hz['1m'].S + 0.25 * hz['3m'].S + 0.25 * hz['5m'].S;
    // Genel kısa vade yönü ufuk yönlerinden türetilir (ufuklarla çelişmesin): en az 2 ufuk aynı yönde ve hiçbiri ters değilse.
    const nUp = HORIZONS.filter((h) => hz[h.key].dir === 'UP').length, nDn = HORIZONS.filter((h) => hz[h.key].dir === 'DOWN').length;
    const overallDir = nUp >= 2 && !nDn ? 'UP' : nDn >= 2 && !nUp ? 'DOWN' : 'SIDEWAYS';
    const res = {
      ready: true, ts: now, symbol: state.symbol, price: f.price, mark: f.mark, quality: f.quality,
      cats, horizons: hz, hazards: hzd.list, breakdownRisk: hzd.breakdownRisk, breakdownComponents: hzd.breakdownComponents,
      breakoutChance: hzd.breakoutChance, bigPlayers: big, verdict: v, features: f,
      overallDir, overallScore: overall,
      supportStrength: f.sr.ok && f.sr.support ? f.sr.support.strength : null,
    };
    res.text = narrative(f, hz, hzd, v, big);
    return res;
  }

  return { analyze, extract, categories, horizonScore, modelScores, hazards, verdict, bigPlayers, sidewaysThreshold, erf, CATS, CAT_LABELS, HORIZONS, DEFAULT_WEIGHTS, PRIOR_WEIGHTS, DEFAULT_CALIB, DEFAULT_SETTINGS, HAZARD_LABELS, defaultModel: DM };
});
