/* Panel uygulaması: veri akışını başlatır, her saniye analiz eder, tahminleri kaydeder, sekmeleri yönetir.
 * panel.html hem Binance sayfasına gömülü (iframe, ?embed=1) hem de ayrı sekmede çalışır. */
(async function () {
  'use strict';
  const B = self.BFA, U = B.util, D = B.direction, DB = B.dashboard, ST = B.storage;
  const params = new URLSearchParams(location.search);
  const embed = params.get('embed') === '1';
  document.body.classList.toggle('embed', embed);

  const DEF_SETTINGS = Object.assign({}, D.DEFAULT_SETTINGS, { minQuoteVol: 20e6, maxScanSpreadBps: 8, focus: 30, rotate: 10, scanEverySec: 60, recordEverySec: 5 });
  let settings = Object.assign({}, DEF_SETTINGS, await ST.getKV('settings', {}));
  let model = await ST.getKV('model', null); // {weights, calib:{key: model}, applied}

  const rest = new B.marketData.RestClient();
  let feed = null, sym = null, ctx = null, lastRes = null, tab = 'analysis', startErr = null, detailsOpen = false;
  const queue = [];
  const tracker = new B.backtest.PredictionTracker({ everyMs: settings.recordEverySec * 1000, onResolved: (r) => queue.push(...r) });
  const scanner = new B.scanner.Scanner(rest, scanOpts());
  const scanState = { running: false, progress: '', timer: null };
  const valState = { wf: null, count: 0 };

  const $ = (s) => document.querySelector(s);
  const view = $('#view');

  function scanOpts() { return { minQuoteVol: +settings.minQuoteVol, maxSpreadBps: +settings.maxScanSpreadBps, focus: +settings.focus, rotate: +settings.rotate }; }

  function modelCtx() {
    const out = { weights: null, calib: null };
    if (model && model.weights) out.weights = Object.assign({}, D.DEFAULT_WEIGHTS, model.weights);
    if (model && model.calib) {
      out.calib = {};
      for (const k in model.calib) if (model.calib[k]) out.calib[k] = new B.calibration.Calibrator(Object.assign({}, model.calib[k], { ready: true }));
    }
    return out;
  }

  function normSym(s) {
    s = String(s || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!s) return null;
    if (!/(USDT|USDC|BUSD)$/.test(s)) s += 'USDT';
    return s;
  }

  async function setSymbol(s) {
    s = normSym(s);
    if (!s || s === sym) return;
    if (feed) feed.stop();
    sym = s; lastRes = null; startErr = null;
    $('#sym').value = s;
    document.title = s + ' · Yön Analizi';
    const m = modelCtx();
    ctx = { tracker: new B.orderBook.WallTracker(), monitor: new B.supportResistance.LevelMonitor(), weights: m.weights, calib: m.calib, settings };
    feed = new B.marketData.MarketFeed(s, { rest });
    const my = feed;
    render();
    try { await my.start(); } catch (e) {
      if (feed !== my) return;
      startErr = e.message || String(e);
      if (/451/.test(startErr)) startErr += '. Binance vadeli verisi bu bağlantının bulunduğu ülkeden engelleniyor olabilir (VPN açıksa kapatmayı deneyin).';
      render();
    }
  }

  function statusLine() {
    if (!feed) return '';
    const s = feed.socketStatus().map((x) => `${x.name}: ${x.status}`).join(' · ');
    const e = feed.errors.length ? ` · son hata: ${feed.errors[feed.errors.length - 1].where} ${feed.errors[feed.errors.length - 1].msg}` : '';
    return `${s} · REST ağırlık ${rest.usedWeight()}/2400${e}`;
  }

  function tick() {
    const now = Date.now();
    if (feed && feed.state && !startErr) {
      const st = feed.state;
      try {
        lastRes = D.analyze(st, now, ctx);
      } catch (e) { console.error(e); lastRes = { ready: false, why: 'analiz hatası: ' + e.message, quality: st.quality(now), ts: now, symbol: sym }; }
      const p = st.lastPrice();
      if (p) {
        tracker.onPrice(sym, p, now);
        const p30 = st.sec.length > 31 ? st.sec[st.sec.length - 31].c : null;
        tracker.record(lastRes, now, p, p30 ? (p - p30) / p30 * 100 : null);
      }
    }
    if (tab === 'analysis') render();
  }

  async function flush() {
    if (!queue.length) return;
    const list = queue.splice(0, queue.length);
    try { await ST.addRecords(list); valState.count += list.length; if (Math.random() < 0.05) await ST.trim(); } catch (e) { console.warn('kayıt yazılamadı', e); }
  }

  // ------------------------------------------------------------------ çizim
  function render() {
    const scrollY = window.scrollY;
    if (tab === 'analysis') {
      if (startErr) view.innerHTML = `<div class="card"><span class="coin">${DB.esc(sym)}</span><div class="dn" style="margin-top:6px">Veri başlatılamadı: ${DB.esc(startErr)}</div></div>`;
      else view.innerHTML = DB.analysis(lastRes || (feed && feed.state ? null : { ready: false, why: 'bağlanıyor…', symbol: sym, ts: Date.now(), quality: { level: 'degraded', issues: [] } }), { symbol: sym, status: statusLine() });
      const d = view.querySelector('details');
      if (d) d.open = detailsOpen;
    } else if (tab === 'scan') view.innerHTML = DB.scan(scanner.lists(10), scanner.lastCycle, scanState);
    else if (tab === 'validation') {
      view.innerHTML = DB.validation({
        count: valState.count, pending: tracker.pending.length, wf: valState.wf,
        canCal: !!(valState.wf && Object.values(valState.wf).some((w) => w && w.ok && w.calibrator.ready)),
        canW: !!(valState.wf && Object.values(valState.wf).some((w) => w && w.ok && w.weightsImprove)),
        applied: model && model.applied, offline: offlineNote(),
      });
    } else if (tab === 'settings') view.innerHTML = DB.settings(settings);
    window.scrollTo(0, scrollY);
  }

  function offlineNote() {
    const o = self.BFA_OFFLINE_VALIDATION;
    if (!o) return '';
    return `<div class="card"><b>Geçmiş veriyle çevrimdışı doğrulama</b><div class="small mut" style="margin-top:4px">${DB.esc(o.summary)}</div></div>`;
  }

  // ------------------------------------------------------------------ tarama
  async function scanLoop() {
    if (!scanState.running) return;
    try {
      await scanner.cycle((d, n) => { scanState.progress = `${d}/${n}`; if (tab === 'scan') render(); }, settings);
    } catch (e) { scanner.lastCycle = Object.assign({}, scanner.lastCycle || { t: Date.now(), ms: 0, eligible: 0, filtered: 0, scanned: 0 }, { errors: [e.message] }); }
    scanState.progress = '';
    if (tab === 'scan') render();
    if (scanState.running) scanState.timer = setTimeout(scanLoop, Math.max(30, +settings.scanEverySec) * 1000);
  }

  // ------------------------------------------------------------------ doğrulama
  async function runWF() {
    view.querySelector('[data-act="wf-run"]').textContent = 'Hesaplanıyor…';
    await flush();
    const recs = await ST.allRecords();
    valState.count = recs.length;
    const wf = {};
    const w0 = (model && model.weights) ? Object.assign({}, D.DEFAULT_WEIGHTS, model.weights) : D.DEFAULT_WEIGHTS;
    for (const h of D.HORIZONS) wf[h.key] = B.backtest.walkForward(recs.filter((r) => r.h === h.key), { folds: 5, defaultWeights: w0[h.key] });
    valState.wf = wf;
    render();
  }

  async function applyCal() {
    const calib = {};
    for (const k in valState.wf) { const w = valState.wf[k]; if (w && w.ok && w.calibrator.ready) calib[k] = w.calibrator.toJSON(); }
    model = Object.assign({}, model || {}, { calib });
    model.applied = describe(model);
    await ST.setKV('model', model);
    const m = modelCtx(); if (ctx) { ctx.calib = m.calib; }
    render();
  }
  async function applyWeights() {
    const weights = Object.assign({}, (model && model.weights) || D.DEFAULT_WEIGHTS);
    for (const k in valState.wf) { const w = valState.wf[k]; if (w && w.ok && w.weightsImprove && w.weights) weights[k] = w.weights; }
    // Ağırlık değişince eski kalibrasyon geçersiz: kaldır, yeni kayıtlarla tekrar kalibre edilmeli.
    model = { weights, calib: null };
    model.applied = describe(model);
    await ST.setKV('model', model);
    const m = modelCtx(); if (ctx) { ctx.weights = m.weights; ctx.calib = null; }
    render();
  }
  function describe(m) {
    const parts = [];
    parts.push(m.weights ? 'optimize ağırlıklar' : 'varsayılan ağırlıklar');
    parts.push(m.calib && Object.keys(m.calib).length ? `kalibrasyon (${Object.keys(m.calib).join(', ')})` : 'kalibrasyon yok');
    return parts.join(', ') + ' · ' + new Date().toLocaleString('tr-TR');
  }

  async function exportCSV() {
    await flush();
    const recs = await ST.allRecords();
    const blob = new Blob([B.backtest.toCSV(recs)], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `tahminler-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }

  // ------------------------------------------------------------------ olaylar
  $('.tabs').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-tab]');
    if (!b) return;
    tab = b.dataset.tab;
    document.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('on', x === b));
    if (tab === 'validation') ST.count().then((n) => { valState.count = n; render(); });
    render();
  });
  $('#go').addEventListener('click', () => setSymbol($('#sym').value));
  $('#sym').addEventListener('keydown', (e) => { if (e.key === 'Enter') setSymbol($('#sym').value); });
  view.addEventListener('toggle', (e) => { if (e.target.tagName === 'DETAILS') detailsOpen = e.target.open; }, true);
  view.addEventListener('click', async (e) => {
    const row = e.target.closest('tr[data-sym]');
    if (row) {
      setSymbol(row.dataset.sym);
      tab = 'analysis';
      document.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('on', x.dataset.tab === 'analysis'));
      if (embed) parent.postMessage({ type: 'bfa-open', symbol: row.dataset.sym }, 'https://www.binance.com');
      render();
      return;
    }
    const act = e.target.closest('[data-act]');
    if (!act) return;
    const a = act.dataset.act;
    if (a === 'scan-toggle') {
      scanState.running = !scanState.running;
      clearTimeout(scanState.timer);
      if (scanState.running) scanLoop();
      render();
    } else if (a === 'wf-run') runWF();
    else if (a === 'csv') exportCSV();
    else if (a === 'clear') { if (confirm('Tüm tahmin kayıtları silinsin mi?')) { await ST.clearRecords(); valState.count = 0; valState.wf = null; render(); } }
    else if (a === 'apply-cal') applyCal();
    else if (a === 'apply-w') applyWeights();
    else if (a === 'reset-model') { model = null; await ST.setKV('model', null); if (ctx) { ctx.weights = null; ctx.calib = null; } render(); }
    else if (a === 'settings-reset') { settings = Object.assign({}, DEF_SETTINGS); await ST.setKV('settings', {}); applySettings(); render(); }
  });
  view.addEventListener('change', async (e) => {
    const k = e.target.dataset && e.target.dataset.set;
    if (!k) return;
    const v = +e.target.value;
    if (!isFinite(v)) return;
    settings[k] = v;
    const diff = {};
    for (const key in settings) if (settings[key] !== DEF_SETTINGS[key]) diff[key] = settings[key];
    await ST.setKV('settings', diff);
    applySettings();
  });
  function applySettings() {
    tracker.everyMs = settings.recordEverySec * 1000;
    Object.assign(scanner.o, scanOpts());
    if (ctx) ctx.settings = settings;
  }

  // Gömülü moddaysa Binance sayfasındaki sembol değişimini dinle.
  window.addEventListener('message', (e) => {
    if (e.origin !== 'https://www.binance.com') return;
    const d = e.data;
    if (d && d.type === 'bfa-symbol' && d.symbol) setSymbol(d.symbol);
  });

  setInterval(tick, 1000);
  setInterval(flush, 10000);
  setInterval(() => tracker.dropStale(Date.now()), 60000);
  window.addEventListener('beforeunload', () => { flush(); });
  ST.count().then((n) => { valState.count = n; }).catch(() => {});
  setSymbol(params.get('symbol') || (await ST.getKV('lastSymbol', 'BTCUSDT')));
  const saveSym = setInterval(() => { if (sym) ST.setKV('lastSymbol', sym); }, 15000);
  void saveSym;
})();
