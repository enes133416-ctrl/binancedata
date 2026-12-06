/* Forward test: tahminleri kaydedip gerçekte ne olduğunu ölçer.
 *
 * Her `every` saniyede bir, hazır olan her coin için o anki skor, yön, plan (hedef/stop %)
 * ve bileşenler kaydedilir. Sonra canlı fiyattan:
 *   - 1/3/5/15 dk sonraki fiyat değişimi (yön isabeti, ortalama "kenar")
 *   - 15 dk içinde önce hedefe mi stopa mı değdiği ve ne kadar sürede (plan isabeti, süre tahmini)
 * ölçülür. Sonuçlar bu tarayıcıda saklanır; CSV indirilebilir.
 * app.js'teki global'leri kullanır (coins, bySym, S, load, save, $, pc, cls, fmtTime, fmtDT, esc).
 */
'use strict';

const FT = (() => {
  const HORIZONS = [1, 3, 5, 15];           // dakika
  const WINDOW = 15 * 60e3;                 // hedef/stop izleme süresi
  const BUCKETS = [[0, 20], [20, 40], [40, 60], [60, 101]];
  const THRESHOLDS = [30, 40, 50, 60, 70];
  const COMP_KEYS = ['flow30', 'flow120', 'book', 'micro', 'm1', 'm3', 'm5', 't15', 'deriv'];
  const MAX = 10000; // ~8 saat (localStorage sınırı)

  const st = {
    on: load('ft.on', true),
    every: load('ft.every', 30),
    since: load('ft.since', Date.now()),
    samples: load('ft.samples', []),
    last: 0,
    dirty: false,
  };
  // Sayfa kapalıyken yarım kalmış örnekler: ölçülemedi, at.
  st.samples = st.samples.filter((x) => x.done || Date.now() - x.t < WINDOW + 60e3);

  function sample(now) {
    for (const c of coins) {
      const ev = c.ev;
      if (!ev || !ev.ready || !c.last) continue;
      const d = ev.side === 'LONG' ? 1 : ev.side === 'SHORT' ? -1 : 0;
      const comps = {};
      for (const k of COMP_KEYS) comps[k] = Math.round((ev.comps[k] || 0) * 100);
      st.samples.push({
        t: now, s: c.sym, m: c.mkt, sc: ev.score, d, p: c.last,
        tp: +ev.targetPct.toFixed(4), sl: +ev.stopPct.toFixed(4), ok: ev.rrOk && !ev.slow ? 1 : 0,
        tMin: +ev.tMin.toFixed(2), tMid: +ev.tMid.toFixed(2), tMax: +ev.tMax.toFixed(2),
        c: comps, f: {}, hi: 0, lo: 0, tpT: null, slT: null, lp: Math.floor(now / 1000) * 1000 + 1000, done: 0,
      });
    }
    if (st.samples.length > MAX) st.samples.splice(0, st.samples.length - MAX);
    st.dirty = true;
  }

  function update(now) {
    for (const x of st.samples) {
      if (x.done) continue;
      const c = bySym[x.s];
      if (!c) continue;
      // Örnekten sonraki saniyelik mumlar: en yüksek / en düşük ve hedef-stop dokunuşu.
      // lp = işlenecek ilk saniye; süren saniye bir sonraki turda yeniden işlenir (idempotent).
      let i = c.sec.length - 1;
      while (i >= 0 && c.sec[i].t >= x.lp) i--;
      for (let j = i + 1; j < c.sec.length; j++) {
        const k = c.sec[j];
        if (k.t > x.t + WINDOW) break;
        const hi = (k.h - x.p) / x.p * 100, lo = (k.l - x.p) / x.p * 100;
        if (hi > x.hi) x.hi = hi;
        if (lo < x.lo) x.lo = lo;
        if (x.d && x.tpT == null && x.slT == null) {
          const fav = x.d > 0 ? hi : -lo, adv = x.d > 0 ? -lo : hi;
          const el = k.t + 1000 - x.t;
          // Aynı saniyede ikisi de olduysa ihtiyatlı davran: stop önce sayılır.
          if (adv >= x.sl) x.slT = el;
          else if (fav >= x.tp) x.tpT = el;
        }
      }
      const lastSec = c.sec[c.sec.length - 1];
      if (lastSec && lastSec.t > x.lp) x.lp = lastSec.t;
      for (const h of HORIZONS) {
        if (x.f[h] == null && now - x.t >= h * 60e3) x.f[h] = +((c.last - x.p) / x.p * 100).toFixed(4);
      }
      if (x.f[15] != null) { x.done = 1; st.dirty = true; }
    }
  }

  function onTick(now) {
    if (st.on && now - st.last >= st.every * 1000) {
      st.last = now;
      sample(now);
    }
    update(now);
  }

  // ------------------------------------------------------------------ istatistik
  const zOf = (k, n) => (n ? (k - n / 2) / Math.sqrt(n / 4) : 0);

  /** Bir plana göre sonuç: 'tp' | 'sl' | 'to' (15 dk doldu) ve net getiri (fiyat %, komisyon sonrası). */
  function outcome(x, fee) {
    if (x.tpT != null) return { r: 'tp', net: x.tp - fee, min: x.tpT / 60e3 };
    if (x.slT != null) return { r: 'sl', net: -x.sl - fee, min: x.slT / 60e3 };
    return { r: 'to', net: (x.f[15] || 0) * x.d - fee, min: null };
  }

  function stats(filter = () => true) {
    const fee = 2 * S.takerFee;
    const all = st.samples.filter((x) => filter(x));
    const out = { total: all.length, pending: all.filter((x) => !x.done).length, horizons: {}, buckets: [], thresholds: [], coins: [], comps: [], eta: null };
    const dirDone = (h) => all.filter((x) => x.d && x.f[h] != null);
    for (const h of HORIZONS) {
      const xs = dirDone(h);
      const hit = xs.filter((x) => Math.sign(x.f[h]) === x.d).length;
      const flat = xs.filter((x) => x.f[h] === 0).length;
      const edge = xs.length ? xs.reduce((a, x) => a + x.f[h] * x.d, 0) / xs.length : null;
      out.horizons[h] = { n: xs.length, hit, flat, acc: xs.length - flat ? hit / (xs.length - flat) * 100 : null, edge, z: zOf(hit, xs.length - flat) };
    }
    for (const [a, b] of BUCKETS) {
      const row = { label: b > 100 ? `${a}+` : `${a}-${b - 1}`, h: {} };
      for (const h of HORIZONS) {
        const xs = dirDone(h).filter((x) => Math.abs(x.sc) >= a && Math.abs(x.sc) < b && x.f[h] !== 0);
        const hit = xs.filter((x) => Math.sign(x.f[h]) === x.d).length;
        row.h[h] = { n: xs.length, acc: xs.length ? hit / xs.length * 100 : null, edge: xs.length ? xs.reduce((s, x) => s + x.f[h] * x.d, 0) / xs.length : null };
      }
      out.buckets.push(row);
    }
    // Eşik senaryoları: o eşikte sinyal verilseydi (plan uygun olanlar), 15 dk içinde ne olurdu?
    for (const th of THRESHOLDS) {
      const xs = all.filter((x) => x.done && x.d && x.ok && Math.abs(x.sc) >= th);
      const o = xs.map((x) => outcome(x, fee));
      const tp = o.filter((r) => r.r === 'tp').length, sl = o.filter((r) => r.r === 'sl').length;
      out.thresholds.push({ th, n: xs.length, tp, sl, to: xs.length - tp - sl, net: xs.length ? o.reduce((a, r) => a + r.net, 0) / xs.length : null });
    }
    // Süre tahmini: hedefe ulaşanlarda gerçek süre / tahmin
    const hits = all.filter((x) => x.d && x.tpT != null && x.slT == null);
    if (hits.length) {
      const ratios = hits.map((x) => (x.tpT / 60e3) / x.tMid).sort((a, b) => a - b);
      const inRange = hits.filter((x) => x.tpT / 60e3 >= x.tMin * 0.999 && x.tpT / 60e3 <= x.tMax).length;
      out.eta = { n: hits.length, median: ratios[Math.floor(ratios.length / 2)], inRange: inRange / hits.length * 100, avgActual: hits.reduce((a, x) => a + x.tpT / 60e3, 0) / hits.length, avgPred: hits.reduce((a, x) => a + x.tMid, 0) / hits.length };
    }
    for (const c of coins) {
      const xs = dirDone(5).filter((x) => x.s === c.sym && x.f[5] !== 0);
      const strong = xs.filter((x) => Math.abs(x.sc) >= 40);
      const hit = xs.filter((x) => Math.sign(x.f[5]) === x.d).length;
      const sh = strong.filter((x) => Math.sign(x.f[5]) === x.d).length;
      const moves = all.filter((x) => x.s === c.sym && x.done).map((x) => Math.max(x.hi, -x.lo));
      out.coins.push({ sym: c.sym, n: xs.length, acc: xs.length ? hit / xs.length * 100 : null, nS: strong.length, accS: strong.length ? sh / strong.length * 100 : null,
        edge: xs.length ? xs.reduce((a, x) => a + x.f[5] * x.d, 0) / xs.length : null,
        reach: moves.length ? moves.filter((m) => m >= 0.5).length / moves.length * 100 : null });
    }
    // Bileşenler: bileşen tek başına güçlüyken (|x|>=30) 5 dk yönü doğru mu?
    const d5 = all.filter((x) => x.f[5] != null && x.f[5] !== 0);
    for (const k of COMP_KEYS) {
      const xs = d5.filter((x) => Math.abs(x.c[k]) >= 30);
      const hit = xs.filter((x) => Math.sign(x.f[5]) === Math.sign(x.c[k])).length;
      out.comps.push({ k, n: xs.length, acc: xs.length ? hit / xs.length * 100 : null, z: zOf(hit, xs.length) });
    }
    return out;
  }

  /** Sonuçlardan düz Türkçe çıkarımlar. */
  function findings(r) {
    const f = [];
    const h5 = r.horizons[5];
    if (!h5 || h5.n < 30) { f.push('Henüz yeterli veri yok: anlamlı sonuç için 5 dk ufkunda en az 30-50 sonuçlanmış tahmin gerekiyor (yaklaşık 15-20 dk).'); return f; }
    const sig = (z) => (Math.abs(z) >= 1.96 ? 'istatistiksel olarak anlamlı' : 'yazı-turadan ayırt edilemiyor');
    for (const h of [1, 5, 15]) {
      const x = r.horizons[h];
      if (x.n >= 20) f.push(`${h} dk yön isabeti %${x.acc.toFixed(1)} (${x.n} tahmin, ${sig(x.z)}); ortalama tahmin yönünde hareket ${pc(x.edge, 3)}.`);
    }
    const strong = r.buckets[r.buckets.length - 1].h[5], weak = r.buckets[0].h[5];
    if (strong.n >= 10 && weak.n >= 10) {
      f.push(strong.acc > weak.acc + 3
        ? `Skor yükseldikçe isabet artıyor (|skor|≥60: %${strong.acc.toFixed(0)}, <20: %${weak.acc.toFixed(0)}). Skor anlamlı bir güç ölçüsü.`
        : `Yüksek skorlar düşük skorlardan daha isabetli değil (|skor|≥60: %${strong.acc.toFixed(0)}, <20: %${weak.acc.toFixed(0)}). Skor ölçeği düzeltilmeli.`);
    }
    const best = r.thresholds.filter((t) => t.n >= 5).sort((a, b) => b.net - a.net)[0];
    if (best) f.push(`En iyi eşik bu veride ±${best.th}: ${best.n} sinyal, %${(best.tp / best.n * 100).toFixed(0)} hedef, ortalama net ${pc(best.net, 3)} (20x: ${pc(best.net * 20, 1)}).`);
    const neg = r.thresholds.filter((t) => t.n >= 5 && t.net < 0).map((t) => '±' + t.th);
    if (neg.length) f.push(`Komisyon sonrası zararda kalan eşikler: ${neg.join(', ')}.`);
    if (r.eta && r.eta.n >= 5) {
      f.push(r.eta.median > 1.3 ? `Süre tahmini iyimser: hedefler tahminden ~${r.eta.median.toFixed(1)} kat geç geliyor.` :
        r.eta.median < 0.7 ? `Süre tahmini kötümser: hedefler tahminden hızlı geliyor (oran ${r.eta.median.toFixed(2)}).` :
          `Süre tahmini tutarlı (gerçek/tahmin medyanı ${r.eta.median.toFixed(2)}, aralık içinde %${r.eta.inRange.toFixed(0)}).`);
    }
    const comps = r.comps.filter((c) => c.n >= 30).sort((a, b) => b.acc - a.acc);
    if (comps.length >= 2) {
      const good = comps.filter((c) => c.z >= 1.96).map((c) => `${E.LABELS[c.k]} %${c.acc.toFixed(0)}`);
      const bad = comps.filter((c) => c.acc < 50).map((c) => `${E.LABELS[c.k]} %${c.acc.toFixed(0)}`);
      if (good.length) f.push(`İşe yarayan göstergeler: ${good.join(', ')}.`);
      if (bad.length) f.push(`Ters çalışan göstergeler (ağırlığı düşürülmeli ya da ters çevrilmeli): ${bad.join(', ')}.`);
    }
    const slow = r.coins.filter((c) => c.reach != null && c.reach < 20).map((c) => c.sym.replace('USDT', ''));
    if (slow.length) f.push(`15 dk içinde %0,5 hareketi nadiren gören coinler: ${slow.join(', ')}.`);
    f.push('Not: örnekler 30 sn arayla alındığı için birbirine bağımlıdır; anlamlılık testi iyimserdir. Karar için birkaç günlük veri gerekir.');
    return f;
  }

  // ------------------------------------------------------------------ görünüm
  const accCell = (v, n) => (v == null ? '<td class="muted">—</td>' : `<td class="${v >= 55 ? 'up' : v < 48 ? 'dn' : ''}" title="${n} tahmin">%${v.toFixed(0)} <small class="muted">${n}</small></td>`);
  const edgeCell = (v) => `<td class="num ${cls(v)}">${v == null ? '—' : pc(v, 3)}</td>`;

  function render() {
    const box = $('#forward');
    if (!box) return;
    const r = stats();
    const mins = Math.round((Date.now() - st.since) / 60e3);
    box.innerHTML = `
      <div class="jstats">
        <div><b>${st.on ? '● Kayıtta' : '❚❚ Durdu'}</b><span>${mins} dk önce başladı · her ${st.every} sn</span></div>
        <div><b>${r.total}</b><span>tahmin (${r.pending} sonuç bekliyor)</span></div>
        ${[1, 5, 15].map((h) => `<div><b class="${r.horizons[h].acc >= 55 ? 'up' : r.horizons[h].acc < 48 ? 'dn' : ''}">${r.horizons[h].acc != null ? '%' + r.horizons[h].acc.toFixed(1) : '—'}</b><span>${h} dk yön isabeti (${r.horizons[h].n})</span></div>`).join('')}
      </div>
      <h4>Bulgular</h4><ul class="findings">${findings(r).map((x) => `<li>${esc(x)}</li>`).join('')}</ul>
      <h4>Yön isabeti: skor gücüne göre <small class="muted">(%50 = yazı-tura; kenar = tahmin yönündeki ortalama fiyat hareketi)</small></h4>
      <table class="jt"><tr><th>|Skor|</th>${HORIZONS.map((h) => `<th>${h} dk isabet</th><th>${h} dk kenar</th>`).join('')}</tr>
        ${r.buckets.map((b) => `<tr><td>${b.label}</td>${HORIZONS.map((h) => accCell(b.h[h].acc, b.h[h].n) + edgeCell(b.h[h].edge)).join('')}</tr>`).join('')}
        <tr><td><b>Tümü</b></td>${HORIZONS.map((h) => accCell(r.horizons[h].acc, r.horizons[h].n) + edgeCell(r.horizons[h].edge)).join('')}</tr></table>
      <h4>Eşik senaryoları <small class="muted">(bu eşikte sinyal verilseydi, 15 dk içinde önce hedef mi stop mu; komisyon ${(2 * S.takerFee).toFixed(2)}% dahil)</small></h4>
      <table class="jt"><tr><th>Eşik</th><th>Sinyal</th><th>Hedef ✅</th><th>Stop ❌</th><th>Süre doldu ⌛</th><th>Ort. net fiyat %</th><th>${S.lev}x marjin</th></tr>
        ${r.thresholds.map((t) => `<tr class="${t.th === S.threshold ? 'cur' : ''}"><td>±${t.th}${t.th === S.threshold ? ' (şu an)' : ''}</td><td>${t.n}</td><td>${t.n ? `${t.tp} (%${(t.tp / t.n * 100).toFixed(0)})` : '—'}</td><td>${t.sl}</td><td>${t.to}</td>${edgeCell(t.net)}<td class="num ${cls(t.net)}">${t.net == null ? '—' : pc(t.net * S.lev, 1)}</td></tr>`).join('')}</table>
      <h4>Süre tahmini</h4>
      ${r.eta ? `<p>Hedefe ulaşan ${r.eta.n} tahminde: ortalama gerçek süre <b>${r.eta.avgActual.toFixed(1)} dk</b>, ortalama tahmin <b>${r.eta.avgPred.toFixed(1)} dk</b>, gerçek/tahmin medyanı <b>${r.eta.median.toFixed(2)}</b>, tahmin aralığına düşen <b>%${r.eta.inRange.toFixed(0)}</b>.</p>` : '<p class="muted">Henüz hedefe ulaşan tahmin yok.</p>'}
      <h4>Coin bazında <small class="muted">(5 dk ufku)</small></h4>
      <table class="jt"><tr><th>Coin</th><th>İsabet (tümü)</th><th>İsabet (|skor|≥40)</th><th>Ort. kenar</th><th>15 dk'da %0,5 görme oranı</th></tr>
        ${r.coins.map((c) => `<tr><td>${c.sym}</td>${accCell(c.acc, c.n)}${accCell(c.accS, c.nS)}${edgeCell(c.edge)}<td>${c.reach == null ? '—' : '%' + c.reach.toFixed(0)}</td></tr>`).join('')}</table>
      <h4>Göstergeler <small class="muted">(gösterge tek başına güçlüyken |değer|≥30, 5 dk sonraki yönü bildi mi?)</small></h4>
      <table class="jt"><tr><th>Gösterge</th><th>İsabet</th><th>z</th></tr>
        ${r.comps.map((c) => `<tr><td>${E.LABELS[c.k]}</td>${accCell(c.acc, c.n)}<td class="num">${c.n ? c.z.toFixed(1) : '—'}</td></tr>`).join('')}</table>`;
    $('#ftToggle').textContent = st.on ? 'Durdur' : 'Başlat';
  }

  function csv() {
    const cols = ['time', 'symbol', 'market', 'score', 'dir', 'price', 'tp_pct', 'sl_pct', 'plan_ok', 'eta_min', 'eta_mid', 'eta_max', 'ret_1m', 'ret_3m', 'ret_5m', 'ret_15m', 'max_up', 'max_down', 'tp_hit_min', 'sl_hit_min', ...COMP_KEYS];
    const rows = st.samples.filter((x) => x.done).map((x) => [new Date(x.t).toISOString(), x.s, x.m, x.sc, x.d, x.p, x.tp, x.sl, x.ok, x.tMin, x.tMid, x.tMax, x.f[1], x.f[3], x.f[5], x.f[15], x.hi.toFixed(4), x.lo.toFixed(4),
      x.tpT != null ? (x.tpT / 60e3).toFixed(2) : '', x.slT != null ? (x.slT / 60e3).toFixed(2) : '', ...COMP_KEYS.map((k) => x.c[k])].join(','));
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([[cols.join(',')].concat(rows).join('\n')], { type: 'text/csv' }));
    a.download = 'forward-test.csv';
    a.click();
  }

  function bind() {
    $('#ftToggle').addEventListener('click', () => { st.on = !st.on; save('ft.on', st.on); render(); });
    $('#ftCsv').addEventListener('click', csv);
    $('#ftClear').addEventListener('click', () => {
      if (!confirm('Forward test kayıtları silinsin mi?')) return;
      st.samples = []; st.since = Date.now(); save('ft.since', st.since); save('ft.samples', st.samples); render();
    });
    const ev = $('#ftEvery');
    ev.value = st.every;
    ev.addEventListener('change', () => { const v = Math.max(5, parseInt(ev.value, 10) || 30); st.every = v; save('ft.every', v); });
  }

  bind();
  setInterval(() => onTick(Date.now()), 1000);
  setInterval(() => { if (st.dirty) { save('ft.samples', st.samples); st.dirty = false; } }, 10000);
  setInterval(() => { if (!$('#tabForward').hidden) render(); }, 2000);
  document.addEventListener('click', (e) => { if (e.target.closest('[data-tab="tabForward"]')) setTimeout(render, 0); });
  window.addEventListener('beforeunload', () => save('ft.samples', st.samples));
  return { st, stats, findings, render, sample, update, outcome };
})();
window.FT = FT;
