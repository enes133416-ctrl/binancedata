/* Kaldıraç sıralaması: saf fonksiyonlar (tarayıcı + Node testleri).
 * Aynı mantık Python tarafında binance_mcp/market.py içindeki max_leverage_ranking'de var.
 */
(function (root) {
  'use strict';

  // brackets: /fapi/v1/leverageBracket cevabı, info: /fapi/v1/exchangeInfo, tickers: /fapi/v1/ticker/24hr
  function rank(brackets, info, tickers, quote) {
    const perps = {};
    for (const s of (info && info.symbols) || []) {
      if (s.status === 'TRADING' && s.contractType === 'PERPETUAL') perps[s.symbol] = s;
    }
    const tick = {};
    for (const t of tickers || []) tick[t.symbol] = t;
    const q = quote && quote !== 'ALL' ? quote.toUpperCase() : null;
    const rows = [];
    for (const b of brackets || []) {
      const s = perps[b.symbol];
      const tiers = (b.brackets || []).map((x) => ({
        leverage: Number(x.initialLeverage),
        floor: Number(x.notionalFloor || 0),
        cap: Number(x.notionalCap),
        mmr: Number(x.maintMarginRatio || 0),
      }));
      if (!s || !tiers.length || (q && s.quoteAsset !== q)) continue;
      tiers.sort((a, c) => c.leverage - a.leverage);
      const t = tick[b.symbol] || {};
      rows.push({
        symbol: b.symbol,
        base: s.baseAsset,
        quote: s.quoteAsset,
        maxLeverage: tiers[0].leverage,
        capAtMax: tiers[0].cap,
        volume: Number(t.quoteVolume || 0),
        last: t.lastPrice != null ? Number(t.lastPrice) : null,
        change: t.priceChangePercent != null ? Number(t.priceChangePercent) : null,
        tiers,
      });
    }
    rows.sort((a, c) => c.maxLeverage - a.maxLeverage || c.volume - a.volume);
    return rows;
  }

  function errorText(status, body) {
    const code = body && body.code;
    if (status === 451) return 'Binance bu bölgeden vadeli işlem erişimini engelliyor (HTTP 451).';
    if (code === -2015 || code === -2014 || status === 401)
      return 'API anahtarı geçersiz, IP kısıtlaması bu cihazı kapsamıyor ya da "Okuma" izni kapalı.';
    if (code === -1022) return 'İmza hatalı: Secret Key yanlış girilmiş olabilir.';
    if (code === -1021) return 'Saat farkı çok büyük: telefonun saatini otomatik yapın.';
    return 'Binance hata döndürdü (HTTP ' + status + ')' + (body && body.msg ? ': ' + body.msg : '');
  }

  const L = { rank, errorText };
  root.Leverage = L;
  if (typeof module !== 'undefined' && module.exports) module.exports = L;
})(typeof window !== 'undefined' ? window : globalThis);
