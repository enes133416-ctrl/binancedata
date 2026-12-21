/* Ortak yardımcılar: saf matematik ve biçimlendirme. Tarayıcıda window/self.BFA.util,
 * Node'da require('./util.js') olarak yüklenir. Ağ ve DOM kullanmaz. */
(function (root, factory) {
  const mod = factory();
  root.BFA = root.BFA || {};
  root.BFA.util = mod;
  if (typeof module === 'object' && module.exports) module.exports = mod;
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
  const isNum = (x) => typeof x === 'number' && isFinite(x);
  const tanh = Math.tanh;
  const sum = (a) => { let s = 0; for (const x of a) s += x; return s; };
  const mean = (a) => (a.length ? sum(a) / a.length : null);
  const sign = (x) => (x > 0 ? 1 : x < 0 ? -1 : 0);
  const pctChange = (a, b) => (isNum(a) && isNum(b) && a !== 0 ? (b - a) / a * 100 : null);

  function stdev(a) {
    if (a.length < 2) return null;
    const m = mean(a);
    let s = 0;
    for (const x of a) s += (x - m) * (x - m);
    return Math.sqrt(s / (a.length - 1));
  }

  function quantile(a, q) {
    if (!a.length) return null;
    const s = a.slice().sort((x, y) => x - y);
    const pos = clamp(q, 0, 1) * (s.length - 1);
    const lo = Math.floor(pos), hi = Math.ceil(pos);
    return s[lo] + (s[hi] - s[lo]) * (pos - lo);
  }
  const median = (a) => quantile(a, 0.5);

  /** Yüzde sıralaması: x, a dizisinin yüzde kaçından büyük (0..1). */
  function percentRank(a, x) {
    if (!a.length) return null;
    let n = 0;
    for (const v of a) if (v < x) n++;
    return n / a.length;
  }

  function emaSeries(vals, n) {
    if (vals.length < n || n <= 0) return [];
    const k = 2 / (n + 1);
    let prev = 0;
    for (let i = 0; i < n; i++) prev += vals[i];
    prev /= n;
    const out = new Array(n - 1).fill(null);
    out.push(prev);
    for (let i = n; i < vals.length; i++) {
      prev = vals[i] * k + prev * (1 - k);
      out.push(prev);
    }
    return out;
  }
  const lastOf = (a) => (a && a.length ? a[a.length - 1] : null);
  const lastEma = (vals, n) => lastOf(emaSeries(vals, n));

  function smaSeries(vals, n) {
    const out = [];
    let s = 0;
    for (let i = 0; i < vals.length; i++) {
      s += vals[i];
      if (i >= n) s -= vals[i - n];
      out.push(i >= n - 1 ? s / n : null);
    }
    return out;
  }

  /** Lojistik fonksiyon. */
  const sigmoid = (z) => 1 / (1 + Math.exp(-z));

  /** Softmax (sayısal olarak kararlı). */
  function softmax(arr) {
    const m = Math.max(...arr);
    const e = arr.map((x) => Math.exp(x - m));
    const s = sum(e);
    return e.map((x) => x / s);
  }

  /** Fiyat adımından ondalık sayısı. */
  function decimals(tick) {
    if (!tick) return 6;
    const s = tick.toString();
    if (s.includes('e-')) return parseInt(s.split('e-')[1], 10);
    const i = s.indexOf('.');
    return i < 0 ? 0 : s.replace(/0+$/, '').length - i - 1;
  }

  function fmtPrice(p, dec) {
    if (!isNum(p)) return '—';
    return p.toFixed(dec == null ? (p >= 1000 ? 1 : p >= 1 ? 4 : 6) : dec);
  }
  function fmtPct(x, d = 2, plus = true) {
    if (!isNum(x)) return '—';
    return (plus && x > 0 ? '+' : '') + x.toFixed(d) + '%';
  }
  function fmtUsd(x) {
    if (!isNum(x)) return '—';
    const a = Math.abs(x);
    const s = a >= 1e9 ? (a / 1e9).toFixed(2) + 'B' : a >= 1e6 ? (a / 1e6).toFixed(2) + 'M' : a >= 1e3 ? (a / 1e3).toFixed(1) + 'K' : a.toFixed(0);
    return (x < 0 ? '-' : '') + '$' + s;
  }
  function fmtTime(ts) {
    if (!isNum(ts)) return '—';
    const d = new Date(ts);
    const p = (n) => String(n).padStart(2, '0');
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }
  function tzLabel() {
    const o = -new Date().getTimezoneOffset() / 60;
    return 'UTC' + (o >= 0 ? '+' : '') + o;
  }

  /** Sıralı (t artan) dizide t >= ts olan ilk indeks. */
  function lowerBound(arr, ts, key = 't') {
    let lo = 0, hi = arr.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (arr[mid][key] < ts) lo = mid + 1; else hi = mid;
    }
    return lo;
  }

  return {
    clamp, isNum, tanh, sum, mean, sign, pctChange, stdev, quantile, median, percentRank,
    emaSeries, lastEma, lastOf, smaSeries, sigmoid, softmax, decimals,
    fmtPrice, fmtPct, fmtUsd, fmtTime, tzLabel, lowerBound,
  };
});
