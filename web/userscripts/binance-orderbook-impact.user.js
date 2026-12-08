// ==UserScript==
// @name         Binance Emir Defteri Etki Modeli
// @namespace    binancedata.orderbook-impact
// @version      1.0.0
// @description  Emir defterindeki alış/satış duvarlarını ve geçmiş mumları kullanarak "bu emirler gerçekleşirse fiyat ne kadar oynar?" sorusunu modeller; 1/5/10/30 dk tahminlerini kaydeder, gerçekleşip gerçekleşmediğini nedenleriyle yazar ve kopyalanabilir bir hata günlüğü tutar. Yalnızca analiz; emir göndermez, sayfada tıklama yapmaz.
// @match        https://www.binance.com/*
// @match        https://*.binance.com/*
// @noframes
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addStyle
// @grant        GM_setClipboard
// @connect      api.binance.com
// @connect      data-api.binance.vision
// @connect      fapi.binance.com
// @run-at       document-idle
// ==/UserScript==

/* =====================================================================================
 *  MODELLEME MOTORU (saf fonksiyonlar, tarayıcı ve Node'da aynı çalışır; testler:
 *  node --test tests/test_obi.js)
 *
 *  Fikir:
 *   1) Defter etkisi: piyasa emri defteri kademe kademe yer. X tutarlık alım hangi fiyata
 *      kadar çıkarır, bir duvara ulaşmak / duvarı yemek için ne kadar alım gerekir?
 *   2) Öğrenilen etki katsayısı (λ): son ~16 saatin 1 dk mumlarında "net agresif alım
 *      (taker alım - taker satım)" ile fiyat değişimi arasındaki ilişki. Defter görünen
 *      etkiyi, λ gerçekte olan etkiyi söyler; ikisinin oranı defterin ne kadar hızlı
 *      yenilendiğini gösterir.
 *   3) Tahmin = akış etkisi (son akış × akış kalıcılığı × λ) + defter dengesi + trend;
 *      yol üstündeki bir duvarı yemeye beklenen akış yetmiyorsa hedef duvarda kesilir.
 *      Aralık = 1 dk volatilite × √dakika.
 *   4) Değerlendirme: vade dolunca gerçek fiyat, tepe/dip, gerçek akış, duvar olayları
 *      (çekildi / yendi / iceberg), BTC ve volatilite ile karşılaştırılır; nedenler yazılır
 *      ve katsayılar yavaşça güncellenir (öğrenme).
 * ===================================================================================== */
const OBI = (() => {
  'use strict';
  const VERSION = '1.0.0';
  const HORIZONS = [1, 5, 10, 30];
  const EVERY_MIN = { 1: 1, 5: 2, 10: 3, 30: 10 }; // her ufuk için yeni tahmin aralığı (dk)
  const DEFAULT_CALIB = { lambdaMult: 1, flowMult: 1, volMult: 1, imbCoef: 0.15, trendCoef: 0.3, n: 0 };
  const STABLE = ['USDT', 'USDC', 'FDUSD', 'BUSD', 'TUSD', 'USD', 'DAI', 'USD1', 'USDP'];
  const REASON_LABELS = {
    AKIS_TERS: 'Akış ters döndü', AKIS_BUYUKLUK: 'Akış büyüklüğü yanlış', ASIRI_TEPKI: 'Fiyat akışa aşırı tepki verdi',
    EMILDI: 'Akış emildi (iceberg/yenilenen emir)', DUVAR_CEKILDI: 'Duvar çekildi (spoof?)', DUVAR_YENDI: 'Duvar yendi',
    ICEBERG: 'Iceberg / gizli emir', YENI_DUVAR: 'Yeni duvar belirdi', DUVAR_ASILDI: 'Beklenen duvar tutmadı',
    BTC: 'BTC hareketi', VOLATILITE: 'Volatilite patlaması', FITIL: 'Hedefe değip döndü (fitil)',
    VERI_KESINTISI: 'Veri kesintisi', YAKLASIK: 'Yaklaşık sonuç (sayfa kapalıydı)', GURULTU: 'Normal dalgalanma (zayıf sinyal)',
    ACIKLANAMADI: 'Açıklanamayan büyük hareket'
  };

  /* ---------- yardımcılar ---------- */
  const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
  const sum = a => a.reduce((s, x) => s + x, 0);
  const mean = a => (a.length ? sum(a) / a.length : 0);
  const sign = x => (x > 0) - (x < 0);
  function std(a) {
    if (a.length < 2) return 0;
    const m = mean(a);
    return Math.sqrt(sum(a.map(x => (x - m) ** 2)) / (a.length - 1));
  }
  function quantile(a, q) {
    if (!a.length) return NaN;
    const s = [...a].sort((x, y) => x - y), pos = (s.length - 1) * q, lo = Math.floor(pos), hi = Math.min(lo + 1, s.length - 1);
    return s[lo] + (s[hi] - s[lo]) * (pos - lo);
  }
  function Phi(x) {
    const t = 1 / (1 + 0.2316419 * Math.abs(x)), d = 0.3989423 * Math.exp(-x * x / 2);
    const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
    return x > 0 ? 1 - p : p;
  }
  function compact(x) {
    if (!isFinite(x)) return '-';
    const a = Math.abs(x);
    return a >= 1e9 ? (x / 1e9).toFixed(2) + 'B' : a >= 1e6 ? (x / 1e6).toFixed(2) + 'M' : a >= 1e3 ? (x / 1e3).toFixed(1) + 'K' : x.toFixed(a >= 100 ? 0 : 2);
  }
  /** Tutar: stabil kotalarda $; TRY gibi kotalarda "1.2M TRY (~$35K)". sign: başa + koy. */
  function money(x, quote, usd, withSign) {
    if (!isFinite(x)) return '-';
    const s = x < 0 ? '−' : withSign && x > 0 ? '+' : '', a = Math.abs(x);
    if (!quote || STABLE.includes(quote)) return s + '$' + compact(a);
    return s + compact(a) + ' ' + quote + (isFinite(usd) && usd > 0 ? ' (~$' + compact(a * usd) + ')' : '');
  }
  const pct = (x, d = 2) => (isFinite(x) ? (x >= 0 ? '+' : '−') + Math.abs(x).toFixed(d) + '%' : '-');
  const price = (x, dec) => (isFinite(x) ? x.toFixed(dec) : '-');
  const decimalsOf = tick => (tick > 0 ? clamp(Math.ceil(-Math.log10(tick) - 1e-9), 0, 10) : 4);
  const timeStr = t => new Date(t).toLocaleTimeString('tr-TR', { hour12: false });

  /* ---------- 1) defter etkisi ---------- */
  // levels: [[fiyat, miktar], ...] en iyi fiyattan başlayarak (satışlar artan, alışlar azalan)
  /** notional (kota cinsinden) tutarlık piyasa emri defteri yerse ne olur? */
  function marketImpact(levels, notional) {
    let rem = notional, qty = 0, cost = 0, i = 0, last = NaN, partial = false;
    while (i < levels.length && rem > 1e-12) {
      const p = levels[i][0], q = levels[i][1], n = p * q;
      last = p;
      if (n > rem + 1e-9) { qty += rem / p; cost += rem; rem = 0; partial = true; break; }
      qty += q; cost += n; rem -= n; i++;
    }
    const nextBest = partial ? last : (i < levels.length ? levels[i][0] : NaN);
    return { last, nextBest, vwap: qty ? cost / qty : NaN, filled: cost, exhausted: rem > 1e-9, consumed: i };
  }
  /** Bir fiyata ulaşmak (reach) ve o fiyattaki emirleri de yemek (eat) için gereken tutar. */
  function notionalTo(levels, target, isAsk) {
    const eps = Math.abs(target) * 1e-9;
    let reach = 0, eat = 0;
    for (const [p, q] of levels) {
      if (isAsk ? p > target + eps : p < target - eps) break;
      const n = p * q;
      eat += n;
      if (isAsk ? p < target - eps : p > target + eps) reach += n;
    }
    return { reach, eat };
  }
  /** Fiyatın ±pct% içindeki toplam emir tutarı = fiyatı o kadar itmek için gereken yaklaşık alım/satım. */
  function bandNotional(levels, mid, pctBand, isAsk) {
    const lim = mid * (1 + (isAsk ? 1 : -1) * pctBand / 100);
    let s = 0;
    for (const [p, q] of levels) { if (isAsk ? p > lim : p < lim) break; s += p * q; }
    return s;
  }
  /** ±pct% bandında alıcı-satıcı dengesi: -1 hepsi satış, +1 hepsi alış. */
  function imbalance(bids, asks, mid, pctBand = 0.5) {
    const b = bandNotional(bids, mid, pctBand, false), a = bandNotional(asks, mid, pctBand, true);
    return b + a > 0 ? (b - a) / (b + a) : 0;
  }
  /** Ardışık kademeleri `step` genişliğinde kovalarda birleştirir (çok küçük tick'li coinlerde duvarlar dağılmasın). */
  function groupLevels(levels, step, isAsk) {
    const out = [];
    let cur = null;
    for (const [p, q] of levels) {
      const key = isAsk ? Math.ceil(p / step - 1e-9) : Math.floor(p / step + 1e-9);
      if (!cur || cur.key !== key) {
        cur = { key, lo: p, hi: p, qty: 0, notional: 0, price: p, best: -1 };
        out.push(cur);
      }
      const n = p * q;
      cur.qty += q; cur.notional += n; cur.lo = Math.min(cur.lo, p); cur.hi = Math.max(cur.hi, p);
      if (n > cur.best) { cur.best = n; cur.price = p; }
    }
    out.forEach(g => {
      g.edge = isAsk ? g.hi : g.lo;
      g.bLo = isAsk ? (g.key - 1) * step : g.key * step;
      g.bHi = isAsk ? g.key * step : (g.key + 1) * step;
      delete g.best;
    });
    return out;
  }
  /**
   * Duvar: fiyata en yakın `refN` kademenin medyanından `mult` kat büyük ve en az minNotional olan kova.
   * Referans en yakın kademelerden alınır: uzaktaki toz emirler medyanı düşürüp piyasa yapıcının sıradan
   * kademelerini "duvar" gibi göstermesin.
   */
  function findWalls(groups, mid, o = {}) {
    const maxDist = o.maxDistPct ?? 3, mult = o.mult ?? 4;
    const near = groups.filter(g => Math.abs(g.price / mid - 1) * 100 <= maxDist);
    const ref = near.slice(0, o.refN ?? 20).map(g => g.notional);
    const med = Math.max(quantile(ref, 0.5) || 0, quantile(near.map(g => g.notional), 0.5) || 0);
    const thr = Math.max(o.minNotional || 0, mult * med);
    return near.filter(g => g.notional >= thr).slice(0, o.top ?? 5)
      .map(g => ({ ...g, distPct: (g.price / mid - 1) * 100, xMedian: med ? g.notional / med : null }));
  }
  /** Her duvar için senaryo: ulaşmak, yemek için gereken tutar ve yenirse fiyatın gideceği yer. */
  function scenarios(levels, mid, walls, isAsk) {
    return walls.map(w => {
      const reach = notionalTo(levels, isAsk ? w.lo : w.hi, isAsk).reach;
      const eat = notionalTo(levels, w.edge, isAsk).eat;
      const after = levels.find(([p]) => (isAsk ? p > w.edge : p < w.edge));
      const afterPrice = after ? after[0] : NaN;
      return { ...w, side: isAsk ? 'SAT' : 'AL', reach, eat, afterPrice, afterPct: (afterPrice / mid - 1) * 100 };
    });
  }

  /* ---------- 2) öğrenilen etki katsayısı ---------- */
  function winsor(a, q = 0.01) {
    const lo = quantile(a, q), hi = quantile(a, 1 - q);
    return a.map(x => clamp(x, lo, hi));
  }
  function corr(x, y) {
    const n = Math.min(x.length, y.length);
    if (n < 5) return 0;
    const mx = mean(x.slice(0, n)), my = mean(y.slice(0, n));
    let a = 0, b = 0, c = 0;
    for (let i = 0; i < n; i++) { a += (x[i] - mx) * (y[i] - my); b += (x[i] - mx) ** 2; c += (y[i] - my) ** 2; }
    return b && c ? a / Math.sqrt(b * c) : 0;
  }
  const impactOf = (model, lam, flow) => (model === 'sqrt' ? lam * sign(flow) * Math.sqrt(Math.abs(flow)) : lam * flow);
  /**
   * kl: kapanmış 1 dk mumlar [{o, c, qv (kota hacmi), tbq (taker alış kota hacmi)}].
   * Net akış = 2·tbq − qv. Getiri (%) = (c/o − 1)·100. Orijinden geçen doğrusal ve karekök
   * modellerden R²'si yüksek olan seçilir (büyük emirlerin etkisi genelde karekök gibi büyür).
   */
  function fitImpact(kl) {
    const x0 = [], y0 = [];
    for (const k of kl) {
      if (!(k.o > 0) || !(k.qv > 0)) continue;
      x0.push(2 * k.tbq - k.qv);
      y0.push((k.c / k.o - 1) * 100);
    }
    if (x0.length < 30) return null;
    const x = winsor(x0), y = winsor(y0), my = mean(y);
    const sst = sum(y.map(v => (v - my) ** 2)) || 1e-12;
    const fit = xs => {
      const sxx = sum(xs.map(v => v * v)), sxy = sum(xs.map((v, i) => v * y[i]));
      const lam = sxx ? sxy / sxx : 0;
      return { lam, r2: 1 - sum(xs.map((v, i) => (y[i] - lam * v) ** 2)) / sst };
    };
    const lin = fit(x), sq = fit(x.map(v => sign(v) * Math.sqrt(Math.abs(v))));
    const best = sq.r2 > lin.r2 ? { model: 'sqrt', ...sq } : { model: 'lin', ...lin };
    return {
      ...best, lamLin: lin.lam, lamSqrt: sq.lam, r2Lin: lin.r2, r2Sqrt: sq.r2, n: x.length,
      rho: corr(x0.slice(0, -1), x0.slice(1)), sigma1m: std(y0), medAbsFlow: quantile(x0.map(Math.abs), 0.5)
    };
  }
  /** Son n dakikanın ortalama 1 dk getirisi (%). */
  function trendOf(kl, n = 15) {
    const s = kl.slice(-n).filter(k => k.o > 0);
    return s.length ? mean(s.map(k => (k.c / k.o - 1) * 100)) : 0;
  }
  /** Şu anki dakikalık net akışın önümüzdeki h dakikaya yansıması (akış kalıcılığı ρ ile söner). */
  function projectFlow(fNow, rho, h) {
    const r = clamp(isFinite(rho) ? rho : 0, -0.3, 0.85), per = [];
    let f = fNow;
    for (let k = 0; k < h; k++) { f *= r; per.push(f); }
    return per;
  }

  /* ---------- 3) tahmin ---------- */
  /**
   * inp: { mid, fit, flowNow (son 1 dk net akış, kota), imb (-1..1), trend (%/dk), tick,
   *        askWalls, bidWalls (scenarios çıktısı, yakından uzağa) }
   */
  function predict(inp, h, calib) {
    const c = { ...DEFAULT_CALIB, ...(calib || {}) }, fit = inp.fit, mid = inp.mid, tick = inp.tick || 0;
    const lamEff = fit.lam * c.lambdaMult;
    const perRaw = projectFlow(inp.flowNow || 0, fit.rho, h), per = perRaw.map(f => f * c.flowMult);
    const flowExp = sum(per), flowRawExp = sum(perRaw);
    const flowImp = sum(per.map(f => impactOf(fit.model, lamEff, f)));
    const rawSigma = fit.sigma1m * Math.sqrt(h), sigma = Math.max(rawSigma * c.volMult, 1e-6);
    const imbTerm = c.imbCoef * (inp.imb || 0) * fit.sigma1m * Math.sqrt(Math.min(h, 5));
    const trendTerm = clamp(c.trendCoef * (inp.trend || 0) * h, -0.5 * sigma, 0.5 * sigma); // momentum zayıf kanıtlı: en fazla yarım σ
    let exp = flowImp + imbTerm + trendTerm, capped = null;
    const target = mid * (1 + exp / 100);
    if (exp > 0) {
      for (const w of inp.askWalls || []) {
        if (w.lo > target) break;
        const buy = Math.max(0, flowExp);
        if (buy < w.eat) {
          exp = Math.max(0, Math.min(exp, ((w.lo - tick) / mid - 1) * 100));
          capped = { side: 'SAT', price: w.price, notional: w.notional, need: w.eat, flow: buy };
          break;
        }
      }
    } else if (exp < 0) {
      for (const w of inp.bidWalls || []) {
        if (w.hi < target) break;
        const sell = Math.max(0, -flowExp);
        if (sell < w.eat) {
          exp = Math.min(0, Math.max(exp, ((w.hi + tick) / mid - 1) * 100));
          capped = { side: 'AL', price: w.price, notional: w.notional, need: w.eat, flow: sell };
          break;
        }
      }
    }
    const band = 0.25 * sigma;
    return {
      h, exp, lo: exp - sigma, hi: exp + sigma, sigma, rawSigma, band,
      dir: exp > band ? 'YUKARI' : exp < -band ? 'AŞAĞI' : 'YATAY', pUp: Phi(exp / sigma),
      flowExp, flowRawExp, flowImp, imbTerm, trendTerm, capped, model: fit.model, lam: fit.lam, lamEff,
      calibUsed: { lambdaMult: c.lambdaMult, flowMult: c.flowMult, volMult: c.volMult, imbCoef: c.imbCoef, trendCoef: c.trendCoef }
    };
  }

  /* ---------- 4) değerlendirme ---------- */
  /**
   * out: { pEnd, hi, lo (fiyat), flowReal (kota, null = bilinmiyor), btcPct, wallEvents:
   *        [{kind: pulled|eaten|iceberg|appeared, side, price, notional, distPct}], gapSec, approx }
   */
  function evaluate(pred, out) {
    const p0 = pred.p0, d = pred.dec ?? 4;
    const M = x => money(x, pred.quote, pred.usd, true), PR = x => price(x, d);
    const act = (out.pEnd / p0 - 1) * 100, hiPct = (out.hi / p0 - 1) * 100, loPct = (out.lo / p0 - 1) * 100;
    const dirAct = act > pred.band ? 'YUKARI' : act < -pred.band ? 'AŞAĞI' : 'YATAY';
    const dirOk = dirAct === pred.dir, inRange = act >= pred.lo && act <= pred.hi;
    const touched = pred.dir === 'YUKARI' ? hiPct >= pred.exp : pred.dir === 'AŞAĞI' ? loPct <= pred.exp : false;
    const status = dirOk && inRange ? 'TUTTU' : dirOk || touched ? 'KISMEN' : 'TUTMADI';
    const R = [], add = (code, w, text, good = false) => R.push({ code, w, text, good });
    const fs = Math.max(pred.flowScale || 0, 1e-9), fr = out.flowReal, fe = pred.flowExp;

    if (fr != null) {
      if (Math.abs(fr) > 0.5 * fs && sign(fr) !== sign(fe)) add('AKIS_TERS', 3, `Akış ters döndü: beklenen ${M(fe)}, gerçekleşen ${M(fr)} net ${fr > 0 ? 'alım' : 'satım'}`);
      else if (Math.abs(fr - fe) > 2 * fs) add('AKIS_BUYUKLUK', 2, `Akış büyüklüğü yanlış tahmin edildi: beklenen ${M(fe)}, gerçekleşen ${M(fr)}`);
      else if (Math.abs(fr) > 0.5 * fs) add('AKIS_DOGRU', 1, `Akış beklenen yönde gerçekleşti (${M(fr)})`, true);
    }
    let impactRatio = null;
    if (fr != null) {
      const mReal = pred.h * impactOf(pred.model, pred.lamEff, fr / pred.h);
      if (Math.abs(mReal) > 0.3 * pred.rawSigma) {
        impactRatio = act / mReal;
        if (impactRatio > 2) add('ASIRI_TEPKI', 2.5, `Fiyat akışa modelden ${impactRatio.toFixed(1)} kat fazla tepki verdi (gerçek akışa göre beklenen ${pct(mReal)}, olan ${pct(act)}): defter incelmiş, duvar çekilmiş ya da stop/likidasyon zinciri`);
        else if (impactRatio < 0.35) add('EMILDI', 2.5, `Akış fiyatı modelin dediği kadar oynatamadı (gerçek akışa göre beklenen ${pct(mReal)}, olan ${pct(act)}): gizli/iceberg emir ya da karşı taraf emirlerini sürekli yeniliyor`);
        else add('ETKI_UYUMLU', 0.5, `Akış ile fiyat ilişkisi modele uygun (oran ${impactRatio.toFixed(2)})`, true);
      }
    }
    // duvar olayları tür ve tarafa göre özetlenir (tek tek yüzlerce satır yazılmaz)
    const groups = {};
    for (const e of out.wallEvents || []) (groups[e.kind + '|' + e.side] = groups[e.kind + '|' + e.side] || []).push(e);
    for (const [k, list] of Object.entries(groups)) {
      const [kind, side] = k.split('|'), sideTxt = side === 'SAT' ? 'satış' : 'alış';
      list.sort((a, b) => b.notional - a.notional);
      const top = list[0], n = list.length, tot = sum(list.map(e => e.notional)), Mq = x => money(x, pred.quote, pred.usd);
      const dist = e => (e.distPct != null ? `, fiyata %${Math.abs(e.distPct).toFixed(2)} uzaktayken` : '');
      const head = n === 1 ? `${PR(top.price)} ${sideTxt} duvarı (${Mq(top.notional)}${dist(top)})`
        : `${n} ${sideTxt} duvarı (toplam ${Mq(tot)}; en büyüğü ${PR(top.price)} ${Mq(top.notional)}${dist(top)})`;
      if (kind === 'pulled') add('DUVAR_CEKILDI', 2.5, `${head} işlem görmeden çekildi: spoof olabilir`);
      else if (kind === 'eaten') add('DUVAR_YENDI', 2, `${head} ${side === 'SAT' ? 'alıcılar' : 'satıcılar'} tarafından yendi`);
      else if (kind === 'iceberg') add('ICEBERG', 2, `${head} görünen miktardan fazla işlem gördü: iceberg / sürekli yenilenen emir`);
      else if (kind === 'appeared') add('YENI_DUVAR', 1, `Yeni ${head} belirdi`);
    }
    if (pred.capped) {
      const capPct = (pred.capped.price / p0 - 1) * 100;
      const passed = pred.capped.side === 'SAT' ? hiPct > capPct + 0.02 : loPct < capPct - 0.02;
      if (passed) add('DUVAR_ASILDI', 2, `Tutması beklenen ${PR(pred.capped.price)} ${pred.capped.side === 'SAT' ? 'satış' : 'alış'} duvarı aşıldı`);
      else add('DUVAR_TUTTU', 1.5, `${PR(pred.capped.price)} ${pred.capped.side === 'SAT' ? 'satış' : 'alış'} duvarı beklendiği gibi tuttu`, true);
    }
    if (out.btcPct != null && Math.abs(out.btcPct) >= 0.25) {
      add('BTC', Math.abs(out.btcPct) >= 0.6 ? 2 : 1, `BTC bu sürede ${pct(out.btcPct)} hareket etti`, sign(out.btcPct) === sign(act) && dirOk);
    }
    if (hiPct - loPct > 4 * Math.max(pred.rawSigma, 1e-6)) add('VOLATILITE', 2, `Volatilite patlaması: aralık %${(hiPct - loPct).toFixed(2)}, modelin 1σ'sı %${pred.sigma.toFixed(2)} (haber, likidasyon zinciri veya ani spike)`);
    if (!dirOk && touched) add('FITIL', 1.5, `Hedefe değdi (${pct(pred.exp)}) ama geri döndü: fitil / stop avı`);
    if (out.gapSec > 10) add('VERI_KESINTISI', 1, `Bu sürede veri ${Math.round(out.gapSec)} sn kesildi`);
    if (out.approx) add('YAKLASIK', 0.5, 'Sayfa kapalıydı: sonuç 1 dk mumlardan yaklaşık hesaplandı, duvar takibi yok');
    const zErr = (act - pred.exp) / pred.sigma;
    if (status !== 'TUTTU' && !R.some(r => !r.good && r.w >= 1.5)) {
      if (Math.abs(zErr) <= 1.5) add('GURULTU', 1, `Hata normal dalgalanma içinde (${zErr.toFixed(1)}σ): bu ufukta yön sinyali zayıftı`);
      else add('ACIKLANAMADI', 1.5, `Büyük hata (${zErr.toFixed(1)}σ) ve görünür bir neden yok: haber, başka borsadaki hareket veya veri dışı bir etken`);
    }
    R.sort((a, b) => b.w - a.w);
    return { act, hiPct, loPct, dirAct, dirOk, inRange, touched, status, zErr, flowReal: fr, btcPct: out.btcPct ?? null, impactRatio, approx: !!out.approx, reasons: R };
  }
  /** Sonuçtan öğren: katsayıları yavaşça (EWMA) gerçeğe yaklaştır. */
  function updateCalib(cal, pred, ev) {
    const c = { ...DEFAULT_CALIB, ...(cal || {}) };
    if (ev.impactRatio != null && ev.impactRatio > 0) c.lambdaMult = clamp(c.lambdaMult * Math.exp(0.08 * clamp(Math.log(ev.impactRatio), -1.5, 1.5)), 0.25, 4);
    if (ev.flowReal != null && Math.abs(pred.flowRawExp) > 0.3 * (pred.flowScale || Infinity)) c.flowMult = clamp(0.95 * c.flowMult + 0.05 * clamp(ev.flowReal / pred.flowRawExp, -1, 3), 0, 2);
    if (pred.rawSigma > 0) c.volMult = clamp(0.97 * c.volMult + 0.03 * (Math.abs(ev.act - pred.exp) / pred.rawSigma / 0.798), 0.4, 4);
    const z = clamp(ev.zErr, -2, 2);
    c.imbCoef = clamp(c.imbCoef + 0.02 * z * (pred.imb || 0), -0.5, 0.8);
    if (pred.trend) c.trendCoef = clamp(c.trendCoef + 0.02 * z * sign(pred.trend), -0.5, 1);
    c.n += 1;
    return c;
  }

  /* ---------- istatistik ve kopyalanabilir günlük ---------- */
  function stats(preds) {
    const done = preds.filter(p => p.ev && p.ev.status !== 'İPTAL'), byH = {}, reasons = {};
    for (const h of HORIZONS) {
      const s = done.filter(p => p.h === h), n = s.length, share = st => (n ? s.filter(p => p.ev.status === st).length / n : NaN);
      byH[h] = {
        n, tuttu: share('TUTTU'), kismen: share('KISMEN'), tutmadi: share('TUTMADI'),
        dirAcc: n ? s.filter(p => p.ev.dirOk).length / n : NaN,
        mae: n ? mean(s.map(p => Math.abs(p.ev.act - p.exp))) : NaN, absZ: n ? mean(s.map(p => Math.abs(p.ev.zErr))) : NaN
      };
    }
    done.filter(p => p.ev.status !== 'TUTTU').forEach(p => p.ev.reasons.filter(r => !r.good).forEach(r => { reasons[r.code] = (reasons[r.code] || 0) + 1; }));
    return { n: done.length, byH, reasons };
  }
  function describe(p) {
    const ev = p.ev, d = p.dec ?? 4, P = x => price(p.p0 * (1 + x / 100), d), M = x => money(x, p.quote, p.usd, true);
    const icon = { TUTTU: '✓', KISMEN: '~', TUTMADI: '✗' }[ev.status] || '?';
    const walls = (p.walls || []).map(w => `${w.side} ${price(w.price, d)} ${money(w.notional, p.quote, p.usd)}`).join(', ');
    return [
      `[${p.sym} ${p.mkt === 'futures' ? 'VADELİ' : 'SPOT'} · ${p.h} dk] ${icon} ${ev.status} | ${timeStr(p.t0)} → ${timeStr(p.due)} | başlangıç ${price(p.p0, d)}`,
      `  Tahmin: ${p.dir} ${P(p.exp)} (${pct(p.exp)}), aralık ${P(p.lo)}–${P(p.hi)}, P(↑) %${Math.round(p.pUp * 100)} | etkenler: akış ${pct(p.flowImp, 3)}, defter ${pct(p.imbTerm, 3)}, trend ${pct(p.trendTerm, 3)}` +
        (p.capped ? ` | duvar sınırı: ${p.capped.side} ${price(p.capped.price, d)} (${money(p.capped.notional, p.quote, p.usd)}), beklenen akış ${money(p.capped.flow, p.quote, p.usd)} < gereken ${money(p.capped.need, p.quote, p.usd)}` : ''),
      `  Gerçek: ${P(ev.act)} (${pct(ev.act)}), tepe ${P(ev.hiPct)} (${pct(ev.hiPct)}), dip ${P(ev.loPct)} (${pct(ev.loPct)}), hata ${ev.zErr.toFixed(1)}σ`,
      `  Akış: beklenen ${M(p.flowExp)}, gerçekleşen ${ev.flowReal == null ? '-' : M(ev.flowReal)} | defter dengesi %${Math.round((p.imb || 0) * 100)} | 1 dk σ %${(p.rawSigma / Math.sqrt(p.h)).toFixed(3)} | BTC ${ev.btcPct == null ? '-' : pct(ev.btcPct)}` + (walls ? ` | izlenen duvarlar: ${walls}` : ''),
      `  Nedenler: ${ev.reasons.length ? ev.reasons.slice(0, 8).map((r, i) => `${i + 1}) ${r.good ? '[+] ' : ''}${r.text}`).join(' ') : '-'}`
    ];
  }
  function formatLog(preds, o = {}) {
    const st = stats(preds), L = [];
    const fmtP = x => (isFinite(x) ? '%' + Math.round(x * 100) : '-');
    L.push(`=== BINANCE EMİR DEFTERİ ETKİ MODELİ · HATA GÜNLÜĞÜ (v${VERSION}) ===`);
    L.push(`Oluşturma: ${new Date(o.now || Date.now()).toLocaleString('tr-TR')} | Kapsam: ${o.scope || 'tüm kayıtlar'} | Kayıt: ${preds.length}, sonuçlanan: ${st.n}`);
    L.push('', '--- ÖZET (ufuk bazında) ---');
    for (const h of HORIZONS) {
      const s = st.byH[h];
      L.push(s.n ? `${h} dk: n=${s.n} | tuttu ${fmtP(s.tuttu)}, kısmen ${fmtP(s.kismen)}, tutmadı ${fmtP(s.tutmadi)} | yön isabeti ${fmtP(s.dirAcc)} | ort. mutlak hata %${s.mae.toFixed(3)} | ort. |hata|/σ ${s.absZ.toFixed(2)} (≈0.80 = aralıklar doğru genişlikte)` : `${h} dk: henüz sonuç yok`);
    }
    const rs = Object.entries(st.reasons).sort((a, b) => b[1] - a[1]);
    L.push('', '--- HATA NEDENLERİ (tutmayan ve kısmen tutan tahminlerde) ---');
    L.push(rs.length ? rs.map(([k, v]) => `${REASON_LABELS[k] || k}: ${v}`).join(' | ') : 'henüz yok');
    if (o.calib) {
      const c = o.calib;
      L.push('', `--- ÖĞRENİLEN AYARLAR (${c.n} sonuçtan) ---`,
        `λ çarpanı ${c.lambdaMult.toFixed(2)} (fiyat akışa modelden ${c.lambdaMult >= 1 ? '%' + Math.round((c.lambdaMult - 1) * 100) + ' fazla' : '%' + Math.round((1 - c.lambdaMult) * 100) + ' az'} tepki veriyor) | akış çarpanı ${c.flowMult.toFixed(2)} | volatilite çarpanı ${c.volMult.toFixed(2)} | defter katsayısı ${c.imbCoef.toFixed(2)} | trend katsayısı ${c.trendCoef.toFixed(2)}`);
    }
    if (o.model) L.push('', '--- ŞU ANKİ MODEL ---', o.model);
    const done = preds.filter(p => p.ev && p.ev.status !== 'İPTAL' && (!o.onlyMiss || p.ev.status !== 'TUTTU'));
    const list = done.slice(-(o.limit || 25)).reverse();
    L.push('', `--- SON ${list.length} ${o.onlyMiss ? 'HATALI / KISMİ ' : ''}TAHMİN (yeniden eskiye) ---`);
    list.forEach(p => L.push(...describe(p), ''));
    L.push('Not: Bu bir analiz aracıdır, yatırım tavsiyesi değildir. Bu metni Claude\'a yapıştırarak hataları birlikte inceleyebilirsiniz.');
    return L.join('\n');
  }

  return {
    VERSION, HORIZONS, EVERY_MIN, DEFAULT_CALIB, STABLE, REASON_LABELS,
    clamp, mean, std, quantile, Phi, compact, money, pct, price, decimalsOf, timeStr,
    marketImpact, notionalTo, bandNotional, imbalance, groupLevels, findWalls, scenarios,
    fitImpact, impactOf, trendOf, projectFlow, predict, evaluate, updateCalib, stats, describe, formatLog
  };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = OBI;
} else {
  /* =====================================================================================
   *  TARAYICI TARAFI: canlı emir defteri, işlem akışı, duvar takibi, tahmin kaydı, arayüz
   * ===================================================================================== */
  (function () {
    'use strict';
    const E = OBI;
    const SESSION = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const K_CFG = 'obi_cfg_v1', K_PRED = 'obi_preds_v1', K_CAL = 'obi_calib_v1', K_POS = 'obi_pos_v1';
    const MAX_PREDS = 4000;
    const WALL_MIN_AGE = 10000; // ms: bundan kısa yaşayan duvarlar için olay yazılmaz

    const load = (k, d) => { try { const v = GM_getValue(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } };
    const save = (k, v) => { try { GM_setValue(k, JSON.stringify(v)); } catch (e) { /* depolama dolu */ } };
    const cfg = Object.assign({ minWallUsd: 10000, wallMult: 3, maxDistPct: 3, auto: true, onlyMiss: true, allSyms: false, whatIf: 50000 }, load(K_CFG, {}));
    let PREDS = load(K_PRED, []);
    let CALS = load(K_CAL, {});
    let savePending = false;
    function persist() {
      if (savePending) return;
      savePending = true;
      setTimeout(() => {
        savePending = false;
        if (PREDS.length > MAX_PREDS) {
          const drop = PREDS.length - MAX_PREDS;
          let removed = 0;
          PREDS = PREDS.filter(p => !(p.ev && removed < drop && ++removed));
          if (PREDS.length > MAX_PREDS) PREDS = PREDS.slice(-MAX_PREDS);
        }
        save(K_PRED, PREDS); save(K_CAL, CALS);
      }, 1500);
    }

    /* ---------- HTTP ---------- */
    const REST = { spot: ['https://api.binance.com', 'https://data-api.binance.vision'], futures: ['https://fapi.binance.com'] };
    const WSB = { spot: ['wss://stream.binance.com:9443/stream?streams=', 'wss://data-stream.binance.vision/stream?streams='], futures: ['wss://fstream.binance.com/stream?streams='] };
    const P = {
      spot: { depth: '/api/v3/depth', klines: '/api/v3/klines', agg: '/api/v3/aggTrades', info: '/api/v3/exchangeInfo', price: '/api/v3/ticker/price' },
      futures: { depth: '/fapi/v1/depth', klines: '/fapi/v1/klines', agg: '/fapi/v1/aggTrades', info: '/fapi/v1/exchangeInfo', price: '/fapi/v1/ticker/price' }
    };
    function req(url) {
      return new Promise((res, rej) => GM_xmlhttpRequest({
        method: 'GET', url, timeout: 12000,
        onload: r => {
          if (r.status >= 200 && r.status < 300) { try { res(JSON.parse(r.responseText)); } catch (e) { rej(e); } }
          else { const e = new Error('HTTP ' + r.status); e.status = r.status; rej(e); }
        },
        onerror: () => rej(new Error('ağ hatası')), ontimeout: () => rej(new Error('zaman aşımı'))
      }));
    }
    async function api(mkt, path, params) {
      const q = new URLSearchParams(params || {}).toString();
      let last;
      for (const b of REST[mkt]) {
        try { return await req(b + path + (q ? '?' + q : '')); } catch (e) {
          last = e;
          if (e.status && ![403, 418, 429, 451].includes(e.status)) throw e;
        }
      }
      throw last;
    }
    const kmap = k => ({ t: k[0], o: +k[1], h: +k[2], l: +k[3], c: +k[4], qv: +k[7], tbq: +k[10], ct: k[6] });

    /* ---------- sembol ---------- */
    function detect() {
      const p = location.pathname;
      let m = p.match(/\/futures\/([A-Z0-9]+)(?:[/?#]|$)/i);
      if (m) return { sym: m[1].toUpperCase(), mkt: 'futures' };
      m = p.match(/\/trade\/([A-Z0-9]+)[_-]([A-Z0-9]+)/i);
      if (m) return { sym: (m[1] + m[2]).toUpperCase(), mkt: 'spot', base: m[1].toUpperCase(), quote: m[2].toUpperCase() };
      return null;
    }

    /* ---------- durum ---------- */
    let S = null;
    const calKey = () => S.mkt + ':' + S.sym;
    const calib = () => Object.assign({}, E.DEFAULT_CALIB, CALS[calKey()] || {});
    function newState(d) {
      return {
        sym: d.sym, mkt: d.mkt, base: d.base || '', quote: d.quote || '', tick: 0, dec: 4,
        bids: new Map(), asks: new Map(), arrB: [], arrA: [], dirty: true, lastU: 0, snapLoaded: false, needFirst: true,
        buf: [], ws: null, wsIdx: 0, wsFails: 0, mode: 'ws', modeWhy: '', syncing: false, pollFromId: null,
        trades: [], secs: new Map(), last: NaN, mid: NaN, kl: [], fit: null, trend: 0, usd: NaN, btc: [],
        reg: new Map(), events: [], outages: [], outStart: Date.now(), outWhy: 'başlıyor', walls: { ask: [], bid: [] }, step: 0,
        startT: Date.now(), alive: true, timers: [], err: '', lastPredAt: {}, ready: false
      };
    }
    function startOutage(why) { if (S && !S.outStart) { S.outStart = Date.now(); S.outWhy = why; } }
    function endOutage() { if (S && S.outStart) { S.outages.push([S.outStart, Date.now()]); S.outStart = 0; S.outWhy = ''; } }
    const bookReady = () => S && S.snapLoaded && !S.needFirst;

    /* ---------- emir defteri ---------- */
    function applyLevels(map, arr) {
      for (const [p, q] of arr) { const k = String(+p), qq = +q; if (qq === 0) map.delete(k); else map.set(k, qq); }
    }
    function sorted() {
      if (!S.dirty) return;
      S.arrB = [...S.bids].map(([p, q]) => [+p, q]).sort((a, b) => b[0] - a[0]);
      S.arrA = [...S.asks].map(([p, q]) => [+p, q]).sort((a, b) => a[0] - b[0]);
      S.dirty = false;
    }
    async function syncBook() {
      const my = S;
      if (my.syncing) return;
      my.syncing = true;
      try {
        const snap = await api(my.mkt, P[my.mkt].depth, { symbol: my.sym, limit: 1000 });
        if (S !== my) return;
        my.bids.clear(); my.asks.clear();
        applyLevels(my.bids, snap.bids); applyLevels(my.asks, snap.asks);
        my.dirty = true; my.lastU = snap.lastUpdateId; my.snapLoaded = true; my.needFirst = true;
        const buf = my.buf; my.buf = [];
        for (const ev of buf) onDepth(ev);
      } catch (e) {
        my.err = 'Defter alınamadı: ' + e.message;
        setTimeout(() => { if (S === my && my.alive && my.mode === 'ws') syncBook(); }, 5000);
      } finally { my.syncing = false; }
    }
    function resync(why) {
      startOutage(why);
      S.snapLoaded = false; S.needFirst = true; S.buf = [];
      setTimeout(() => { if (S && S.alive && S.mode === 'ws') syncBook(); }, 500);
    }
    function onDepth(ev) {
      if (!S.snapLoaded) { S.buf.push(ev); if (S.buf.length > 2000) S.buf.shift(); return; }
      const fut = S.mkt === 'futures';
      if (S.needFirst) {
        if (fut ? ev.u < S.lastU : ev.u <= S.lastU) return;
        const ok = fut ? ev.U <= S.lastU && ev.u >= S.lastU : ev.U <= S.lastU + 1 && ev.u >= S.lastU + 1;
        if (!ok) { resync('defter senkronu kaydı'); return; }
        S.needFirst = false; endOutage();
      } else if (fut ? ev.pu !== S.lastU : ev.U !== S.lastU + 1) { resync('paket kaçtı, defter yenileniyor'); return; }
      applyLevels(S.bids, ev.b); applyLevels(S.asks, ev.a);
      S.lastU = ev.u; S.dirty = true;
    }
    function onTrade(T, p, q, buy) {
      const n = p * q;
      S.last = p;
      S.trades.push({ T, p, q, n, buy });
      const sec = Math.floor(T / 1000);
      let b = S.secs.get(sec);
      if (!b) S.secs.set(sec, (b = { o: p, h: p, l: p, c: p, buy: 0, sell: 0 }));
      else { b.h = Math.max(b.h, p); b.l = Math.min(b.l, p); b.c = p; }
      if (buy) b.buy += n; else b.sell += n;
    }

    /* ---------- bağlantı: WebSocket, olmazsa REST yoklama ---------- */
    function connectWs() {
      const my = S, s = my.sym.toLowerCase(), url = WSB[my.mkt][my.wsIdx] + `${s}@depth@100ms/${s}@aggTrade`;
      let ws, got = false;
      try { ws = new WebSocket(url); } catch (e) { return nextWs('WebSocket açılamadı'); }
      my.ws = ws;
      const to = setTimeout(() => {
        if (got || S !== my || !my.alive || my.ws !== ws) return;
        my.ws = null; // onclose bunu artık yok sayar
        try { ws.close(); } catch (e) { /* */ }
        nextWs('WebSocket veri göndermedi');
      }, 10000);
      ws.onopen = () => { if (S === my) syncBook(); };
      ws.onmessage = m => {
        if (S !== my) return;
        got = true;
        let d;
        try { d = JSON.parse(m.data); } catch (e) { return; }
        const ev = d.data || d;
        if (ev.e === 'depthUpdate') onDepth(ev);
        else if (ev.e === 'aggTrade') onTrade(+ev.T, +ev.p, +ev.q, !ev.m);
      };
      ws.onclose = () => {
        clearTimeout(to);
        if (S !== my || !my.alive || my.mode !== 'ws' || my.ws !== ws) return;
        startOutage('bağlantı koptu');
        my.snapLoaded = false; my.needFirst = true; my.buf = [];
        my.ws = null;
        if (!got) { nextWs('WebSocket bağlanamadı'); return; }
        if (++my.wsFails >= 4) startPolling('WebSocket sık kopuyor');
        else setTimeout(() => { if (S === my && my.alive) connectWs(); }, 3000);
      };
    }
    function nextWs(why) {
      if (S.wsIdx + 1 < WSB[S.mkt].length) { S.wsIdx++; connectWs(); } else startPolling(why);
    }
    function startPolling(why) {
      if (S.mode === 'poll') return;
      S.mode = 'poll'; S.modeWhy = why;
      try { if (S.ws) S.ws.close(); } catch (e) { /* */ }
      const my = S;
      const run = async () => {
        if (S !== my || !my.alive) return;
        try {
          const trP = my.pollFromId == null ? api(my.mkt, P[my.mkt].agg, { symbol: my.sym, limit: 50 })
            : api(my.mkt, P[my.mkt].agg, { symbol: my.sym, fromId: my.pollFromId, limit: 1000 });
          const [d, tr] = await Promise.all([api(my.mkt, P[my.mkt].depth, { symbol: my.sym, limit: 500 }), trP]);
          if (S !== my) return;
          my.bids.clear(); my.asks.clear(); applyLevels(my.bids, d.bids); applyLevels(my.asks, d.asks);
          my.dirty = true; my.snapLoaded = true; my.needFirst = false;
          if (my.pollFromId != null) for (const t of tr) onTrade(+t.T, +t.p, +t.q, !t.m);
          else if (tr.length) my.last = +tr[tr.length - 1].p;
          if (tr.length) my.pollFromId = tr[tr.length - 1].a + 1;
          endOutage();
        } catch (e) { startOutage('yoklama hatası'); my.err = e.message; }
      };
      run();
      S.timers.push(setInterval(run, 2000));
    }

    /* ---------- ek veriler ---------- */
    async function loadInfo() {
      const info = await api(S.mkt, P[S.mkt].info, S.mkt === 'spot' ? { symbol: S.sym } : {});
      const si = (info.symbols || []).find(x => x.symbol === S.sym);
      if (!si) throw new Error(S.sym + ' bu piyasada bulunamadı');
      const pf = (si.filters || []).find(f => f.filterType === 'PRICE_FILTER');
      S.tick = pf ? +pf.tickSize : 0; S.dec = E.decimalsOf(S.tick);
      S.base = si.baseAsset; S.quote = si.quoteAsset;
    }
    async function loadKlines() {
      const my = S;
      try {
        const r = await api(my.mkt, P[my.mkt].klines, { symbol: my.sym, interval: '1m', limit: 1000 });
        if (S !== my) return;
        const now = Date.now();
        my.kl = r.map(kmap).filter(k => k.ct < now);
        my.fit = E.fitImpact(my.kl); my.trend = E.trendOf(my.kl, 15);
        if (!isFinite(my.last) && my.kl.length) my.last = my.kl[my.kl.length - 1].c;
      } catch (e) { my.err = 'Mumlar alınamadı: ' + e.message; }
    }
    async function loadUsd() {
      const q = S.quote, my = S;
      if (E.STABLE.includes(q)) { my.usd = 1; return; }
      for (const [sym, inv] of [[q + 'USDT', false], ['USDT' + q, true]]) {
        try { const r = await api('spot', '/api/v3/ticker/price', { symbol: sym }); my.usd = inv ? 1 / +r.price : +r.price; return; } catch (e) { /* sıradaki */ }
      }
    }
    async function pollBtc() {
      const my = S;
      try { const r = await api('spot', '/api/v3/ticker/price', { symbol: 'BTCUSDT' }); if (S === my) my.btc.push({ t: Date.now(), p: +r.price }); } catch (e) { /* */ }
      const cut = Date.now() - 50 * 60000;
      while (my.btc.length && my.btc[0].t < cut) my.btc.shift();
    }
    const btcAt = t => { let v = null; for (const x of S.btc) { if (x.t <= t + 5000) v = x.p; else break; } return v; };

    /* ---------- duvar takibi (çekildi mi, yendi mi, iceberg mi?) ---------- */
    function tradedIn(isAsk, lo, hi, from, to) {
      const eps = hi * 1e-9;
      let q = 0;
      for (const t of S.trades) if (t.T > from && t.T <= to && t.buy === isAsk && t.p >= lo - eps && t.p <= hi + eps) q += t.q;
      return q;
    }
    function bucketQty(levels, isAsk, lo, hi) {
      const eps = hi * 1e-9;
      let q = 0;
      for (const [p, qq] of levels) {
        if (isAsk ? p > hi + eps : p < lo - eps) break;
        if (p >= lo - eps && p <= hi + eps) q += qq;
      }
      return q;
    }
    function pushEvent(kind, e, distPct) {
      S.events.push({ t: Date.now(), kind, side: e.isAsk ? 'SAT' : 'AL', price: e.price, notional: e.maxQty * e.price, distPct });
      const cut = Date.now() - 2 * 3600000;
      while (S.events.length && S.events[0].t < cut) S.events.shift();
    }
    function wallTick() {
      if (!bookReady()) return;
      sorted();
      const B = S.arrB, A = S.arrA;
      if (!B.length || !A.length) return;
      const mid = (B[0][0] + A[0][0]) / 2, now = Date.now();
      S.mid = mid;
      if (!isFinite(S.last)) S.last = mid;
      const tick = S.tick || mid * 1e-4;
      S.step = tick * Math.max(1, Math.round(mid * 0.0002 / tick));
      const minQ = S.usd > 0 ? cfg.minWallUsd / S.usd : cfg.minWallUsd;
      const lim = 1 + Math.max(cfg.maxDistPct, 3) / 100 + 0.02;
      const gA = E.groupLevels(A.filter(l => l[0] <= mid * lim), S.step, true);
      const gB = E.groupLevels(B.filter(l => l[0] >= mid / lim), S.step, false);
      const o = { minNotional: minQ, mult: cfg.wallMult, maxDistPct: cfg.maxDistPct, top: 5 };
      S.walls = { ask: E.scenarios(A, mid, E.findWalls(gA, mid, o), true), bid: E.scenarios(B, mid, E.findWalls(gB, mid, o), false) };
      for (const [k, e] of S.reg) {
        const q = bucketQty(e.isAsk ? A : B, e.isAsk, e.bLo, e.bHi);
        const traded = tradedIn(e.isAsk, e.bLo, e.bHi, e.lastT, now), dec = e.qty - q;
        if (dec > 0) { const f = Math.min(dec, traded); e.filled += f; e.canceled += dec - f; }
        if (traded > Math.max(dec, 0)) e.hidden += traded - Math.max(dec, 0);
        e.qty = q; e.lastT = now; e.maxQty = Math.max(e.maxQty, q);
        const distPct = (e.price / mid - 1) * 100, crossed = e.isAsk ? S.last >= e.bLo : S.last <= e.bHi;
        const mature = now - e.firstT >= WALL_MIN_AGE; // kısa ömürlü piyasa yapıcı kademeleri olay sayılmaz
        if (mature && !e.reported) { e.reported = true; if (e.firstT - S.startT > 20000) pushEvent('appeared', e, distPct); }
        if (q < 0.25 * e.maxQty) {
          const tot = e.filled + e.canceled;
          if (mature) pushEvent(!crossed && tot > 0 && e.canceled / tot >= 0.6 ? 'pulled' : 'eaten', e, distPct);
          S.reg.delete(k);
        } else if (mature && !e.iceberg && e.hidden > 0.5 * e.maxQty) { e.iceberg = true; pushEvent('iceberg', e, distPct); }
        else if (Math.abs(distPct) > 6) S.reg.delete(k);
      }
      for (const [list, isAsk] of [[S.walls.ask, true], [S.walls.bid, false]]) {
        for (const w of list) {
          const k = (isAsk ? 'A' : 'B') + w.key + '@' + S.step;
          w.regKey = k;
          if (S.reg.has(k)) { S.reg.get(k).price = w.price; continue; }
          if (S.reg.size > 40) continue;
          const e = { isAsk, bLo: w.bLo, bHi: w.bHi, price: w.price, qty: w.qty, maxQty: w.qty, firstT: now, lastT: now, filled: 0, canceled: 0, hidden: 0, iceberg: false };
          S.reg.set(k, e);
        }
      }
    }
    function wallStatus(w) {
      const e = S.reg.get(w.regKey);
      if (!e) return '';
      const age = Math.round((Date.now() - e.firstT) / 1000), parts = [age < 120 ? age + ' sn' : Math.round(age / 60) + ' dk'];
      if (e.filled > 0) parts.push('%' + Math.round(e.filled / e.maxQty * 100) + ' yendi');
      if (e.canceled > 0.05 * e.maxQty) parts.push('%' + Math.round(e.canceled / e.maxQty * 100) + ' iptal');
      if (e.iceberg) parts.push('iceberg?');
      return parts.join(' · ');
    }

    /* ---------- akış, tahmin, sonuç ---------- */
    function flowLast(ms) {
      const now = Date.now();
      let f = 0;
      for (const t of S.trades) if (t.T >= now - ms) f += t.buy ? t.n : -t.n;
      return f;
    }
    function flowNow() {
      const kf = S.kl.slice(-5).map(k => 2 * k.tbq - k.qv), avg5 = kf.length ? E.mean(kf) : 0;
      const live = Date.now() - S.startT > 60000 && !S.outStart;
      return live ? 0.6 * flowLast(60000) + 0.4 * avg5 : avg5;
    }
    function input() {
      sorted();
      return { mid: S.mid, fit: S.fit, flowNow: flowNow(), imb: E.imbalance(S.arrB, S.arrA, S.mid, 0.5), trend: S.trend, tick: S.tick, askWalls: S.walls.ask, bidWalls: S.walls.bid };
    }
    function createPred(h) {
      const inp = input(), pr = E.predict(inp, h, calib()), now = Date.now();
      const walls = [...S.walls.ask.slice(0, 3), ...S.walls.bid.slice(0, 3)].map(w => ({ side: w.side, price: w.price, notional: w.notional, distPct: w.distPct, eat: w.eat }));
      const { calibUsed, ...rest } = pr;
      PREDS.push({
        ...rest, calibUsed, id: now.toString(36) + '-' + h, sym: S.sym, mkt: S.mkt, quote: S.quote, usd: S.usd, dec: S.dec, session: SESSION,
        t0: now, due: now + h * 60000, p0: S.mid, last: S.last, mid: S.mid, // model ve duvarlar defterin orta fiyatına göre imb: inp.imb, trend: inp.trend, flowNow: inp.flowNow,
        flowScale: S.fit.medAbsFlow * Math.sqrt(h), fitR2: S.fit.r2, walls, btc0: btcAt(now)
      });
      persist();
    }
    function maybePredict(force) {
      if (!S || (!cfg.auto && !force) || !bookReady() || !S.fit || !isFinite(S.mid) || S.outStart) return;
      const now = Date.now();
      for (const h of E.HORIZONS) {
        if (!force && now - (S.lastPredAt[h] || 0) < E.EVERY_MIN[h] * 60000) continue;
        createPred(h); S.lastPredAt[h] = now;
      }
    }
    function gapIn(t0, t1) {
      let g = 0;
      const list = S.outages.concat(S.outStart ? [[S.outStart, Date.now()]] : []);
      for (const [a, b] of list) g += Math.max(0, Math.min(b, t1) - Math.max(a, t0));
      return g / 1000;
    }
    function resolveLive(p) {
      const s0 = Math.floor(p.t0 / 1000), s1 = Math.floor(p.due / 1000);
      let hi = p.p0, lo = p.p0, pEnd = p.p0, flow = 0;
      for (let s = s0; s <= s1; s++) {
        const b = S.secs.get(s);
        if (!b) continue;
        hi = Math.max(hi, b.h); lo = Math.min(lo, b.l); pEnd = b.c; flow += b.buy - b.sell;
      }
      const b1 = btcAt(p.due);
      const events = S.events.filter(e => e.t >= p.t0 && e.t <= p.due + 1000);
      return { pEnd, hi, lo, flowReal: flow, btcPct: p.btc0 && b1 ? (b1 / p.btc0 - 1) * 100 : null, wallEvents: events, gapSec: gapIn(p.t0, p.due), approx: false };
    }
    async function resolveRest(p) {
      const st = Math.floor(p.t0 / 60000) * 60000;
      const ks = (await api(p.mkt, P[p.mkt].klines, { symbol: p.sym, interval: '1m', startTime: st, endTime: p.due, limit: p.h + 2 })).map(kmap);
      if (!ks.length) throw new Error('mum yok');
      let btcPct = null;
      try {
        const bk = (await api('spot', '/api/v3/klines', { symbol: 'BTCUSDT', interval: '1m', startTime: st, endTime: p.due, limit: p.h + 2 })).map(kmap);
        if (bk.length) btcPct = (bk[bk.length - 1].c / bk[0].o - 1) * 100;
      } catch (e) { /* BTC yok */ }
      return {
        pEnd: ks[ks.length - 1].c, hi: Math.max(p.p0, ...ks.map(k => k.h)), lo: Math.min(p.p0, ...ks.map(k => k.l)),
        flowReal: ks.reduce((s, k) => s + 2 * k.tbq - k.qv, 0), btcPct, wallEvents: [], gapSec: 0, approx: true
      };
    }
    let resolving = false;
    async function resolveTick() {
      if (resolving) return;
      resolving = true;
      try {
        const now = Date.now();
        let rest = 0, changed = false;
        for (const p of PREDS) {
          if (p.ev || p.due > now - 3000) continue;
          const live = S && p.session === SESSION && p.sym === S.sym && p.mkt === S.mkt && p.t0 >= S.startT;
          let out = null;
          try {
            if (live) out = resolveLive(p);
            else if (rest < 3 && now - p.due > 65000) { rest++; out = await resolveRest(p); }
          } catch (e) {
            p.tries = (p.tries || 0) + 1;
            if (p.tries > 5) { p.ev = { status: 'İPTAL', reasons: [{ text: 'Sonuç verisi alınamadı: ' + e.message }] }; changed = true; }
          }
          if (!out) continue;
          p.ev = E.evaluate(p, out);
          const ck = p.mkt + ':' + p.sym;
          CALS[ck] = E.updateCalib(Object.assign({}, E.DEFAULT_CALIB, CALS[ck] || {}), p, p.ev);
          changed = true;
        }
        if (changed) { persist(); logDirty = true; }
      } finally { resolving = false; }
    }

    /* ---------- arayüz ---------- */
    let TT = null;
    try { if (window.trustedTypes && window.trustedTypes.createPolicy) TT = window.trustedTypes.createPolicy('obi-' + Math.random().toString(36).slice(2, 7), { createHTML: x => x }); } catch (e) { TT = null; }
    const setH = (el, h) => { if (el) { try { el.innerHTML = TT ? TT.createHTML(h) : h; } catch (e) { el.textContent = 'Arayüz yazılamadı: ' + e.message; } } };
    const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const $ = id => document.getElementById('obi-' + id);
    const fp = x => E.price(x, S ? S.dec : 4);
    const M = (x, sgn) => E.money(x, S.quote, S.usd, sgn);
    const MU = x => (S.usd > 0 && S.usd !== 1 ? E.money(x * S.usd, 'USD') : M(x)); // tablolarda kısa: sadece $
    const cls = x => (x > 0 ? 'up' : x < 0 ? 'dn' : 'mu');
    let logDirty = true;

    GM_addStyle(`
#obi{position:fixed;top:80px;right:16px;width:600px;max-width:96vw;max-height:86vh;display:flex;flex-direction:column;background:#0e1218;color:#d6dbe4;font:12px/1.45 -apple-system,Segoe UI,Roboto,sans-serif;border:1px solid #2b3342;border-radius:10px;z-index:2147483000;box-shadow:0 10px 32px #000b}
#obi *{box-sizing:border-box}#obi .hd{display:flex;align-items:center;gap:8px;padding:8px 10px;background:#161c26;border-radius:10px 10px 0 0;cursor:move;user-select:none}
#obi .hd b{flex:1;color:#f0b90b;font-size:13px}#obi .bd{overflow:auto;padding:8px 10px}#obi.min .bd{display:none}
#obi button{background:#f0b90b;color:#111;border:0;border-radius:6px;padding:4px 9px;font-weight:700;cursor:pointer;font-size:12px}#obi button.g{background:#2b3342;color:#d6dbe4}
#obi input[type=number]{width:90px;background:#161c26;color:#d6dbe4;border:1px solid #2b3342;border-radius:5px;padding:2px 5px}
#obi details{background:#131922;border-radius:8px;margin:0 0 6px;padding:6px 8px;overflow-x:auto}#obi summary{cursor:pointer;font-weight:700;color:#f0b90b}
#obi table{width:100%;border-collapse:collapse;margin-top:4px}#obi td,#obi th{padding:2px 4px;text-align:right;border-bottom:1px solid #1f2733;white-space:nowrap}
#obi td:first-child,#obi th:first-child{text-align:left}#obi th{color:#8a93a3;font-weight:600}
#obi .up{color:#2ebd85}#obi .dn{color:#f6465d}#obi .mu{color:#8a93a3}#obi .wt{color:#f0b90b}#obi .sm{font-size:10.5px;color:#8a93a3}
#obi tr.mid td{text-align:center;background:#1b2330;color:#f0b90b;font-weight:700}#obi .row{display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin:4px 0}
#obi textarea{width:100%;height:180px;background:#0b0f14;color:#cfd5df;border:1px solid #2b3342;border-radius:6px;font:11px/1.4 ui-monospace,Consolas,monospace;padding:6px}
#obi .dot{width:8px;height:8px;border-radius:50%;display:inline-block}#obi .warn{background:#3a2a10;border:1px solid #f0b90b;border-radius:6px;padding:6px;margin-bottom:6px}`);

    function build() {
      if (document.getElementById('obi')) return;
      const d = document.createElement('div');
      d.id = 'obi';
      setH(d, `<div class="hd" id="obi-hd"><b>Emir Defteri Etki Modeli · <span id="obi-sym">-</span></b><span id="obi-live"></span><button class="g" id="obi-min">–</button></div>
<div class="bd">
 <div id="obi-top" class="sm">Bir işlem çifti (spot veya vadeli) sayfası aç.</div>
 <details open><summary>Duvarlar ve senaryolar: bu emirler gerçekleşirse fiyat nereye gider?</summary><div id="obi-walls" class="sm">-</div></details>
 <details><summary>Fiyatı oynatmak için gereken para (defter)</summary><div id="obi-depth" class="sm">-</div></details>
 <details open><summary>Ne olur? (kendi tutarını dene)</summary>
  <div class="row">Tutar ($) <input type="number" id="obi-wiamt" min="0" step="1000"><button id="obi-wibuy">AL</button><button class="g" id="obi-wisell">SAT</button></div><div id="obi-wi" class="sm"></div></details>
 <details open><summary>Akışın fiyata etkisi (öğrenilen)</summary><div id="obi-imp" class="sm">-</div></details>
 <details open><summary>Tahminler (1 / 5 / 10 / 30 dk)</summary><div class="row"><label class="sm"><input type="checkbox" id="obi-auto"> otomatik kaydet</label><button class="g" id="obi-now">Şimdi tahmin et</button></div><div id="obi-pred" class="sm">-</div></details>
 <details open><summary>Sonuçlar: gerçekleşti mi?</summary><div id="obi-res" class="sm">-</div></details>
 <details><summary>Hata günlüğü (kopyala → Claude'a yapıştır)</summary>
  <div class="row"><button id="obi-copy">Kopyala</button><button class="g" id="obi-dl">TXT indir</button><label class="sm"><input type="checkbox" id="obi-onlymiss"> sadece hatalı/kısmi</label><label class="sm"><input type="checkbox" id="obi-allsym"> tüm coinler</label><button class="g" id="obi-clear">Bu coinin kayıtlarını sil</button></div>
  <textarea id="obi-log" readonly></textarea></details>
 <details><summary>Ayarlar</summary><div class="row sm">En küçük duvar ($) <input type="number" id="obi-minwall" min="0" step="1000"> Duvar eşiği (medyanın katı) <input type="number" id="obi-mult" min="1" step="0.5"> Uzaklık (%) <input type="number" id="obi-dist" min="0.5" step="0.5"></div>
  <div class="sm">Duvar = fiyata en fazla "uzaklık" kadar yakın, yakındaki kademelerin medyanının "eşik" katı ve en az "en küçük duvar" büyüklüğünde emir kümesi. Analiz aracıdır, yatırım tavsiyesi değildir; emir göndermez.</div></details>
</div>`);
      document.body.appendChild(d);
      const pos = load(K_POS, null);
      if (pos) { d.style.left = pos.x + 'px'; d.style.top = pos.y + 'px'; d.style.right = 'auto'; }
      $('min').onclick = () => { d.classList.toggle('min'); $('min').textContent = d.classList.contains('min') ? '+' : '–'; };
      $('auto').checked = cfg.auto; $('auto').onchange = e => { cfg.auto = e.target.checked; save(K_CFG, cfg); };
      $('onlymiss').checked = cfg.onlyMiss; $('onlymiss').onchange = e => { cfg.onlyMiss = e.target.checked; save(K_CFG, cfg); logDirty = true; };
      $('allsym').checked = cfg.allSyms; $('allsym').onchange = e => { cfg.allSyms = e.target.checked; save(K_CFG, cfg); logDirty = true; };
      $('now').onclick = () => maybePredict(true);
      $('wiamt').value = cfg.whatIf;
      $('wibuy').onclick = () => whatIf(true); $('wisell').onclick = () => whatIf(false);
      for (const [id, key] of [['minwall', 'minWallUsd'], ['mult', 'wallMult'], ['dist', 'maxDistPct']]) {
        $(id).value = cfg[key];
        $(id).onchange = e => { const v = +e.target.value; if (v > 0) { cfg[key] = v; save(K_CFG, cfg); } };
      }
      $('copy').onclick = async () => {
        const t = $('log').value;
        try { GM_setClipboard(t, 'text'); $('copy').textContent = 'Kopyalandı ✓'; } catch (e) { try { await navigator.clipboard.writeText(t); $('copy').textContent = 'Kopyalandı ✓'; } catch (x) { $('log').select(); } }
        setTimeout(() => { $('copy').textContent = 'Kopyala'; }, 2000);
      };
      $('dl').onclick = () => {
        const u = URL.createObjectURL(new Blob([$('log').value], { type: 'text/plain;charset=utf-8' })), a = document.createElement('a');
        a.href = u; a.download = 'hata_gunlugu_' + (S ? S.sym : 'tum') + '_' + new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-') + '.txt';
        document.body.appendChild(a); a.click(); setTimeout(() => { a.remove(); URL.revokeObjectURL(u); }, 1500);
      };
      $('clear').onclick = () => {
        if (!S || !confirm(S.sym + ' için tüm tahmin kayıtları ve öğrenilen ayarlar silinsin mi?')) return;
        PREDS = PREDS.filter(p => !(p.sym === S.sym && p.mkt === S.mkt)); delete CALS[calKey()];
        save(K_PRED, PREDS); save(K_CAL, CALS); logDirty = true;
      };
      let drag = null;
      $('hd').onpointerdown = e => { if (e.target.tagName === 'BUTTON') return; const r = d.getBoundingClientRect(); drag = { dx: e.clientX - r.left, dy: e.clientY - r.top }; };
      document.addEventListener('pointermove', e => {
        if (!drag) return;
        d.style.left = Math.max(0, e.clientX - drag.dx) + 'px'; d.style.top = Math.max(0, e.clientY - drag.dy) + 'px'; d.style.right = 'auto';
      });
      document.addEventListener('pointerup', () => { if (drag) { const r = d.getBoundingClientRect(); save(K_POS, { x: r.left, y: r.top }); } drag = null; });
    }

    function whatIf(buy) {
      const out = $('wi');
      if (!S || !bookReady()) { setH(out, 'Defter henüz hazır değil.'); return; }
      sorted();
      const usd = +$('wiamt').value;
      if (!(usd > 0)) return;
      cfg.whatIf = usd; save(K_CFG, cfg);
      const q = S.usd > 0 ? usd / S.usd : usd, r = E.marketImpact(buy ? S.arrA : S.arrB, q), mid = S.mid;
      let h = `<b>${E.money(usd, 'USDT')}</b> piyasa ${buy ? 'alımı' : 'satımı'} defteri ${r.consumed} kademe yer: son işlem <b class="${buy ? 'up' : 'dn'}">${fp(r.last)}</b> (${E.pct((r.last / mid - 1) * 100)}), yeni en iyi ${buy ? 'satış' : 'alış'} ${fp(r.nextBest)} (${E.pct((r.nextBest / mid - 1) * 100)}), ortalama dolum ${fp(r.vwap)}.`;
      if (r.exhausted) h += ' <span class="dn">Görünen defter yetmiyor!</span>';
      if (S.fit) {
        const imp = E.impactOf(S.fit.model, S.fit.lam * calib().lambdaMult, buy ? q : -q);
        h += `<br>Geçmiş etkiye göre (öğrenilen λ) aynı tutar 1 dakikaya yayılırsa kalıcı etki ≈ <b>${E.pct(imp)}</b>. Fark, defterin yenilenme hızından gelir.`;
      }
      setH(out, h);
    }

    function render() {
      if (!document.getElementById('obi')) return;
      $('sym').textContent = S ? `${S.sym} ${S.mkt === 'futures' ? 'VADELİ' : 'SPOT'}` : '-';
      if (!S) { setH($('top'), 'Bir işlem çifti (spot <code>/trade/XXX_USDT</code> veya vadeli <code>/futures/XXXUSDT</code>) sayfası aç.'); return; }
      const ok = bookReady() && !S.outStart;
      setH($('live'), `<span class="dot" style="background:${ok ? '#2ebd85' : '#f0b90b'}"></span> <b>${fp(S.last)}</b>`);
      sorted();
      const B = S.arrB, A = S.arrA, mid = S.mid;
      let top = '';
      if (S.err) top += `<div class="warn">${esc(S.err)}</div>`;
      if (!bookReady() || !B.length || !A.length) { setH($('top'), top + 'Emir defteri senkronize ediliyor… ' + esc(S.outWhy || '')); return; }
      const sp = (A[0][0] - B[0][0]) / mid * 100, imb = E.imbalance(B, A, mid, 0.5);
      top += `Fiyat <b>${fp(S.last)}</b> · spread %${sp.toFixed(3)} · ±%0,5 defter dengesi <b class="${cls(imb)}">%${Math.round((imb + 1) * 50)} alıcı</b> · son 60 sn net akış <b class="${cls(flowLast(60000))}">${M(flowLast(60000), true)}</b>` +
        `<br><span class="sm">Bağlantı: ${S.mode === 'ws' ? 'canlı (WebSocket)' : 'REST yoklama, 2 sn (' + esc(S.modeWhy) + ')'}${S.outStart ? ' · <span class="wt">kesinti: ' + esc(S.outWhy) + '</span>' : ''} · kota ${esc(S.quote)}${S.usd > 0 && S.usd !== 1 ? ' (1 ' + esc(S.quote) + ' ≈ $' + S.usd.toPrecision(4) + ')' : ''}</span>`;
      setH($('top'), top);

      // duvar merdiveni
      const row = (w, isAsk) => `<tr><td class="${isAsk ? 'dn' : 'up'}">${isAsk ? 'SATIŞ' : 'ALIŞ'}</td><td><b>${fp(w.price)}</b></td><td title="${esc(M(w.notional))}">${MU(w.notional)}${w.xMedian ? ' <span class="mu">' + w.xMedian.toFixed(0) + 'x</span>' : ''}</td><td>${E.pct(w.distPct)}</td><td>${MU(w.reach)}</td><td>${MU(w.eat)}</td><td class="${isAsk ? 'up' : 'dn'}">${fp(w.afterPrice)} (${E.pct(w.afterPct)})</td><td class="mu">${esc(wallStatus(w))}</td></tr>`;
      let wh = `<table><tr><th>Taraf</th><th>Fiyat</th><th>Büyüklük</th><th>Uzaklık</th><th>Ulaşmak için</th><th>Yemek için</th><th>Yenirse fiyat</th><th>Durum</th></tr>`;
      wh += [...S.walls.ask].reverse().map(w => row(w, true)).join('');
      wh += `<tr class="mid"><td colspan="8">Orta fiyat ${fp(mid)} · son işlem ${fp(S.last)} · en iyi alış ${fp(B[0][0])} / satış ${fp(A[0][0])}</td></tr>`;
      wh += S.walls.bid.map(w => row(w, false)).join('') + '</table>';
      if (!S.walls.ask.length && !S.walls.bid.length) wh += `<div>±%${cfg.maxDistPct} içinde eşiği geçen duvar yok (Ayarlar'dan düşürebilirsin).</div>`;
      if (S.usd > 0 && S.usd !== 1) wh += `<div>Tutarlar dolar karşılığıdır (1 ${esc(S.quote)} ≈ $${S.usd.toPrecision(4)}); hücrenin üzerine gelince ${esc(S.quote)} tutarı görünür.</div>`;
      wh += `<div>"Ulaşmak için": fiyatı o duvara getirmek için gereken piyasa ${'alım/satım'} tutarı (aradaki tüm emirler). "Yemek için": duvar dahil. "Yenirse fiyat": duvar bitince görünen ilk fiyat. Emirler her an iptal edilebilir: "Durum" sütunu duvarın yaşını, ne kadarının işlemle yendiğini ve ne kadarının iptal edildiğini gösterir.</div>`;
      const evs = S.events.slice(-6).reverse();
      if (evs.length) wh += '<div><b>Son duvar olayları:</b> ' + evs.map(e => `${E.timeStr(e.t)} ${e.side} ${fp(e.price)} ${MU(e.notional)} → ${{ pulled: '<span class="wt">işlemsiz çekildi</span>', eaten: 'yendi', iceberg: 'iceberg?', appeared: 'belirdi' }[e.kind]}`).join(' · ') + '</div>';
      setH($('walls'), wh);

      // derinlik
      let dh = '<table><tr><th>Hareket</th><th>Yukarı itmek için alım</th><th>Aşağı itmek için satım</th></tr>';
      for (const b of [0.25, 0.5, 1, 2, 5]) dh += `<tr><td>±%${b}</td><td class="up">${MU(E.bandNotional(A, mid, b, true))}</td><td class="dn">${MU(E.bandNotional(B, mid, b, false))}</td></tr>`;
      setH($('depth'), dh + '</table><div>Görünen defterden hesaplanır; gizli emirler ve yenilenen emirler dahil değildir.</div>');

      // etki
      const f = S.fit;
      if (!f) setH($('imp'), S.kl.length ? 'Etki modeli için yeterli 1 dk mum yok.' : 'Mumlar yükleniyor…');
      else {
        const c = calib(), q100 = S.usd > 0 ? 100000 / S.usd : 100000;
        const imp = E.impactOf(f.model, f.lam * c.lambdaMult, q100), bookImp = (E.marketImpact(A, q100).nextBest / mid - 1) * 100, ratio = imp / bookImp;
        setH($('imp'), `Model: son ${f.n} dk'lık 1 dk mumlar, ${f.model === 'sqrt' ? 'karekök' : 'doğrusal'} etki, R² ${f.r2.toFixed(2)} ${f.r2 < 0.05 ? '<span class="wt">(zayıf: fiyatı akıştan çok başka şeyler oynatıyor)</span>' : ''}<br>
<b>$100K net alım</b> (1 dk içinde) ≈ <b class="up">${E.pct(imp, 3)}</b> · $100K net satım ≈ <b class="dn">${E.pct(-imp, 3)}</b><br>
Defter aynı alım için anlık ${E.pct(bookImp, 3)} diyor → gerçekleşen/defter oranı ${isFinite(ratio) ? ratio.toFixed(2) : '-'} ${isFinite(ratio) ? (ratio < 0.6 ? '(defter hızla yenileniyor, duvarlar göründüğünden güçlü)' : ratio > 1.5 ? '(gerçek likidite görünenden ince)' : '(uyumlu)') : ''}<br>
Akış kalıcılığı ρ=${f.rho.toFixed(2)} (bir dakikanın akışı sonraki dakikada ${f.rho > 0.15 ? 'devam etme' : 'sönme'} eğiliminde) · 1 dk volatilite σ=%${f.sigma1m.toFixed(3)} · tipik dakikalık akış ${M(f.medAbsFlow)}<br>
Öğrenilen ayarlar (${c.n} sonuçtan): λ×${c.lambdaMult.toFixed(2)}, akış×${c.flowMult.toFixed(2)}, volatilite×${c.volMult.toFixed(2)}, defter ${c.imbCoef.toFixed(2)}, trend ${c.trendCoef.toFixed(2)}`);
      }

      // tahminler
      const mine = PREDS.filter(p => p.sym === S.sym && p.mkt === S.mkt);
      let ph = '<table><tr><th>Ufuk</th><th>Kayıt</th><th>Yön</th><th>Beklenen</th><th>Aralık (≈%68)</th><th>P(↑)</th><th>Ana etken</th><th>Kalan</th></tr>';
      const now = Date.now();
      for (const h of E.HORIZONS) {
        const p = [...mine].reverse().find(x => x.h === h && !x.ev);
        if (!p) { ph += `<tr><td>${h} dk</td><td colspan="7" class="mu">${S.fit ? 'sırada' : 'model hazır değil'}</td></tr>`; continue; }
        const drv = [['akış', p.flowImp], ['defter', p.imbTerm], ['trend', p.trendTerm]].sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))[0];
        const P0 = x => fp(p.p0 * (1 + x / 100));
        ph += `<tr><td>${h} dk</td><td class="mu">${E.timeStr(p.t0).slice(0, 5)} @ ${fp(p.p0)}</td><td class="${p.dir === 'YUKARI' ? 'up' : p.dir === 'AŞAĞI' ? 'dn' : 'mu'}"><b>${p.dir}</b></td><td>${P0(p.exp)} (${E.pct(p.exp)})</td><td>${P0(p.lo)}–${P0(p.hi)}</td><td>%${Math.round(p.pUp * 100)}</td><td>${p.capped ? 'duvar ' + fp(p.capped.price) : drv[0] + ' ' + E.pct(drv[1], 3)}</td><td>${Math.max(0, Math.round((p.due - now) / 1000))} sn</td></tr>`;
      }
      setH($('pred'), ph + '</table><div>Aralık ≈ 1σ (%68). "Duvar" = beklenen akış yol üstündeki duvarı yemeye yetmiyor, hedef duvarda kesildi. Kayıtlar tarayıcıda saklanır; sayfa kapalıyken dolan tahminler sonradan 1 dk mumlardan yaklaşık değerlendirilir.</div>');

      // sonuçlar
      const st = E.stats(mine);
      let rh = '<table><tr><th>Ufuk</th><th>n</th><th>Tuttu</th><th>Kısmen</th><th>Tutmadı</th><th>Yön isabeti</th><th>Ort. hata</th></tr>';
      const pc0 = x => (isFinite(x) ? '%' + Math.round(x * 100) : '-');
      for (const h of E.HORIZONS) { const s = st.byH[h]; rh += `<tr><td>${h} dk</td><td>${s.n}</td><td class="up">${pc0(s.tuttu)}</td><td class="wt">${pc0(s.kismen)}</td><td class="dn">${pc0(s.tutmadi)}</td><td>${pc0(s.dirAcc)}</td><td>${isFinite(s.mae) ? '%' + s.mae.toFixed(3) : '-'}</td></tr>`; }
      rh += '</table>';
      const lastDone = mine.filter(p => p.ev && p.ev.status !== 'İPTAL').slice(-8).reverse();
      rh += lastDone.length ? '<table><tr><th>Saat</th><th>Ufuk</th><th>Sonuç</th><th>Beklenen → Gerçek</th><th>Neden</th></tr>' + lastDone.map(p => {
        const r = p.ev.reasons[0], icon = { TUTTU: '<span class="up">✓</span>', KISMEN: '<span class="wt">~</span>', TUTMADI: '<span class="dn">✗</span>' }[p.ev.status];
        return `<tr><td>${E.timeStr(p.t0)}</td><td>${p.h} dk</td><td>${icon} ${p.ev.status}</td><td>${E.pct(p.exp)} → <b class="${cls(p.ev.act)}">${E.pct(p.ev.act)}</b></td><td style="white-space:normal;text-align:left">${r ? esc(r.text).slice(0, 90) : '-'}</td></tr>`;
      }).join('') + '</table>' : '<div>Henüz sonuçlanan tahmin yok (ilk sonuç 1 dk sonra).</div>';
      if (st.n && st.n < 30) rh += '<div class="wt">Az örnek: isabet oranlarına en az 30-50 sonuçtan sonra güven.</div>';
      setH($('res'), rh);

      // günlük
      if (logDirty) {
        logDirty = false;
        const list = cfg.allSyms ? PREDS : mine;
        const model = f ? `${S.sym} ${S.mkt === 'futures' ? 'VADELİ' : 'SPOT'}: ${f.model === 'sqrt' ? 'karekök' : 'doğrusal'} etki, R² ${f.r2.toFixed(3)}, ρ ${f.rho.toFixed(2)}, 1 dk σ %${f.sigma1m.toFixed(3)}, tipik dakikalık akış ${M(f.medAbsFlow)}, ${f.n} mum` : '';
        $('log').value = E.formatLog(list, { onlyMiss: cfg.onlyMiss, limit: 25, calib: cfg.allSyms ? null : calib(), model, scope: cfg.allSyms ? 'tüm coinler' : S.sym + ' ' + S.mkt });
      }
    }

    /* ---------- yaşam döngüsü ---------- */
    function teardown() {
      if (!S) return;
      S.alive = false;
      S.timers.forEach(t => clearInterval(t));
      try { if (S.ws) S.ws.close(); } catch (e) { /* */ }
      S = null;
    }
    async function start(d) {
      teardown();
      S = newState(d);
      const my = S;
      logDirty = true;
      try { await loadInfo(); } catch (e) {
        my.err = e.status === 451 ? 'Binance bu bağlantının bulunduğu ülkeden ' + (my.mkt === 'futures' ? 'vadeli' : '') + ' veriyi engelliyor (HTTP 451). Türkiye\'den normal çalışır; VPN açıksa kapatmayı dene.'
          : 'Sembol bilgisi alınamadı: ' + e.message + '. Bu sayfa desteklenmiyor olabilir.';
        return;
      }
      if (S !== my) return;
      loadUsd(); loadKlines(); pollBtc();
      connectWs();
      my.timers.push(
        setInterval(() => { if (S === my) wallTick(); }, 1000),
        setInterval(() => { if (S === my) maybePredict(false); }, 5000),
        setInterval(() => { if (S === my) loadKlines(); }, 120000),
        setInterval(() => { if (S === my) pollBtc(); }, 10000),
        setInterval(() => { if (S === my) loadUsd(); }, 300000),
        setInterval(() => {
          if (S !== my) return;
          const cut = Date.now() - 150000;
          while (my.trades.length && my.trades[0].T < cut) my.trades.shift();
          const scut = Math.floor((Date.now() - 50 * 60000) / 1000);
          for (const k of my.secs.keys()) { if (k < scut) my.secs.delete(k); else break; }
        }, 5000)
      );
    }

    let lastUrl = '', lastKey = '';
    setInterval(() => {
      if (document.body && !document.getElementById('obi')) build();
      if (location.href !== lastUrl) {
        lastUrl = location.href;
        const d = detect(), key = d ? d.mkt + ':' + d.sym : '';
        if (key !== lastKey) { lastKey = key; if (d) start(d); else teardown(); }
      }
      try { render(); } catch (e) { console.error('[OBI] render', e); }
    }, 1000);
    setInterval(() => { resolveTick().catch(e => console.error('[OBI] resolve', e)); }, 5000);
    console.log('[OBI] Emir Defteri Etki Modeli v' + E.VERSION + ' yüklendi');
  })();
}
