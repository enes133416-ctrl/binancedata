/* Panel arayüzü: analiz sonucunu, tarama listelerini ve doğrulama metriklerini HTML'e çevirir.
 * Yalnızca çizim yapar; veri ve olaylar app.js'te. */
(function (root, factory) {
  const node = typeof module === 'object' && module.exports;
  const U = node ? require('./util.js') : root.BFA.util;
  const D = node ? require('./directionEngine.js') : root.BFA.direction;
  const mod = factory(U, D);
  root.BFA = root.BFA || {};
  root.BFA.dashboard = mod;
  if (node) module.exports = mod;
})(typeof self !== 'undefined' ? self : globalThis, function (U, D) {
  'use strict';

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const DIR_TR = { UP: 'Yukarı', DOWN: 'Aşağı', SIDEWAYS: 'Yatay' };
  const dirCls = (d) => (d === 'UP' ? 'up' : d === 'DOWN' ? 'dn' : 'side');
  const arrow = (d) => (d === 'UP' ? '▲' : d === 'DOWN' ? '▼' : '◆');
  const vCls = (v) => (v.startsWith('LONG') ? 'v-LONG' : v.startsWith('SHORT') ? 'v-SHORT' : v === 'WAIT' ? 'v-WAIT' : 'v-NO');
  const pct0 = (x) => (U.isNum(x) ? Math.round(x * 100) + '%' : '—');
  const HZ_CLS = {
    POSSIBLE_FREE_FALL: 'h-dn', SUPPORT_BREAKDOWN: 'h-dn', SUPPORT_WEAKENING: 'h-dn', LONG_SQUEEZE: 'h-dn', SELLER_ABSORPTION: 'h-dn',
    SUPPORT_HOLDING: 'h-up', SHORT_SQUEEZE: 'h-up', BUYER_ABSORPTION: 'h-up', BREAKOUT_UP: 'h-up',
    FALSE_BREAKOUT: 'h-info', LIQUIDITY_TRAP: 'h-info', MOMENTUM_REVERSAL: 'h-info',
  };

  function meter(v, color) {
    const x = U.clamp(v || 0, 0, 100);
    return `<div class="meter"><i style="width:${x}%;background:${color}"></i></div>`;
  }
  function riskColor(v) { return v >= 65 ? 'var(--dn)' : v >= 40 ? 'var(--warn)' : 'var(--up)'; }

  function cbar(score, rel) {
    const v = U.clamp(score, -1, 1), w = Math.abs(v) * 50, left = v >= 0 ? 50 : 50 - w;
    return `<div class="cbar" title="güvenilirlik ${Math.round(rel * 100)}%"><i style="left:${left}%;width:${w}%;background:${v >= 0 ? 'var(--up)' : 'var(--dn)'};opacity:${0.35 + 0.65 * rel}"></i></div>`;
  }

  function zone(z, dec) {
    if (!z) return '—';
    return `${U.fmtPrice(z.lo, dec)} – ${U.fmtPrice(z.hi, dec)}`;
  }

  function analysis(res, info = {}) {
    if (!res) return '<div class="card mut">Veri bekleniyor…</div>';
    const dec = res.features && res.features.tick ? U.decimals(res.features.tick) : undefined;
    const q = res.quality || { level: 'stale', issues: [] };
    const head = `<div class="card"><div class="row"><span class="coin">${esc(res.symbol || info.symbol || '')}</span>
      <span class="big">${U.fmtPrice(res.price, dec)}</span></div>
      <div class="row small"><span class="mut">Veri: ${U.fmtTime(res.ts)} (${U.tzLabel()})${res.mark ? ' · mark ' + U.fmtPrice(res.mark, dec) : ''}</span>
      <span class="badge q-${q.level}">${q.level === 'ok' ? 'veri canlı' : q.level === 'degraded' ? 'kısmi veri' : 'veri eski'}</span></div>
      ${q.issues.length ? `<div class="small warn">⚠ ${esc(q.issues.map((x) => x.msg).join(' · '))}</div>` : ''}</div>`;
    if (!res.ready) return head + `<div class="card mut">Analiz hazır değil: ${esc(res.why || 'veri yükleniyor')}</div>`;

    const v = res.verdict;
    const hz = res.horizons;
    const anyCal = Object.values(hz).some((h) => h.calibrated);
    const f = res.features;
    const flow = f.flow, ob = f.ob, sr = f.sr, vol = f.vol, oi = f.oi;
    const mom = res.cats.priceStructure.score > 0.1 ? ['Pozitif', 'up'] : res.cats.priceStructure.score < -0.1 ? ['Negatif', 'dn'] : ['Nötr', 'side'];
    const cvd = flow && flow.ok ? (flow.cvdSign > 0 ? ['Pozitif', 'up'] : flow.cvdSign < 0 ? ['Negatif', 'dn'] : ['Nötr', 'side']) : ['—', ''];
    const imb = ob && ob.ok ? ob.pressure * 100 : null;

    const verdict = `<div class="card"><div class="row"><span class="mut">FINAL ANALYSIS</span><span class="mut small">güven ${v.conf != null ? v.conf : '—'}/100</span></div>
      <div class="row" style="margin-top:4px"><span class="verdict ${vCls(v.decision)}">${esc(v.decision)}</span>
      <span>Kısa vade: <b class="${dirCls(res.overallDir)}">${arrow(res.overallDir)} ${res.overallDir}</b></span></div>
      <div class="small mut" style="margin-top:4px">${esc(v.reasons.join(' · '))}</div></div>`;

    const rows = D.HORIZONS.map((h) => {
      const x = hz[h.key];
      const t = `UP ${pct0(x.up)} · DOWN ${pct0(x.down)} · YATAY ${pct0(x.side)} · skor ${(x.S * 100).toFixed(0)} · yatay eşiği ±%${x.thrPct.toFixed(3)}`;
      return `<div class="hz" title="${esc(t)}"><span class="lbl">${h.label}</span><b class="${dirCls(x.dir)}">${arrow(x.dir)} ${DIR_TR[x.dir]}</b>
        <div class="pbar"><i class="pu" style="width:${x.up * 100}%"></i><i class="ps" style="width:${x.side * 100}%"></i><i class="pd" style="width:${x.down * 100}%"></i></div>
        <span class="small mut" title="güven">${x.confidence}</span></div>`;
    }).join('');
    const horizons = `<div class="card"><div class="row"><span class="mut">YÖN (30 sn · 1 · 3 · 5 dk)</span><span class="small ${anyCal ? 'up' : 'warn'}">${anyCal ? 'kalibre olasılık' : 'model skoru (kalibre değil)'}</span></div>
      ${rows}<div class="small mut">Çubuk: <span class="up">yukarı</span> / yatay / <span class="dn">aşağı</span>. Sağdaki sayı güven (0-100).</div></div>`;

    const bp = flow && flow.ok ? flow.buyPressure : null;
    const kv = (k, val, cls = '') => `<div class="kv"><span>${k}</span><b class="${cls}">${val}</b></div>`;
    const metrics = `<div class="card"><div class="grid2">
      ${kv('BUY PRESSURE', U.isNum(bp) ? Math.round(bp) + '%' : '—', 'up')}${kv('SELL PRESSURE', U.isNum(bp) ? Math.round(100 - bp) + '%' : '—', 'dn')}
      ${kv('ORDER BOOK IMB.', U.isNum(imb) ? (imb > 0 ? '+' : '') + Math.round(imb) + '%' : '—', imb > 0 ? 'up' : imb < 0 ? 'dn' : '')}${kv('CVD', cvd[0] + (flow && flow.approx ? ' ~' : ''), cvd[1])}
      ${kv('MOMENTUM', mom[0], mom[1])}${kv('VOLATILITY', vol && vol.ok ? vol.volLabel : '—')}
      ${kv('REJİM', vol && vol.ok ? esc(vol.regime) : '—')}${kv('BÜYÜK OYUNCU', res.bigPlayers.side, res.bigPlayers.side === 'ALIŞ' ? 'up' : res.bigPlayers.side === 'SATIŞ' ? 'dn' : '')}
      </div>
      <div style="margin-top:6px">${kv('SUPPORT LEVEL', zone(sr && sr.support, dec), 'up')}${kv('RESISTANCE LEVEL', zone(sr && sr.resistance, dec), 'dn')}
      ${kv('Sonraki destek', zone(sr && sr.support2, dec))}</div>
      <div class="grid2" style="margin-top:6px">
        <div><div class="row"><span class="mut">SUPPORT STRENGTH</span><b>${res.supportStrength != null ? res.supportStrength : '—'}</b></div>${meter(res.supportStrength, 'var(--up)')}</div>
        <div><div class="row"><span class="mut">BREAKDOWN RISK</span><b>${res.breakdownRisk}</b></div>${meter(res.breakdownRisk, riskColor(res.breakdownRisk))}</div>
        <div><div class="row"><span class="mut">Yukarı kırılım</span><b>${res.breakoutChance}</b></div>${meter(res.breakoutChance, 'var(--info)')}</div>
        <div><div class="row"><span class="mut">CONFIDENCE</span><b>${v.conf != null ? v.conf : '—'}</b></div>${meter(v.conf, 'var(--info)')}</div>
      </div>
      <div class="small mut" style="margin-top:6px">${oi && oi.ok ? `Funding ${U.isNum(oi.fundingPct) ? oi.fundingPct.toFixed(4) + '%' : '—'} · OI 15dk ${U.fmtPct(oi.oiChg15)} · L/S ${U.isNum(oi.globalLS) ? oi.globalLS.toFixed(2) : '—'} · likidasyon 5dk L ${U.fmtUsd(oi.liqLongUsd5m)} / S ${U.fmtUsd(oi.liqShortUsd5m)}` : 'OI/funding verisi yok'}</div></div>`;

    const hzList = res.hazards.length ? res.hazards.map((h) => `<div class="chip ${HZ_CLS[h.code] || ''}"><b>${esc(h.label)}</b> <span class="mut small">${h.severity}</span>
      ${h.evidence && h.evidence.length ? `<div class="ev">${esc(h.evidence.filter(Boolean).join(' · '))}</div>` : ''}${hazardHistory(h.code)}</div>`).join('') : '<span class="mut small">Özel durum tespit edilmedi.</span>';
    const hazards = `<div class="card"><div class="mut" style="margin-bottom:4px">ÖZEL DURUMLAR</div><div class="chips">${hzList}</div></div>`;

    const text = `<div class="card"><div class="mut" style="margin-bottom:4px">ANALİZ RAPORU</div><div class="text">${esc(res.text)}</div></div>`;

    const cats = D.CATS.map((k) => `<div class="cat"><span class="small">${D.CAT_LABELS[k]}</span>${cbar(res.cats[k].score, res.cats[k].rel)}<span class="small mut">${(res.cats[k].score * 100).toFixed(0)}</span></div>`).join('');
    const walls = ob && ob.ok && ob.full ? [...ob.walls.bid.map((w) => ['Alış', w]), ...ob.walls.ask.map((w) => ['Satış', w])]
      .map(([s, w]) => `<tr><td class="${s === 'Alış' ? 'up' : 'dn'}">${s}</td><td>${U.fmtPrice(w.p, dec)}</td><td>${U.fmtUsd(w.usd)}</td><td>${w.distPct.toFixed(2)}%</td><td>x${w.mult ? w.mult.toFixed(0) : '—'}</td><td>${w.ageMs != null ? Math.round(w.ageMs / 1000) + ' sn' : '—'}</td></tr>`).join('') : '';
    const liq = f.liq;
    const detail = `<div class="card"><details><summary>Kategori puanları ve defter ayrıntısı</summary>
      <div style="margin-top:6px">${cats}</div>
      ${walls ? `<table style="margin-top:6px"><tr><th>Duvar</th><th>Fiyat</th><th>Büyüklük</th><th>Uzaklık</th><th>Medyan</th><th>Yaş</th></tr>${walls}</table>` : '<div class="small mut">Tam defter yok.</div>'}
      ${liq && liq.ok && liq.cancelRateBid !== undefined ? `<div class="small mut" style="margin-top:4px">60 sn: alış duvarı iptal ${U.fmtUsd(liq.bidPulledUsd)} / tüketilen ${U.fmtUsd(liq.bidConsumedUsd)} · satış duvarı iptal ${U.fmtUsd(liq.askPulledUsd)} / tüketilen ${U.fmtUsd(liq.askConsumedUsd)} · spoofing şüphesi alış ${pct0(liq.spoofBid)} satış ${pct0(liq.spoofAsk)} (kesin değil)</div>` : ''}
      ${flow && flow.ok && flow.large && flow.large.list && flow.large.list.length ? `<div class="small mut" style="margin-top:4px">Büyük işlemler (≥ ${U.fmtUsd(flow.large.thr)}): ${flow.large.list.map((x) => `<span class="${x.buy ? 'up' : 'dn'}">${U.fmtUsd(x.usd)}</span>`).join(' ')}</div>` : ''}
      </details></div>`;
    const status = info.status ? `<div class="status">${esc(info.status)}</div>` : '';
    return head + verdict + horizons + metrics + hazards + text + detail + status +
      '<div class="note">Analiz ve karar destek aracıdır; yatırım tavsiyesi değildir, emir gönderemez. Olasılıklar kalibre edilene kadar model skorudur.</div>';
  }

  function scanTable(rows, kind, dec) {
    if (!rows.length) return '<div class="small mut">Henüz sonuç yok.</div>';
    const head = kind === 'breakdown' ? '<tr><th>Coin</th><th>Fiyat</th><th>Risk</th><th>Skor</th><th>Karar</th></tr>' : '<tr><th>Coin</th><th>Fiyat</th><th>24s</th><th>Skor</th><th>Güven</th><th>Karar</th></tr>';
    const body = rows.map((r) => kind === 'breakdown'
      ? `<tr class="click" data-sym="${esc(r.sym)}"><td>${esc(r.sym)}</td><td>${U.fmtPrice(r.price)}</td><td style="color:${riskColor(r.breakdownRisk)}">${r.breakdownRisk}</td><td class="${r.score > 0 ? 'up' : 'dn'}">${(r.score * 100).toFixed(0)}</td><td>${esc(r.decision)}</td></tr>`
      : `<tr class="click" data-sym="${esc(r.sym)}"><td>${esc(r.sym)}</td><td>${U.fmtPrice(r.price)}</td><td class="${r.chg24 > 0 ? 'up' : 'dn'}">${U.fmtPct(r.chg24, 1)}</td><td class="${r.score > 0 ? 'up' : 'dn'}">${(r.score * 100).toFixed(0)}</td><td>${r.conf}</td><td>${esc(r.decision)}</td></tr>`).join('');
    return `<table>${head}${body}</table>`;
  }

  function scan(lists, cycle, state) {
    const c = cycle ? `Son tarama ${U.fmtTime(cycle.t)} · uygun ${cycle.eligible} sembol (filtrelenen ${cycle.filtered}) · analiz ${cycle.scanned}${cycle.deferred ? ` · bütçe nedeniyle ertelenen ${cycle.deferred}` : ''} · ${(cycle.ms / 1000).toFixed(1)} sn · ağırlık ${cycle.usedWeight}/2400` : 'Tarama başlatılmadı.';
    return `<div class="card"><div class="row"><b>Tüm USDT-M perpetual tarama</b><button class="btn pri" data-act="scan-toggle">${state.running ? 'Durdur' : 'Başlat'}</button></div>
      <div class="small mut" style="margin-top:4px">${esc(c)}${state.progress ? ` · ${esc(state.progress)}` : ''}</div>
      ${cycle && cycle.errors && cycle.errors.length ? `<div class="small warn">${esc(cycle.errors.slice(0, 3).join(' · '))}</div>` : ''}
      <div class="note" style="margin-top:6px">Tarama REST ile yapılır: canlı işlem akışı ve defter geçmişi yerine mum içi taker hacmi ve anlık defter kullanılır (daha düşük çözünürlük). Bir coine tıklayınca canlı analize geçer.</div></div>
      <div class="card"><b class="up">En güçlü yükseliş adayları</b>${scanTable(lists.up, 'up')}</div>
      <div class="card"><b class="dn">En güçlü düşüş adayları</b>${scanTable(lists.down, 'down')}</div>
      <div class="card"><b class="warn">En yüksek destek kırılım riski</b>${scanTable(lists.breakdown, 'breakdown')}</div>`;
  }

  function fmtM(m) {
    if (!m || !m.n) return '<td colspan="7" class="mut">—</td>';
    const p = (x) => (x == null ? '—' : (x * 100).toFixed(1) + '%');
    return `<td>${m.n}</td><td>${p(m.dirAccuracyNonSide)}</td><td>${p(m.falseSignalRate)}</td><td>${m.brier.toFixed(3)}</td><td>${p(m.perClass.UP.f1)}/${p(m.perClass.DOWN.f1)}/${p(m.perClass.SIDE.f1)}</td><td>${m.avgMFE == null ? '—' : m.avgMFE.toFixed(3)}</td><td>${m.avgMAE == null ? '—' : m.avgMAE.toFixed(3)}</td>`;
  }

  // Etiketin geçmiş veride (defaultModel.hazardStats, 1dk ufuk) sonrasında ne olduğu: yön iddiası değil, ölçülmüş sıklık.
  function hazardHistory(code) {
    const hs = self.BFA && self.BFA.defaultModel && self.BFA.defaultModel.hazardStats;
    const H = hs && hs['1m'];
    const c = H && H.codes[code];
    if (!c) return '';
    const p = (x) => (x * 100).toFixed(0) + '%';
    return `<div class="ev mut">Geçmişte (n=${c.n}, 1dk sonra): düşüş ${p(c.pDown)} / yükseliş ${p(c.pUp)} · sert düşüş ${p(c.pBigDrop)} (taban ${p(H.base.pBigDrop)})</div>`;
  }

  function validation(v) {
    const counts = `<div class="card"><div class="row"><b>Tahmin kayıtları</b><span class="mut">${v.count} sonuçlanmış · ${v.pending} bekleyen</span></div>
      <div class="small mut">Her 5 sn'de bir, açık olan coin için 4 zaman aralığının tahmini kaydedilir ve ufuk dolunca gerçek fiyatla sonuçlandırılır (başarısızlar dahil).</div>
      <div class="row" style="margin-top:6px;gap:4px;justify-content:flex-start"><button class="btn pri" data-act="wf-run">Walk-forward çalıştır</button>
      <button class="btn" data-act="csv">CSV indir</button><button class="btn" data-act="clear">Kayıtları sil</button></div></div>`;
    if (!v.wf) return counts + (v.offline || '');
    const rows = D.HORIZONS.map((h) => {
      const w = v.wf[h.key];
      if (!w || !w.ok) return `<tr><td>${h.label}</td><td colspan="7" class="mut">${esc(w ? w.why : '—')}</td></tr>`;
      return `<tr><td><b>${h.label}</b> ham</td>${fmtM(w.raw)}</tr><tr><td>kalibre</td>${fmtM(w.calibrated)}</tr>
        ${w.optimized ? `<tr><td>optimize</td>${fmtM(w.optimized)}</tr>` : ''}
        <tr><td class="mut">kıyas 30sn mom.</td>${fmtM(w.baseline.momentum30)}</tr>
        <tr><td colspan="8" class="small mut" style="text-align:left">Taban oran Brier ${w.baseline.brier == null ? '—' : w.baseline.brier.toFixed(3)} · kalibrasyon ${w.calibrator.ready ? '<span class="up">kullanılabilir</span>' : 'taban oranı geçemedi'} · optimize ağırlık ${w.weightsImprove ? '<span class="up">örneklem dışında daha iyi</span>' : 'iyileşme yok'}</td></tr>`;
    }).join('');
    return counts + `<div class="card"><b>Örneklem dışı (walk-forward) sonuçlar</b>
      <div style="overflow-x:auto"><table style="margin-top:4px"><tr><th></th><th>n</th><th>Yön isabeti*</th><th>Yanlış sinyal</th><th>Brier</th><th>F1 U/D/Y</th><th>MFE%</th><th>MAE%</th></tr>${rows}</table></div>
      <div class="small mut">*Yatay kapanan ufuklar hariç. Yanlış sinyal: tahminin tersine eşikten büyük hareket. Brier düşük = iyi.</div>
      <div class="row" style="margin-top:6px;gap:4px;justify-content:flex-start"><button class="btn" data-act="apply-cal" ${v.canCal ? '' : 'disabled'}>Kalibrasyonu uygula</button>
      <button class="btn" data-act="apply-w" ${v.canW ? '' : 'disabled'}>Optimize ağırlıkları uygula</button><button class="btn" data-act="reset-model">Varsayılana dön</button></div>
      <div class="small mut" style="margin-top:4px">Uygulanan: ${esc(v.applied || 'varsayılan ağırlıklar, kalibrasyon yok')}</div></div>` + (v.offline || '');
  }

  function settings(s) {
    const f = (k, label, step = 'any') => `<label class="set"><span>${label}</span><input type="number" step="${step}" data-set="${k}" value="${esc(s[k])}"></label>`;
    return `<div class="card"><b>Karar eşikleri</b>
      ${f('edgeMargin', 'Min. olasılık farkı P(yön)−P(ters)')}${f('minProb', 'Min. P(yön)')}${f('waitThreshold', 'WAIT için min. |skor| (kalibre değilken)')}
      ${f('requireCostEdge', 'Maliyet kontrolü (1 açık, 0 kapalı)', 1)}
      ${f('minConfidence', 'Min. güven (0-100)', 1)}${f('maxSpreadBps', 'Maks. spread (bps)')}${f('costPct', 'Gidiş-dönüş maliyet (%)')}</div>
      <div class="card"><b>Tarama</b>${f('minQuoteVol', 'Min. 24s hacim (USDT)', 1)}${f('maxScanSpreadBps', 'Maks. spread (bps)')}${f('focus', 'Öncelikli sembol sayısı', 1)}${f('rotate', 'Döngü başına sıradan sembol', 1)}${f('scanEverySec', 'Tarama aralığı (sn)', 1)}</div>
      <div class="card"><b>Kayıt</b>${f('recordEverySec', 'Tahmin kayıt aralığı (sn)', 1)}
      <div class="row"><span class="mut small">Değişiklikler hemen uygulanır.</span><button class="btn" data-act="settings-reset">Varsayılanlar</button></div></div>`;
  }

  return { analysis, scan, validation, settings, esc };
});
