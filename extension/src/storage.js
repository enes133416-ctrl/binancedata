/* Kalıcı depolama: tahmin kayıtları IndexedDB'de (eklentinin tüm sekmeleri ortak kullanır),
 * ayarlar/kalibrasyon chrome.storage.local'da (yoksa localStorage). */
(function (root, factory) {
  const mod = factory(root);
  root.BFA = root.BFA || {};
  root.BFA.storage = mod;
  if (typeof module === 'object' && module.exports) module.exports = mod;
})(typeof self !== 'undefined' ? self : globalThis, function (root) {
  'use strict';

  const DB = 'bfa', STORE = 'preds', MAX_RECORDS = 300000;
  let dbp = null;

  function db() {
    if (dbp) return dbp;
    dbp = new Promise((resolve, reject) => {
      const r = root.indexedDB.open(DB, 1);
      r.onupgradeneeded = () => {
        const s = r.result.createObjectStore(STORE, { keyPath: 'id' });
        s.createIndex('t', 't');
      };
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
    return dbp;
  }

  async function addRecords(list) {
    if (!list.length) return;
    const d = await db();
    await new Promise((resolve, reject) => {
      const tx = d.transaction(STORE, 'readwrite');
      const s = tx.objectStore(STORE);
      for (const r of list) s.put(r);
      tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
    });
  }

  async function allRecords() {
    const d = await db();
    return new Promise((resolve, reject) => {
      const tx = d.transaction(STORE, 'readonly');
      const q = tx.objectStore(STORE).index('t').getAll();
      q.onsuccess = () => resolve(q.result || []);
      q.onerror = () => reject(q.error);
    });
  }

  async function count() {
    const d = await db();
    return new Promise((resolve) => {
      const q = d.transaction(STORE, 'readonly').objectStore(STORE).count();
      q.onsuccess = () => resolve(q.result); q.onerror = () => resolve(0);
    });
  }

  /** En eski kayıtları siler (üst sınırı aşınca). */
  async function trim() {
    const n = await count();
    if (n <= MAX_RECORDS) return;
    const d = await db();
    await new Promise((resolve) => {
      const tx = d.transaction(STORE, 'readwrite');
      let left = n - MAX_RECORDS;
      const cur = tx.objectStore(STORE).index('t').openCursor();
      cur.onsuccess = () => { const c = cur.result; if (c && left-- > 0) { c.delete(); c.continue(); } };
      tx.oncomplete = resolve; tx.onerror = resolve;
    });
  }

  async function clearRecords() {
    const d = await db();
    await new Promise((resolve) => { const tx = d.transaction(STORE, 'readwrite'); tx.objectStore(STORE).clear(); tx.oncomplete = resolve; tx.onerror = resolve; });
  }

  const hasChrome = () => typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local;

  async function getKV(key, def) {
    if (hasChrome()) {
      const v = await chrome.storage.local.get(key);
      return v[key] === undefined ? def : v[key];
    }
    try { const v = root.localStorage.getItem('bfa.' + key); return v ? JSON.parse(v) : def; } catch { return def; }
  }

  async function setKV(key, val) {
    if (hasChrome()) return chrome.storage.local.set({ [key]: val });
    try { root.localStorage.setItem('bfa.' + key, JSON.stringify(val)); } catch { /* dolu */ }
  }

  return { addRecords, allRecords, count, trim, clearRecords, getKV, setKV, MAX_RECORDS };
});
