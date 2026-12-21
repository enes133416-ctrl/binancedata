/* Binance Futures sayfasına sürüklenebilir, küçültülebilir analiz paneli ekler.
 * Panelin kendisi eklentinin panel.html sayfasıdır (iframe): veri bağlantıları ve analiz orada,
 * Binance sayfasının kodundan ve stilinden yalıtılmış olarak çalışır. Bu dosya yalnızca çerçeveyi,
 * sürükleme/küçültmeyi ve sayfadaki sembol değişimini yönetir. */
(function () {
  'use strict';
  if (window.top !== window || document.getElementById('bfa-host')) return;

  const W = 400, H = 680, HEAD = 28;
  const symFromUrl = () => {
    const m = location.pathname.match(/\/futures\/([A-Z0-9]+?)(?:[/?#]|$)/i);
    return m ? m[1].toUpperCase() : null;
  };
  let sym = symFromUrl();

  const host = document.createElement('div');
  host.id = 'bfa-host';
  host.style.cssText = `position:fixed;z-index:2147483646;top:80px;right:16px;width:${W}px;height:${H}px;`;
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `<style>
    .box{position:absolute;inset:0;display:flex;flex-direction:column;background:#0f1218;border:1px solid #2a3242;border-radius:8px;box-shadow:0 8px 28px rgba(0,0,0,.5);overflow:hidden;font:12px -apple-system,Segoe UI,Roboto,Arial,sans-serif}
    .head{height:${HEAD}px;display:flex;align-items:center;gap:6px;padding:0 8px;background:#161b24;color:#e6e9ef;cursor:move;user-select:none;border-bottom:1px solid #2a3242}
    .head b{flex:1;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .head button{background:none;border:0;color:#8a93a6;cursor:pointer;font-size:14px;width:22px;height:22px;border-radius:4px}
    .head button:hover{background:#2a3242;color:#fff}
    iframe{flex:1;border:0;width:100%;background:#0f1218}
    .grip{position:absolute;right:0;bottom:0;width:14px;height:14px;cursor:nwse-resize}
    .min iframe,.min .grip{display:none}
  </style>
  <div class="box"><div class="head"><b>⚡ Yön Analizi · <span id="s"></span></b><button id="m" title="Küçült">–</button><button id="x" title="Kapat">×</button></div>
  <iframe id="f" allow="clipboard-write"></iframe><div class="grip" id="g"></div></div>`;
  const $ = (id) => root.getElementById(id);
  const frame = $('f');
  frame.src = chrome.runtime.getURL('panel.html') + '?embed=1' + (sym ? '&symbol=' + encodeURIComponent(sym) : '');
  $('s').textContent = sym || '';

  let pos = { top: 80, left: null, w: W, h: H, min: false, hidden: false };
  const apply = () => {
    host.style.top = Math.max(0, Math.min(pos.top, innerHeight - HEAD)) + 'px';
    if (pos.left != null) { host.style.left = Math.max(0, Math.min(pos.left, innerWidth - 80)) + 'px'; host.style.right = 'auto'; }
    host.style.width = pos.w + 'px';
    host.style.height = (pos.min ? HEAD + 2 : pos.h) + 'px';
    root.querySelector('.box').classList.toggle('min', pos.min);
    $('m').textContent = pos.min ? '▢' : '–';
    host.style.display = pos.hidden ? 'none' : 'block';
  };
  const save = () => chrome.storage.local.set({ panelPos: pos });
  chrome.storage.local.get('panelPos').then((v) => { if (v.panelPos) pos = Object.assign(pos, v.panelPos, { hidden: false }); apply(); });

  // Sürükleme
  const head = root.querySelector('.head');
  head.addEventListener('pointerdown', (e) => {
    if (e.target.tagName === 'BUTTON') return;
    const r = host.getBoundingClientRect();
    const dx = e.clientX - r.left, dy = e.clientY - r.top;
    head.setPointerCapture(e.pointerId);
    frame.style.pointerEvents = 'none';
    const move = (ev) => { pos.left = ev.clientX - dx; pos.top = ev.clientY - dy; apply(); };
    const up = () => { head.removeEventListener('pointermove', move); head.removeEventListener('pointerup', up); frame.style.pointerEvents = ''; save(); };
    head.addEventListener('pointermove', move);
    head.addEventListener('pointerup', up);
  });
  // Boyutlandırma
  const grip = $('g');
  grip.addEventListener('pointerdown', (e) => {
    const sx = e.clientX, sy = e.clientY, w0 = pos.w, h0 = pos.h;
    grip.setPointerCapture(e.pointerId);
    frame.style.pointerEvents = 'none';
    const move = (ev) => { pos.w = Math.max(320, w0 + ev.clientX - sx); pos.h = Math.max(240, h0 + ev.clientY - sy); apply(); };
    const up = () => { grip.removeEventListener('pointermove', move); grip.removeEventListener('pointerup', up); frame.style.pointerEvents = ''; save(); };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', up);
  });
  $('m').addEventListener('click', () => { pos.min = !pos.min; apply(); save(); });
  $('x').addEventListener('click', () => { pos.hidden = true; apply(); });

  // Araç çubuğu düğmesi: göster/gizle
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === 'bfa-toggle') { pos.hidden = !pos.hidden; if (!pos.hidden) pos.min = false; apply(); }
  });

  // Binance tek sayfalı uygulama: URL değişince paneli yeni sembole geçir.
  setInterval(() => {
    const s = symFromUrl();
    if (s && s !== sym) {
      sym = s;
      $('s').textContent = s;
      frame.contentWindow.postMessage({ type: 'bfa-symbol', symbol: s }, new URL(chrome.runtime.getURL('')).origin);
    }
  }, 1000);
  // Panelden (tarama listesi) gelen "bu coini aç" isteği: başlığı güncelle.
  window.addEventListener('message', (e) => {
    if (e.source !== frame.contentWindow) return;
    if (e.data && e.data.type === 'bfa-open' && e.data.symbol) $('s').textContent = e.data.symbol;
  });

  document.documentElement.appendChild(host);
  apply();
})();
