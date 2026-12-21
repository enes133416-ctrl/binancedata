/* Çevrimdışı doğrulamanın kısa özeti (ayrıntı: docs/VALIDATION.md). Sayılar defaultModel.js'teki doğrulama sonuçlarından okunur. */
(function () {
  const m = self.BFA && self.BFA.defaultModel;
  if (!m || !m.validation) { self.BFA_OFFLINE_VALIDATION = null; return; }
  const p = (x) => (x * 100).toFixed(1) + '%';
  const parts = Object.entries(m.validation).map(([h, v]) => {
    const loso = Object.values(v.loso || {}).map((r) => r.dirHit).filter((x) => x != null);
    const lo = loso.length ? ` (coin dışarıda bırakma ${p(Math.min(...loso))}–${p(Math.max(...loso))})` : '';
    return `${h}: ${v.time ? p(v.time.dirHit) : '—'}${lo}`;
  });
  self.BFA_OFFLINE_VALIDATION = {
    summary: `${m.symbols.join(', ')} · ${m.days[0]} … ${m.days[m.days.length - 1]} gerçek Binance geçmiş verisi (aggTrades, bookDepth, metrics). ` +
      `Örneklem dışı yön isabeti (yatay sonuçlar hariç, %50 = yazı-tura): ${parts.join(' · ')}. ` +
      `Olasılıklar taban oranlarına yakın; eşiği geçen LONG/SHORT sinyali çok seyrek ve 0.08% maliyet sonrası kârlı çıkmadı. ` +
      `Bu yüzden panel çoğu zaman WAIT / NO TRADE üretir. Duvar/spoofing ve canlı mark/funding/likidasyon akışı geçmiş veride yok, doğrulanmadı.`,
  };
})();
