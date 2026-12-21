/* Servis çalışanı (MV3). Veri akışı ve analiz panel sayfasında çalışır; burada yalnızca:
 *  - araç çubuğu düğmesi: Binance Futures sekmesinde paneli gösterir/gizler, başka yerde paneli
 *    ayrı sekmede açar
 *  - kurulumda varsayılanları yazar
 * Hiçbir emir gönderilmez, API anahtarı istenmez, özel (private) uç nokta kullanılmaz. */
'use strict';

const FUTURES_URL = /^https:\/\/www\.binance\.com\/([a-z-]+\/)?futures\//i;

chrome.action.onClicked.addListener(async (tab) => {
  if (tab && tab.url && FUTURES_URL.test(tab.url)) {
    try {
      await chrome.tabs.sendMessage(tab.id, { type: 'bfa-toggle' });
      return;
    } catch {
      // içerik betiği henüz yüklenmemiş (sekme eklenti kurulmadan önce açılmış): enjekte et
      try {
        await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
        return;
      } catch { /* izin yoksa ayrı sekmede aç */ }
    }
  }
  const m = tab && tab.url ? tab.url.match(/\/futures\/([A-Z0-9]+)/i) : null;
  chrome.tabs.create({ url: chrome.runtime.getURL('panel.html') + (m ? '?symbol=' + m[1].toUpperCase() : '') });
});

chrome.runtime.onInstalled.addListener(async () => {
  const v = await chrome.storage.local.get('settings');
  if (!v.settings) await chrome.storage.local.set({ settings: {} });
});
