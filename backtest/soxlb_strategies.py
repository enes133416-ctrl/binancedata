"""SOXLB 3 günlük 1m backtest: 5 strateji, her biri 1000 $.

Parametreler TAHMINLER.md'de veriye bakılmadan sabitlendi; burada değiştirilmez.
Kullanım: python3 -m backtest.soxlb_strategies data/soxl3gun/SOXLBUSDT_1m.csv --out backtest/sonuc
"""
from __future__ import annotations

import argparse
import csv
import json
import math
import os

FEE_SPOT = 0.001
FEE_FUT = 0.0005
SLIP = 0.0003
FUNDING_PER_BAR = 0.0001 / 480  # 8 saatte %0.01
MMR = 0.005
START = 1000.0


# ----------------------------------------------------------------- veri
def load(path: str) -> dict[str, list]:
    d: dict[str, list] = {k: [] for k in ("t", "o", "h", "l", "c", "v")}
    with open(path) as f:
        for r in csv.DictReader(f):
            d["t"].append(r["open_time_tr"])
            d["o"].append(float(r["open"]))
            d["h"].append(float(r["high"]))
            d["l"].append(float(r["low"]))
            d["c"].append(float(r["close"]))
            d["v"].append(float(r["volume"]))
    return d


def path(o: float, h: float, l: float, c: float) -> list[float]:
    """Mum içi fiyat yolu (yeşil: O-L-H-C, kırmızı: O-H-L-C)."""
    return [o, l, h, c] if c >= o else [o, h, l, c]


# ----------------------------------------------------------- indikatörler (nedensel)
NAN = float("nan")


def ema(x: list[float], n: int) -> list[float]:
    a = 2 / (n + 1)
    out, e = [], None
    for i, v in enumerate(x):
        e = v if e is None else e + a * (v - e)
        out.append(e if i >= n - 1 else NAN)
    return out


def rolling_mean_std(x: list[float], n: int) -> tuple[list[float], list[float]]:
    m, s = [NAN] * len(x), [NAN] * len(x)
    sx = sxx = 0.0
    for i, v in enumerate(x):
        sx += v
        sxx += v * v
        if i >= n:
            sx -= x[i - n]
            sxx -= x[i - n] ** 2
        if i >= n - 1:
            mu = sx / n
            m[i] = mu
            s[i] = math.sqrt(max(sxx / n - mu * mu, 0.0))
    return m, s


def rsi(c: list[float], n: int) -> list[float]:
    out = [NAN] * len(c)
    ag = al = 0.0
    for i in range(1, len(c)):
        ch = c[i] - c[i - 1]
        g, lo = max(ch, 0.0), max(-ch, 0.0)
        if i <= n:
            ag += g / n
            al += lo / n
        else:
            ag = (ag * (n - 1) + g) / n
            al = (al * (n - 1) + lo) / n
        if i >= n:
            out[i] = 100.0 if al == 0 else 100 - 100 / (1 + ag / al)
            if ag == 0 and al == 0:
                out[i] = 50.0
    return out


def atr(h, l, c, n: int) -> list[float]:
    out = [NAN] * len(c)
    a = None
    for i in range(len(c)):
        tr = h[i] - l[i] if i == 0 else max(h[i] - l[i], abs(h[i] - c[i - 1]), abs(l[i] - c[i - 1]))
        a = tr if a is None else (a * (n - 1) + tr) / n
        if i >= n:
            out[i] = a
    return out


def adx(h, l, c, n: int) -> list[float]:
    out = [NAN] * len(c)
    tr_s = p_s = m_s = 0.0
    adx_v = None
    for i in range(1, len(c)):
        up, dn = h[i] - h[i - 1], l[i - 1] - l[i]
        pdm = up if up > dn and up > 0 else 0.0
        mdm = dn if dn > up and dn > 0 else 0.0
        tr = max(h[i] - l[i], abs(h[i] - c[i - 1]), abs(l[i] - c[i - 1]))
        tr_s = tr_s - tr_s / n + tr
        p_s = p_s - p_s / n + pdm
        m_s = m_s - m_s / n + mdm
        if i < n or tr_s == 0:
            continue
        pdi, mdi = 100 * p_s / tr_s, 100 * m_s / tr_s
        dx = 0.0 if pdi + mdi == 0 else 100 * abs(pdi - mdi) / (pdi + mdi)
        adx_v = dx if adx_v is None else (adx_v * (n - 1) + dx) / n
        if i >= 2 * n:
            out[i] = adx_v
    return out


def ok(*xs: float) -> bool:
    return all(x == x for x in xs)  # NaN kontrolü


# ----------------------------------------------------------- kayıt yardımcıları
class Book:
    def __init__(self, name: str) -> None:
        self.name = name
        self.curve: list[float] = []
        self.trades: list[dict] = []
        self.fees = 0.0
        self.liquidated = False

    def trade(self, t, side, entry, exit_, pnl, note=""):
        self.trades.append({"zaman": t, "yon": side, "giris": round(entry, 6), "cikis": round(exit_, 6),
                            "pnl": round(pnl, 4), "not": note})


class Perp:
    """Tek pozisyonlu, çapraz marjlı perp hesabı (spot fiyatı üzerinden simüle)."""

    def __init__(self, book: Book, cash: float) -> None:
        self.b = book
        self.cash = cash
        self.side = 0
        self.qty = 0.0
        self.entry = 0.0
        self.entry_t = ""

    def equity(self, p: float) -> float:
        return self.cash + self.side * self.qty * (p - self.entry)

    def open(self, side: int, price: float, notional: float, t: str, market: bool = True) -> None:
        px = price * (1 + side * SLIP) if market else price
        fee = notional * FEE_FUT
        self.cash -= fee
        self.b.fees += fee
        self.side, self.qty, self.entry, self.entry_t = side, notional / px, px, t

    def close(self, price: float, t: str, note: str = "", market: bool = True) -> float:
        if not self.side:
            return 0.0
        px = price * (1 - self.side * SLIP) if market else price
        pnl = self.side * self.qty * (px - self.entry)
        fee = self.qty * px * FEE_FUT
        self.cash += pnl - fee
        self.b.fees += fee
        net = pnl - fee
        self.b.trade(self.entry_t, "LONG" if self.side > 0 else "SHORT", self.entry, px, net, note)
        self.side, self.qty = 0, 0.0
        return net

    def liq_price(self) -> float:
        if self.side > 0:
            return (self.qty * self.entry - self.cash) / (self.qty * (1 - MMR))
        return (self.cash + self.qty * self.entry) / (self.qty * (1 + MMR))

    def funding(self, p: float) -> None:
        if self.side:
            f = self.qty * p * FUNDING_PER_BAR
            self.cash -= f
            self.b.fees += f

    def check_liq(self, lo: float, hi: float, t: str) -> bool:
        if not self.side:
            return False
        lp = self.liq_price()
        if (self.side > 0 and lo <= lp) or (self.side < 0 and hi >= lp):
            self.b.trade(self.entry_t, "LONG" if self.side > 0 else "SHORT", self.entry, lp, -self.cash, "LİKİDASYON")
            self.cash, self.side, self.qty = 0.0, 0, 0.0
            self.b.liquidated = True
            return True
        return False


# ================================================================ 1) Martingale DCA
def s1_martingale(d) -> Book:
    b = Book("1) Akıllı Martingale DCA (spot)")
    o, h, l, c, t = d["o"], d["h"], d["l"], d["c"], d["t"]
    r14 = rsi(c, 14)
    N_SO, VOL, DEV, STEP, TP, HARD = 5, 1.5, 0.008, 1.4, 0.010, 0.08
    weights = [VOL ** k for k in range(N_SO + 1)]
    cum_dev, dv, acc = [], DEV, 0.0
    for _ in range(N_SO):
        acc += dv
        cum_dev.append(acc)
        dv *= STEP
    cash, qty, cost = START, 0.0, 0.0
    deal = None  # {"base": fiyat, "next": idx, "budget": $, "t": zaman}
    for i in range(len(c)):
        if deal is None and i > 0 and ok(r14[i - 1]) and r14[i - 1] < 45 and cash > 10:
            budget = cash
            usd = budget * weights[0] / sum(weights)
            px = o[i] * (1 + SLIP)
            cash -= usd
            qty += usd * (1 - FEE_SPOT) / px
            cost += usd
            b.fees += usd * FEE_SPOT
            deal = {"base": px, "next": 0, "budget": budget, "t": t[i]}
        if deal is not None:
            pts = path(o[i], h[i], l[i], c[i])
            for a, z in zip(pts, pts[1:]):
                if deal is None:
                    break
                if z < a:  # aşağı hareket: güvenlik emirleri, acil stop
                    while deal["next"] < N_SO:
                        lvl = deal["base"] * (1 - cum_dev[deal["next"]])
                        if z < lvl:
                            usd = min(cash, deal["budget"] * weights[deal["next"] + 1] / sum(weights))
                            cash -= usd
                            qty += usd * (1 - FEE_SPOT) / lvl
                            cost += usd
                            b.fees += usd * FEE_SPOT
                            deal["next"] += 1
                        else:
                            break
                    if deal["next"] == N_SO:
                        stop = deal["base"] * (1 - cum_dev[-1]) * (1 - HARD)
                        if z <= stop:
                            px = min(a, stop) * (1 - SLIP)
                            proceeds = qty * px * (1 - FEE_SPOT)
                            b.fees += qty * px * FEE_SPOT
                            b.trade(deal["t"], "LONG", cost / qty, px, proceeds - cost, "acil stop")
                            cash += proceeds
                            qty, cost, deal = 0.0, 0.0, None
                else:  # yukarı hareket: kâr al
                    tp = cost / qty * (1 + TP)  # komisyon dahil ortalama maliyetin %1 üstü
                    if z > tp:
                        proceeds = qty * tp * (1 - FEE_SPOT)
                        b.fees += qty * tp * FEE_SPOT
                        b.trade(deal["t"], "LONG", cost / qty, tp, proceeds - cost, f"TP ({deal['next']} SO)")
                        cash += proceeds
                        qty, cost, deal = 0.0, 0.0, None
        b.curve.append(cash + qty * c[i])
    if qty:
        px = c[-1] * (1 - SLIP)
        proceeds = qty * px * (1 - FEE_SPOT)
        b.fees += qty * px * FEE_SPOT
        b.trade(deal["t"], "LONG", cost / qty, px, proceeds - cost, "dönem sonu kapanış")
        cash += proceeds
        b.curve[-1] = cash
    return b


# ================================================================ 2) Kelly ortalamaya dönüş
def s2_kelly(d) -> Book:
    b = Book("2) Kelly ortalamaya dönüş (≤3x)")
    o, h, l, c, t = d["o"], d["h"], d["l"], d["c"], d["t"]
    m60, s60 = rolling_mean_std(c, 60)
    r7 = rsi(c, 7)
    a14 = atr(h, l, c, 14)
    acct = Perp(b, START)
    hist_r: list[float] = []
    pos = None
    for i in range(len(c)):
        if acct.cash <= 0:
            b.curve.append(0.0)
            continue
        j = i - 1
        if pos is None and j >= 0 and ok(m60[j], s60[j], r7[j], a14[j]) and s60[j] > 0:
            z = (c[j] - m60[j]) / s60[j]
            side = 1 if (z < -2.2 and r7[j] < 25) else -1 if (z > 2.2 and r7[j] > 75) else 0
            if side:
                entry = o[i]
                sd = max(1.5 * a14[j], 0.004 * entry)
                tgt_d = max(abs(m60[j] - entry), 0.5 * sd)
                # yarım Kelly (öncül: 10 sanal işlem, W=0.55, R=1)
                wins = [r for r in hist_r if r > 0]
                losses = [-r for r in hist_r if r <= 0]
                W = (5.5 + len(wins)) / (10 + len(hist_r))
                aw = (5.5 * 1.0 + sum(wins)) / (5.5 + len(wins))
                al = (4.5 * 1.0 + sum(losses)) / (4.5 + len(losses))
                R = aw / al if al > 0 else 1.0
                f = W - (1 - W) / R
                risk = min(max(f / 2, 0.005), 0.10)
                eq = acct.equity(entry)
                notional = min(eq * risk / (sd / entry), 3 * eq)
                acct.open(side, entry, notional, t[i])
                pos = {"stop": acct.entry - side * sd, "tp": acct.entry + side * tgt_d, "i": i,
                       "risk$": acct.qty * sd}
        if pos is not None:
            side = acct.side
            exit_px, note = None, ""
            if acct.check_liq(l[i], h[i], t[i]):
                pos = None
            else:
                stop_hit = (l[i] <= pos["stop"]) if side > 0 else (h[i] >= pos["stop"])
                tp_hit = (h[i] > pos["tp"]) if side > 0 else (l[i] < pos["tp"])
                if stop_hit:
                    gap = (o[i] < pos["stop"]) if side > 0 else (o[i] > pos["stop"])
                    exit_px, note, mkt = (o[i] if gap else pos["stop"]), "stop", True
                elif tp_hit:
                    exit_px, note, mkt = pos["tp"], "hedef", False
                elif i - pos["i"] >= 90:
                    exit_px, note, mkt = c[i], "zaman stopu", True
                if exit_px is not None:
                    net = acct.close(exit_px, t[i], note, market=mkt)
                    hist_r.append(net / pos["risk$"] if pos["risk$"] else 0.0)
                    pos = None
        acct.funding(c[i])
        b.curve.append(acct.equity(c[i]))
    if acct.side:
        acct.close(c[-1], t[-1], "dönem sonu kapanış")
        b.curve[-1] = acct.cash
    return b


# ================================================================ 3) 5x trend takibi
def s3_trend(d) -> Book:
    b = Book("3) Kaldıraçlı trend takibi (5x)")
    o, h, l, c, t = d["o"], d["h"], d["l"], d["c"], d["t"]
    ef, es = ema(c, 30), ema(c, 120)
    ax = adx(h, l, c, 30)
    a30 = atr(h, l, c, 30)
    LEV = 5
    acct = Perp(b, START)
    trail = ext = None
    for i in range(len(c)):
        if acct.cash <= 0:
            b.curve.append(0.0)
            continue
        j = i - 1
        if j >= 1 and ok(ef[j], es[j], ef[j - 1], es[j - 1], ax[j], a30[j]):
            up = ef[j] > es[j] and ef[j - 1] <= es[j - 1]
            dn = ef[j] < es[j] and ef[j - 1] >= es[j - 1]
            want = 1 if up else -1 if dn else 0
            if not want and acct.side == 0 and ax[j] > 20 and j >= 60:  # trend sürüyor, yeniden giriş
                if ef[j] > es[j] and c[j] > max(h[j - 60:j]):
                    want = 1
                elif ef[j] < es[j] and c[j] < min(l[j - 60:j]):
                    want = -1
            if want and want != acct.side and ax[j] > 20:
                if acct.side:
                    acct.close(o[i], t[i], "ters kesişim")
                acct.open(want, o[i], LEV * acct.cash, t[i])
                ext = o[i]
                trail = o[i] - want * 3 * a30[j]
            elif want and acct.side and want != acct.side:  # ADX zayıf ama ters kesişim: çık
                acct.close(o[i], t[i], "ters kesişim (ADX<20)")
        if acct.side:
            if acct.check_liq(l[i], h[i], t[i]):
                trail = None
            else:
                s = acct.side
                hit = l[i] <= trail if s > 0 else h[i] >= trail
                if hit:
                    gap = o[i] < trail if s > 0 else o[i] > trail
                    acct.close(o[i] if gap else trail, t[i], "iz süren stop")
                else:
                    ext = max(ext, h[i]) if s > 0 else min(ext, l[i])
                    if ok(a30[i]):
                        nt = ext - s * 3 * a30[i]
                        trail = max(trail, nt) if s > 0 else min(trail, nt)
        acct.funding(c[i])
        b.curve.append(acct.equity(c[i]))
    if acct.side:
        acct.close(c[-1], t[-1], "dönem sonu kapanış")
        b.curve[-1] = acct.cash
    return b


# ================================================================ 4) Straddle sıkışma kırılımı
def s4_straddle(d) -> Book:
    b = Book("4) Straddle sıkışma kırılımı (≤3x)")
    o, h, l, c, t = d["o"], d["h"], d["l"], d["c"], d["t"]
    m20, s20 = rolling_mean_std(c, 20)
    bw = [4 * s / m if ok(m, s) and m else NAN for m, s in zip(m20, s20)]
    acct = Perp(b, START)
    pend = None
    pos = None
    for i in range(len(c)):
        if acct.cash <= 0:
            b.curve.append(0.0)
            continue
        j = i - 1
        if pos is None and j >= 240 and ok(bw[j]):
            win = sorted(x for x in bw[j - 239:j + 1] if ok(x))
            if win and bw[j] <= win[int(0.2 * (len(win) - 1))]:
                hi, lo = max(h[j - 29:j + 1]), min(l[j - 29:j + 1])
                if (hi - lo) / lo >= 0.003:
                    pend = {"buy": hi * 1.001, "sell": lo * 0.999, "mid": (hi + lo) / 2, "rng": hi - lo, "i": i}
            if pend and i - pend["i"] > 60:
                pend = None
        if pos is None and pend:
            pts = path(o[i], h[i], l[i], c[i])
            for a, z in zip(pts, pts[1:]):
                side = 0
                if z > a and z >= pend["buy"]:  # yukarı kırılım (açılış zaten üstündeyse boşluklu dolum)
                    side = 1
                elif z < a and z <= pend["sell"]:
                    side = -1
                if side:
                    trig = pend["buy"] if side > 0 else pend["sell"]
                    fill = max(a, trig) if side > 0 else min(a, trig)
                    stop = pend["mid"]
                    sd = abs(fill - stop)
                    eq = acct.equity(fill)
                    notional = min(eq * 0.03 / (sd / fill), 3 * eq)
                    acct.open(side, fill, notional, t[i])
                    pos = {"stop": stop, "tp": acct.entry + side * 2.5 * pend["rng"], "R": sd, "be": False}
                    pend = None
                    break
        if pos is not None:
            s = acct.side
            if acct.check_liq(l[i], h[i], t[i]):
                pos = None
            else:
                stop_hit = l[i] <= pos["stop"] if s > 0 else h[i] >= pos["stop"]
                tp_hit = h[i] > pos["tp"] if s > 0 else l[i] < pos["tp"]
                if stop_hit:
                    gap = o[i] < pos["stop"] if s > 0 else o[i] > pos["stop"]
                    acct.close(o[i] if gap else pos["stop"], t[i], "başa baş stop" if pos["be"] else "stop")
                    pos = None
                elif tp_hit:
                    acct.close(pos["tp"], t[i], "hedef", market=False)
                    pos = None
                elif not pos["be"] and s * (c[i] - acct.entry) >= pos["R"]:
                    pos["stop"], pos["be"] = acct.entry * (1 + s * 2 * FEE_FUT), True
        acct.funding(c[i])
        b.curve.append(acct.equity(c[i]))
    if acct.side:
        acct.close(c[-1], t[-1], "dönem sonu kapanış")
        b.curve[-1] = acct.cash
    return b


# ================================================================ 5) Yüzdelik geometrik grid
def s5_grid(d) -> Book:
    b = Book("5) Yüzdelik geometrik grid (spot)")
    o, h, l, c, t = d["o"], d["h"], d["l"], d["c"], d["t"]
    G, N = 0.005, 16
    state: dict = {}

    def build(price: float, capital: float) -> None:
        levels = [price * (1 + G) ** k for k in range(-N, N + 1)]
        per = capital / (2 * N)
        slots = []
        for k in range(2 * N):
            if levels[k] >= price:  # tamamen fiyatın üstünde: coin tut, üst seviyede sat
                px = price * (1 + SLIP)
                b.fees += per * FEE_SPOT
                slots.append({"coin": per * (1 - FEE_SPOT) / px, "usd": 0.0, "cost": per})
            else:
                slots.append({"coin": 0.0, "usd": per, "cost": 0.0})
        state.update(levels=levels, slots=slots, out=0)

    def liquidate(price: float) -> float:
        total = 0.0
        px = price * (1 - SLIP)
        for s in state["slots"]:
            if s["coin"]:
                b.fees += s["coin"] * px * FEE_SPOT
                total += s["coin"] * px * (1 - FEE_SPOT)
            total += s["usd"]
        return total

    build(o[0], START)
    cycles = 0
    for i in range(len(c)):
        L, S = state["levels"], state["slots"]
        pts = path(o[i], h[i], l[i], c[i])
        for a, z in zip(pts, pts[1:]):
            if z < a:
                for k in range(2 * N - 1, -1, -1):
                    s = S[k]
                    if s["usd"] and z < L[k] <= a:
                        b.fees += s["usd"] * FEE_SPOT
                        s["coin"], s["cost"], s["usd"] = s["usd"] * (1 - FEE_SPOT) / L[k], s["usd"], 0.0
            elif z > a:
                for k in range(2 * N):
                    s = S[k]
                    if s["coin"] and a <= L[k + 1] < z:
                        proceeds = s["coin"] * L[k + 1] * (1 - FEE_SPOT)
                        b.fees += s["coin"] * L[k + 1] * FEE_SPOT
                        if s["cost"]:
                            b.trade(t[i], "GRID", L[k], L[k + 1], proceeds - s["cost"], f"kademe {k}")
                            cycles += 1
                        s["usd"], s["coin"], s["cost"] = proceeds, 0.0, 0.0
        eq = sum(s["usd"] + s["coin"] * c[i] for s in S)
        if c[i] > L[-1] or c[i] < L[0]:
            state["out"] += 1
        else:
            state["out"] = 0
        if state["out"] >= 30 and i < len(c) - 1:
            cap = liquidate(c[i])
            b.trade(t[i], "RESET", L[0], L[-1], cap - eq, "grid yeniden kuruldu")
            build(c[i], cap)
            eq = sum(s["usd"] + s["coin"] * c[i] for s in state["slots"])
        b.curve.append(eq)
    final = liquidate(c[-1])
    b.curve[-1] = final
    return b


# ----------------------------------------------------------------- rapor
def stats(b: Book) -> dict:
    peak, mdd = -math.inf, 0.0
    for v in b.curve:
        peak = max(peak, v)
        if peak > 0:
            mdd = max(mdd, 1 - v / peak)
    real = [x for x in b.trades if x["yon"] != "RESET"]
    wins = [x for x in real if x["pnl"] > 0]
    return {"strateji": b.name, "son": round(b.curve[-1], 2), "getiri_%": round((b.curve[-1] / START - 1) * 100, 2),
            "max_dd_%": round(mdd * 100, 2), "islem": len(real),
            "kazanma_%": round(100 * len(wins) / len(real), 1) if real else 0.0,
            "komisyon_$": round(b.fees, 2), "likidasyon": b.liquidated}


def svg_curves(books: list[Book], times: list[str], path_out: str) -> None:
    W, H, P = 1200, 520, 60
    colors = ["#2a6fdb", "#d9534f", "#2e9e5b", "#e08a1e", "#7b4bc4"]
    allv = [v for b in books for v in b.curve]
    lo, hi = min(allv + [START]), max(allv + [START])
    pad = (hi - lo) * 0.05 or 1
    lo, hi = lo - pad, hi + pad
    n = len(times)
    X = lambda i: P + (W - 2 * P) * i / (n - 1)
    Y = lambda v: H - P - (H - 2 * P) * (v - lo) / (hi - lo)
    parts = [f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" font-family="sans-serif" font-size="12">',
             f'<rect width="{W}" height="{H}" fill="white"/>',
             f'<text x="{P}" y="30" font-size="16" font-weight="bold">SOXLB 3 gün: 1000 $ ile 5 strateji (özsermaye eğrisi)</text>',
             f'<line x1="{P}" x2="{W-P}" y1="{Y(START):.1f}" y2="{Y(START):.1f}" stroke="#999" stroke-dasharray="4 4"/>']
    for k in range(6):
        v = lo + (hi - lo) * k / 5
        parts.append(f'<text x="{P-8}" y="{Y(v)+4:.1f}" text-anchor="end" fill="#555">{v:.0f}</text>')
    for k in range(0, n, max(1, n // 6)):
        parts.append(f'<text x="{X(k):.1f}" y="{H-P+18}" text-anchor="middle" fill="#555">{times[k]}</text>')
    for b, col in zip(books, colors):
        step = max(1, n // 1200)
        pts = " ".join(f"{X(i):.1f},{Y(b.curve[i]):.1f}" for i in range(0, n, step))
        parts.append(f'<polyline fill="none" stroke="{col}" stroke-width="1.6" points="{pts}"/>')
    for k, (b, col) in enumerate(zip(books, colors)):
        y = 50 + k * 16
        parts.append(f'<rect x="{W-P-330}" y="{y-9}" width="12" height="3" fill="{col}"/>'
                     f'<text x="{W-P-312}" y="{y-4}">{b.name}: {b.curve[-1]:.2f} $</text>')
    parts.append("</svg>")
    with open(path_out, "w") as f:
        f.write("\n".join(parts))


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("csv")
    ap.add_argument("--out", default="backtest/sonuc")
    a = ap.parse_args()
    d = load(a.csv)
    books = [s1_martingale(d), s2_kelly(d), s3_trend(d), s4_straddle(d), s5_grid(d)]
    os.makedirs(a.out, exist_ok=True)
    res = [stats(b) for b in books]
    with open(os.path.join(a.out, "sonuclar.json"), "w") as f:
        json.dump({"veri": {"ilk": d["t"][0], "son": d["t"][-1], "mum": len(d["c"]),
                            "acilis": d["o"][0], "kapanis": d["c"][-1], "max": max(d["h"]), "min": min(d["l"])},
                   "sonuclar": res, "islemler": {b.name: b.trades for b in books}}, f, ensure_ascii=False, indent=1)
    svg_curves(books, d["t"], os.path.join(a.out, "ozsermaye.svg"))
    print(f"Veri: {d['t'][0]} -> {d['t'][-1]} ({len(d['c'])} mum)  açılış {d['o'][0]}  kapanış {d['c'][-1]}  "
          f"max {max(d['h'])}  min {min(d['l'])}")
    tot = 0.0
    for r in res:
        tot += r["son"]
        print(json.dumps(r, ensure_ascii=False))
    print(f"TOPLAM: {tot:.2f} $")


if __name__ == "__main__":
    main()
