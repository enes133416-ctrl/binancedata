"""Five classic strategies backtested on the same 1m history (bar engine with stops, TP, fees, leverage).

Parametreler önceden sabitlenmiş ders kitabı değerleridir (veriye göre optimize edilmedi); her strateji
için ayrıca küçük bir komşu-parametre ızgarası çalıştırılır ki tek bir şanslı ayar seçilmesin.

Strateji listesi:
  1. ema_trend   : 1 saatlik EMA 21/55 kesişimi, sürekli long/short (trend takibi)
  2. donchian    : 4 saatlik 20 mum kırılımı, 10 mumluk kanal + 2 ATR takip eden stop (Turtle)
  3. supertrend  : 1 saatlik Supertrend (ATR 10, x3), yön değişince ters pozisyon
  4. bb_revert   : 15 dakikalık Bollinger ortalamaya dönüş, yalnız EMA200 trendi yönünde, ATR stop, zaman stopu
  5. gitgel_v2   : kullanıcının aralık kırılımı + stop-loss (aralığın karşı kenarı), 3R TP, ölü saat filtresi

Motor: sinyal mum kapanışında üretilir, bir sonraki mumun açılışında işlenir. Stop/TP/likidasyon mum
içinde kontrol edilir (yeşil mum önce dip, kırmızı mum önce tepe), boşlukta açılış fiyatından dolar.
Ücret: taker %0.05 + kayma %0.02 (her yön), TP limit %0.02. Funding yok.

    python3 -m binance_mcp.strategies soxlb
"""

from __future__ import annotations

import argparse
import calendar
import csv
import json
import os
import statistics
import sys
import time
from dataclasses import asdict, dataclass, field
from typing import Any, Callable

from . import indicators as ind
from .backtest import Candle, _fmt, download_candles

MINUTE = 60_000


# ----------------------------------------------------------------------------- data helpers
def resample(c1m: list[Candle], minutes: int) -> list[Candle]:
    """Aggregate 1m candles into `minutes` bars aligned to UTC epoch boundaries."""
    if minutes == 1:
        return list(c1m)
    size = minutes * MINUTE
    out: list[list[float]] = []
    cur = None
    for t, o, h, lo, c in c1m:
        b = t - t % size
        if cur is None or b != cur[0]:
            if cur is not None:
                out.append(cur)
            cur = [b, o, h, lo, c]
        else:
            cur[2] = max(cur[2], h)
            cur[3] = min(cur[3], lo)
            cur[4] = c
    if cur is not None:
        out.append(cur)
    return [(int(x[0]), x[1], x[2], x[3], x[4]) for x in out]


# ----------------------------------------------------------------------------- engine
@dataclass
class Sim:
    capital: float = 1000.0
    alloc: float = 1.0        # teminat = anapara x alloc
    leverage: float = 1.0
    taker_fee: float = 0.05   # %
    maker_fee: float = 0.02   # %
    slippage: float = 0.02    # % (piyasa/stop emirleri)
    mmr: float = 0.5          # bakım teminatı %
    sizing: str = "fixed"     # fixed | martingale (kayıptan sonra teminat x mart_mult, kazançta sıfırla)
    mart_mult: float = 2.0
    mart_steps: int = 4
    direction: str = "both"   # both | long | short: izin verilen yön
    hours: str = "all"        # all | us (ABD seansı, hafta içi) | off (seans dışı)
    trade_from: int = 0       # bu zamandan (ms) önce pozisyon açılmaz (ısınma bölümü)

    def label(self) -> str:
        return "1x" if self.alloc == 1 and self.leverage == 1 else f"{self.alloc:g}x{self.leverage:g}"


@dataclass
class Pos:
    side: str
    entry: float
    qty: float
    margin: float
    stop: float | None
    tp: float | None
    liq: float
    open_i: int
    open_t: int
    fee_in: float


@dataclass
class Decision:
    """target: 'long' | 'short' | None (flat). Omit by returning None from decide() to keep as is.
    orders: stop-entry orders [(side, trigger, stop, tp)] valid `order_ttl` bars, one-cancels-other."""
    target: str | None = "keep"
    stop: float | None = None
    tp: float | None = None
    orders: list[tuple[str, float, float | None, float | None]] = field(default_factory=list)
    order_ttl: int = 0


def us_session(t: int) -> tuple[int, int] | None:
    """(open_ms, close_ms) of the US regular session on the UTC day of `t`, None on weekends (DST aware)."""
    tm = time.gmtime(t / 1000)
    if tm.tm_wday >= 5:
        return None
    y = tm.tm_year

    def nth_sunday(month: int, nth: int) -> int:
        first = time.gmtime(calendar.timegm((y, month, 1, 0, 0, 0)))
        return 1 + (6 - first.tm_wday) % 7 + 7 * (nth - 1)

    dst = (tm.tm_mon, tm.tm_mday) >= (3, nth_sunday(3, 2)) and (tm.tm_mon, tm.tm_mday) < (11, nth_sunday(11, 1))
    day0 = calendar.timegm((y, tm.tm_mon, tm.tm_mday, 0, 0, 0)) * 1000
    open_ms = day0 + ((13 if dst else 14) * 60 + 30) * MINUTE
    return open_ms, open_ms + 390 * MINUTE


class Engine:
    def __init__(self, bars: list[Candle], sim: Sim) -> None:
        self.b = bars
        self.s = sim
        self.cash = sim.capital
        self.pos: Pos | None = None
        self.trades: list[dict[str, Any]] = []
        self.curve: list[tuple[int, float]] = []
        self.orders: list[tuple[str, float, float | None, float | None]] = []
        self.orders_exp = -1
        self.streak = 0

    def allowed(self, side: str | None, t: int) -> bool:
        s = self.s
        if side is None or t < s.trade_from:
            return False
        if s.direction != "both" and side != s.direction:
            return False
        if s.hours != "all":
            ses = us_session(t)
            inside = ses is not None and ses[0] <= t < ses[1]
            if inside != (s.hours == "us"):
                return False
        return True

    def _open(self, side: str, price: float, i: int, stop, tp) -> None:
        s = self.s
        slip = price * s.slippage / 100
        price = price + slip if side == "long" else price - slip
        margin = self.cash * s.alloc
        if s.sizing == "martingale":
            margin *= s.mart_mult ** self.streak
        margin = min(margin, self.cash)
        if margin <= 0:
            return
        qty = margin * s.leverage / price
        liq_move = 1 / s.leverage - s.mmr / 100
        liq = price * (1 - liq_move) if side == "long" else price * (1 + liq_move)
        fee = qty * price * s.taker_fee / 100
        self.pos = Pos(side, price, qty, margin, stop, tp, liq, i, self.b[i][0], fee)

    def _close(self, price: float, i: int, reason: str) -> None:
        s, p = self.s, self.pos
        assert p is not None
        sign = 1 if p.side == "long" else -1
        if reason == "liq":
            gross, fee_out = -p.margin, 0.0
        else:
            if reason != "tp":
                slip = price * s.slippage / 100
                price = price - slip if p.side == "long" else price + slip
            gross = sign * (price - p.entry) * p.qty
            fee_out = p.qty * price * (s.maker_fee if reason == "tp" else s.taker_fee) / 100
        pnl = gross - p.fee_in - fee_out
        self.cash += pnl
        self.streak = min(self.streak + 1, s.mart_steps) if pnl < 0 else 0
        self.trades.append({
            "side": p.side, "entry_time": p.open_t, "entry": round(p.entry, 6),
            "exit_time": self.b[i][0], "exit": round(price, 6), "reason": reason,
            "pnl": round(pnl, 4), "roi_pct": round(pnl / p.margin * 100, 3),
            "bars": i - p.open_i, "equity_after": round(self.cash, 4),
        })
        self.pos = None

    def _intrabar(self, i: int) -> None:
        t, o, h, lo, c = self.b[i]
        # pending stop-entry orders (OCO)
        if self.pos is None and self.orders:
            if i > self.orders_exp:
                self.orders = []
            else:
                hits = []
                for side, trig, stop, tp in self.orders:
                    if side == "long" and h >= trig:
                        hits.append((abs(trig - o), side, max(o, trig), stop, tp))
                    elif side == "short" and lo <= trig:
                        hits.append((abs(trig - o), side, min(o, trig), stop, tp))
                if hits:
                    _, side, px, stop, tp = min(hits)
                    self.orders = []
                    self._open(side, px, i, stop, tp)
        p = self.pos
        if p is None:
            return
        green = c >= o
        if p.side == "long":
            adverse_lvl = max(p.stop or 0.0, p.liq)
            adverse_hit = lo <= adverse_lvl
            fav_hit = p.tp is not None and h >= p.tp
            adverse_first = green  # O->L->H->C
        else:
            adverse_lvl = min(p.stop if p.stop is not None else float("inf"), p.liq)
            adverse_hit = h >= adverse_lvl
            fav_hit = p.tp is not None and lo <= p.tp
            adverse_first = not green  # O->H->L->C
        if adverse_hit and (adverse_first or not fav_hit):
            is_liq = adverse_lvl == p.liq
            gap = (o <= adverse_lvl) if p.side == "long" else (o >= adverse_lvl)
            if is_liq:
                self._close(adverse_lvl, i, "liq")
            else:
                self._close(o if gap else adverse_lvl, i, "stop")
        elif fav_hit:
            self._close(p.tp, i, "tp")

    def run(self, decide: Callable[[int, Pos | None], Decision | None]) -> "Engine":
        pending: Decision | None = None
        for i, (t, o, h, lo, c) in enumerate(self.b):
            if pending is not None:
                d, pending = pending, None
                if d.target != "keep":
                    if self.pos and self.pos.side != d.target:
                        self._close(o, i, "signal")
                    if d.target and self.pos is None and self.allowed(d.target, t):
                        self._open(d.target, o, i, d.stop, d.tp)
                    elif d.target and self.pos is not None:
                        if d.stop is not None:
                            self.pos.stop = d.stop
                        if d.tp is not None:
                            self.pos.tp = d.tp
                if d.orders and self.pos is None:
                    self.orders = [x for x in d.orders if self.allowed(x[0], t)]
                    self.orders_exp = i + d.order_ttl - 1
            self._intrabar(i)
            d = decide(i, self.pos)
            if d is not None:
                pending = d
            u = 0.0
            if self.pos:
                sign = 1 if self.pos.side == "long" else -1
                u = max(-self.pos.margin, sign * (c - self.pos.entry) * self.pos.qty)
            self.curve.append((t, self.cash + u))
        return self

    def equity(self) -> float:
        return self.curve[-1][1] if self.curve else self.s.capital


# ----------------------------------------------------------------------------- strategies
class Strategy:
    name = ""
    title = ""
    tf = 60          # minutes
    desc = ""

    def __init__(self, **kw: Any) -> None:
        self.p = {**self.defaults(), **kw}
        self.tf = int(self.p.get("tf", type(self).tf))

    def defaults(self) -> dict[str, Any]:
        return {}

    def grid(self) -> list[dict[str, Any]]:
        return [{}]

    def tag(self) -> str:
        return ",".join(f"{k}={v}" for k, v in self.p.items())

    def prepare(self, bars: list[Candle]) -> None:
        self.b = bars

    def reset(self) -> None:
        """Clear per-run state so one prepared instance can be run again."""

    def decide(self, i: int, pos: Pos | None) -> Decision | None:
        raise NotImplementedError


class EmaTrend(Strategy):
    name, title, tf = "ema_trend", "EMA 21/55 trend (1s)", 60
    desc = "Hızlı EMA yavaş EMA'nın üstündeyse long, altındaysa short; kesişimde ters çevir."

    def defaults(self):
        return {"fast": 21, "slow": 55}

    def grid(self):
        return [{"fast": f, "slow": s} for f, s in ((10, 30), (21, 55), (34, 89), (50, 200))]

    def prepare(self, bars):
        super().prepare(bars)
        cl = [x[4] for x in bars]
        self.f, self.sl = ind.ema(cl, self.p["fast"]), ind.ema(cl, self.p["slow"])

    def decide(self, i, pos):
        f, s = self.f[i], self.sl[i]
        if f is None or s is None:
            return None
        want = "long" if f > s else "short"
        return None if pos and pos.side == want else Decision(want)


class Donchian(Strategy):
    name, title, tf = "donchian", "Donchian/Turtle kırılım (4s)", 240
    desc = ("Kapanış önceki N mumun en yükseğini aşınca long, en düşüğünün altına inince short. "
            "Stop: giriş ± 2 ATR, sonra M mumluk karşı kanalla takip.")

    def defaults(self):
        return {"entry": 20, "exit": 10, "atr_mult": 2.0}

    def grid(self):
        return [{"entry": e, "exit": x} for e, x in ((10, 5), (20, 10), (30, 15), (55, 20))]

    def prepare(self, bars):
        super().prepare(bars)
        self.atr = ind.atr([x[2] for x in bars], [x[3] for x in bars], [x[4] for x in bars], 14)

    def decide(self, i, pos):
        n, m = self.p["entry"], self.p["exit"]
        if i < n or self.atr[i] is None:
            return None
        b = self.b
        c = b[i][4]
        hi_n = max(x[2] for x in b[i - n : i])
        lo_n = min(x[3] for x in b[i - n : i])
        lo_m = min(x[3] for x in b[i - m + 1 : i + 1])
        hi_m = max(x[2] for x in b[i - m + 1 : i + 1])
        a = self.atr[i] * self.p["atr_mult"]
        if c > hi_n and (pos is None or pos.side == "short"):
            return Decision("long", stop=max(c - a, lo_m))
        if c < lo_n and (pos is None or pos.side == "long"):
            return Decision("short", stop=min(c + a, hi_m))
        if pos and pos.side == "long" and pos.stop is not None and lo_m > pos.stop:
            return Decision("long", stop=lo_m)
        if pos and pos.side == "short" and pos.stop is not None and hi_m < pos.stop:
            return Decision("short", stop=hi_m)
        return None


class Supertrend(Strategy):
    name, title, tf = "supertrend", "Supertrend ATR10 x3 (1s)", 60
    desc = "ATR bantlı Supertrend yönü yukarıysa long, aşağıysa short; yön dönünce ters çevir."

    def defaults(self):
        return {"period": 10, "mult": 3.0}

    def grid(self):
        return [{"period": p, "mult": m} for p, m in ((10, 2.0), (10, 3.0), (14, 3.0), (20, 4.0))]

    def prepare(self, bars):
        super().prepare(bars)
        hs, ls, cs = [x[2] for x in bars], [x[3] for x in bars], [x[4] for x in bars]
        atr = ind.atr(hs, ls, cs, self.p["period"])
        n = len(bars)
        self.dir: list[int | None] = [None] * n
        up = dn = None
        d = 1
        for i in range(n):
            if atr[i] is None:
                continue
            mid = (hs[i] + ls[i]) / 2
            bu, bd = mid + self.p["mult"] * atr[i], mid - self.p["mult"] * atr[i]
            if up is None:
                up, dn = bu, bd
            else:
                up = bu if (bu < up or cs[i - 1] > up) else up
                dn = bd if (bd > dn or cs[i - 1] < dn) else dn
            if d == 1 and cs[i] < dn:
                d = -1
            elif d == -1 and cs[i] > up:
                d = 1
            self.dir[i] = d

    def decide(self, i, pos):
        d = self.dir[i]
        if d is None:
            return None
        want = "long" if d == 1 else "short"
        return None if pos and pos.side == want else Decision(want)


class BBRevert(Strategy):
    name, title, tf = "bb_revert", "Bollinger ortalamaya dönüş + EMA200 filtresi (15dk)", 15
    desc = ("Fiyat EMA200 altındayken (düşüş trendi) üst Bollinger bandının üstünde kapanırsa short, "
            "üstündeyken alt bandın altında kapanırsa long. TP: orta bant, stop: 1.5 ATR, zaman stopu.")

    def defaults(self):
        return {"bb": 20, "k": 2.0, "trend": 200, "atr_stop": 1.5, "max_bars": 24}

    def grid(self):
        return [{"k": k, "atr_stop": a} for k, a in ((2.0, 1.0), (2.0, 1.5), (2.5, 1.5), (2.5, 2.5))]

    def prepare(self, bars):
        super().prepare(bars)
        cl = [x[4] for x in bars]
        self.up, self.mid, self.lo = ind.bollinger(cl, self.p["bb"], self.p["k"])
        self.tr = ind.ema(cl, self.p["trend"])
        self.atr = ind.atr([x[2] for x in bars], [x[3] for x in bars], cl, 14)

    def decide(self, i, pos):
        if pos is not None:
            if i - pos.open_i >= self.p["max_bars"]:
                return Decision(None)
            return None
        up, mid, lo, tr, a = self.up[i], self.mid[i], self.lo[i], self.tr[i], self.atr[i]
        if None in (up, mid, lo, tr, a):
            return None
        c = self.b[i][4]
        if c > up and c < tr:
            return Decision("short", stop=c + self.p["atr_stop"] * a, tp=mid)
        if c < lo and c > tr:
            return Decision("long", stop=c - self.p["atr_stop"] * a, tp=mid)
        return None


class GitgelV2(Strategy):
    name, title, tf = "gitgel_v2", "Gitgel v2: aralık kırılımı + stop-loss (1dk)", 1
    desc = ("Kullanıcının stratejisi düzeltilmiş hali: 30 dk %0.5'lik aralık (ölü/sabit mumlar <%30), "
            "tepe+0.02 long / dip-0.02 short stop emri (OCO, 60 dk geçerli), stop = aralığın karşı kenarı, "
            "TP = 3 x risk.")

    def defaults(self):
        return {"window": 30, "range_pct": 0.5, "offset": 0.02, "rr": 3.0, "max_flat": 0.3, "ttl": 60,
                "touches": 2}

    def grid(self):
        return [{"window": w, "rr": r} for w, r in ((30, 2.0), (30, 3.0), (60, 3.0), (120, 4.0))]

    def prepare(self, bars):
        super().prepare(bars)
        self.cool = -1
        p, w, n = self.p, self.p["window"], len(bars)
        # aralık adayları pozisyondan bağımsızdır: bir kez hesapla (kayan max/min ile)
        from collections import deque
        self.cand: list[tuple[float, float] | None] = [None] * n
        qh: deque = deque()
        ql: deque = deque()
        flat = 0
        for i, x in enumerate(bars):
            while qh and bars[qh[-1]][2] <= x[2]:
                qh.pop()
            qh.append(i)
            while ql and bars[ql[-1]][3] >= x[3]:
                ql.pop()
            ql.append(i)
            flat += x[2] == x[3]
            if i >= w:
                y = bars[i - w]
                flat -= y[2] == y[3]
            while qh[0] <= i - w:
                qh.popleft()
            while ql[0] <= i - w:
                ql.popleft()
            if i < w:
                continue
            top, bot = bars[qh[0]][2], bars[ql[0]][3]
            if bot <= 0 or top == bot or (top - bot) / bot * 100 > p["range_pct"] or flat / w > p["max_flat"]:
                continue
            band = (top - bot) * 0.15
            win = bars[i - w + 1 : i + 1]
            if (sum(1 for z in win if z[2] >= top - band) < p["touches"]
                    or sum(1 for z in win if z[3] <= bot + band) < p["touches"]):
                continue
            self.cand[i] = (top, bot)

    def reset(self) -> None:
        self.cool = -1

    def decide(self, i, pos):
        p = self.p
        if pos is not None:
            self.cool = i
            return None
        w = p["window"]
        if i - w + 1 <= self.cool or self.cand[i] is None:
            return None
        top, bot = self.cand[i]
        lt, st = top + p["offset"], bot - p["offset"]
        risk = lt - st
        self.cool = i  # aynı aralık için tekrar emir koyma
        return Decision("keep", orders=[("long", lt, st, lt + p["rr"] * risk),
                                        ("short", st, lt, st - p["rr"] * risk)], order_ttl=p["ttl"])


STRATEGIES: list[type[Strategy]] = [EmaTrend, Donchian, Supertrend, BBRevert, GitgelV2]


# ----------------------------------------------------------------------------- evaluation
def run_strategy(strat: Strategy, c1m: list[Candle], sim: Sim) -> Engine:
    bars = resample(c1m, strat.tf)
    strat.prepare(bars)
    return Engine(bars, sim).run(strat.decide)


def stats(eng: Engine, split_t: int | None = None) -> dict[str, Any]:
    s, tr = eng.s, eng.trades
    eq = [v for _, v in eng.curve]
    peak, mdd = eq[0], 0.0
    for v in eq:
        peak = max(peak, v)
        mdd = max(mdd, (peak - v) / peak * 100 if peak > 0 else 100)
    wins = [x for x in tr if x["pnl"] > 0]
    gp = sum(x["pnl"] for x in wins)
    gl = -sum(x["pnl"] for x in tr if x["pnl"] <= 0)
    out = {
        "final": round(eng.equity(), 2),
        "return_pct": round((eng.equity() / s.capital - 1) * 100, 2),
        "max_dd_pct": round(mdd, 2),
        "trades": len(tr),
        "win_rate_pct": round(len(wins) / len(tr) * 100, 1) if tr else None,
        "profit_factor": round(gp / gl, 2) if gl > 0 else None,
        "long_pnl": round(sum(x["pnl"] for x in tr if x["side"] == "long"), 2),
        "short_pnl": round(sum(x["pnl"] for x in tr if x["side"] == "short"), 2),
        "liquidations": sum(1 for x in tr if x["reason"] == "liq"),
    }
    if split_t is not None:
        e_split = next((v for t, v in eng.curve if t >= split_t), eq[-1])
        out["is_return_pct"] = round((e_split / s.capital - 1) * 100, 2)
        out["oos_return_pct"] = round((eq[-1] / e_split - 1) * 100, 2) if e_split > 0 else None
    months: dict[str, float] = {}
    prev = s.capital
    for t, v in eng.curve:
        months[_fmt(t)[:7]] = v
    m_ret = {}
    for k, v in months.items():
        m_ret[k] = round((v / prev - 1) * 100, 1) if prev > 0 else None
        prev = v
    out["monthly_pct"] = m_ret
    return out


def render_curves(c1m: list[Candle], curves: dict[str, list[tuple[int, float]]], title: str) -> bytes:
    from .chart import AXIS_TEXT, GRID, LINE_COLORS, TITLE, Canvas, _fmt_price, _nice_step

    W, H = 1280, 760
    cv = Canvas(W, H)
    left, right, top, bottom, gap = 12, 120, 44, 36, 24
    pw = W - left - right
    usable = H - top - bottom - gap
    ph, eh = int(usable * 0.3), usable - int(usable * 0.3)
    t0, t1 = c1m[0][0], c1m[-1][0]
    xs = lambda t: left + int((t - t0) / max(1, t1 - t0) * (pw - 1))  # noqa: E731
    colors = LINE_COLORS + [(102, 187, 106), (255, 238, 88)]

    def axis(y0, h, lo, hi):
        stp = _nice_step(hi - lo, 6)
        g = (int(lo / stp) + 1) * stp
        while g < hi:
            y = y0 + int((hi - g) / (hi - lo) * (h - 1))
            cv.dashed_hline(left, left + pw, y, GRID)
            cv.text(left + pw + 8, y - 6, _fmt_price(g, hi - lo), AXIS_TEXT, 2)
            g += stp
        return lambda v: y0 + int((hi - v) / (hi - lo) * (h - 1))

    stride = max(1, len(c1m) // pw)
    pr = [(x[0], x[4]) for x in c1m[::stride]]
    lo, hi = min(v for _, v in pr), max(v for _, v in pr)
    yp = axis(top, ph, lo * 0.97, hi * 1.03)
    for a, b in zip(pr, pr[1:]):
        cv.line(xs(a[0]), yp(a[1]), xs(b[0]), yp(b[1]), (120, 130, 150))
    cv.text(left + 6, top + 4, "FIYAT", TITLE, 2)

    y0 = top + ph + gap
    allv = [v for s in curves.values() for _, v in s]
    lo, hi = min(allv + [1000]), max(allv + [1000])
    pad = (hi - lo) * 0.05
    ye = axis(y0, eh, lo - pad, hi + pad)
    cv.dashed_hline(left, left + pw, ye(1000), (200, 200, 200), 2)
    for k, (name, s) in enumerate(curves.items()):
        col = colors[k % len(colors)]
        st = max(1, len(s) // pw)
        pts = s[::st] + [s[-1]]
        for a, b in zip(pts, pts[1:]):
            cv.line(xs(a[0]), ye(a[1]), xs(b[0]), ye(b[1]), col, 2)
        cv.rect(left + 8, y0 + 8 + k * 20, left + 22, y0 + 20 + k * 20, col)
        cv.text(left + 28, y0 + 8 + k * 20, f"{name.upper()} {s[-1][1]:.0f}", TITLE, 2)
    cv.text(left, 12, title, TITLE, 2)
    for k in range(5):
        t = t0 + (t1 - t0) * k // 4
        lab = _fmt(t)[5:16] if t1 - t0 < 5 * 1440 * MINUTE else _fmt(t)[:10]
        x = min(max(left, xs(t) - Canvas.text_width(lab) // 2), W - right - Canvas.text_width(lab))
        cv.text(x, H - bottom + 12, lab, AXIS_TEXT, 2)
    return cv.png()


def benchmarks(c1m: list[Candle], split_t: int) -> dict[str, dict[str, float]]:
    first, last = c1m[0][1], c1m[-1][4]
    mid = next(x[4] for x in c1m if x[0] >= split_t)
    return {
        "al_tut_long": {"return_pct": round((last / first - 1) * 100, 2),
                        "is_return_pct": round((mid / first - 1) * 100, 2),
                        "oos_return_pct": round((last / mid - 1) * 100, 2)},
        "hep_short": {"return_pct": round((1 - last / first) * 100, 2),
                      "is_return_pct": round((1 - mid / first) * 100, 2),
                      "oos_return_pct": round((mid - last) / first / (2 - mid / first) * 100, 2)},
    }


def main(argv: list[str] | None = None) -> int:
    from .market import normalize_symbol

    ap = argparse.ArgumentParser(prog="strategies", description="5 strateji backtest'i")
    ap.add_argument("symbol", nargs="?", default="SOXLB")
    ap.add_argument("--market", default="spot")
    ap.add_argument("--split", type=float, default=0.6, help="dönemin ilk kısmı / son kısmı ayrımı (0-1)")
    ap.add_argument("--data-dir", default="backtest/data")
    ap.add_argument("--out", default="backtest/results")
    a = ap.parse_args(argv)

    sym = normalize_symbol(a.symbol)
    c1m = download_candles(sym, "1m", a.market, os.path.join(a.data_dir, f"{sym}_1m_{a.market}.csv.gz"))
    split_t = c1m[0][0] + int((c1m[-1][0] - c1m[0][0]) * a.split)
    outdir = os.path.join(a.out, sym, "strategies")
    os.makedirs(outdir, exist_ok=True)
    sims = [Sim(), Sim(alloc=0.25, leverage=10)]

    results: list[dict[str, Any]] = []
    curves: dict[str, list[tuple[int, float]]] = {}
    for cls in STRATEGIES:
        st = cls()
        row: dict[str, Any] = {"name": st.name, "title": st.title, "desc": st.desc, "params": st.p, "runs": {}}
        for sim in sims:
            eng = run_strategy(cls(), c1m, sim)
            row["runs"][sim.label()] = stats(eng, split_t)
            if sim.label() == "1x":
                curves[st.name] = eng.curve
                with open(os.path.join(outdir, f"trades_{st.name}.csv"), "w", newline="") as fh:
                    w = csv.writer(fh)
                    cols = list(eng.trades[0].keys()) if eng.trades else []
                    w.writerow(cols)
                    for tr in eng.trades:
                        w.writerow([_fmt(tr[k]) if k.endswith("_time") else tr[k] for k in cols])
        grid = []
        for g in st.grid():
            s = stats(run_strategy(cls(**g), c1m, Sim()), split_t)
            grid.append({"params": g, "return_pct": s["return_pct"], "max_dd_pct": s["max_dd_pct"],
                         "trades": s["trades"], "is_return_pct": s["is_return_pct"],
                         "oos_return_pct": s["oos_return_pct"]})
        row["grid"] = grid
        row["grid_profitable"] = sum(1 for g in grid if g["return_pct"] > 0)
        row["grid_median_return"] = round(statistics.median(g["return_pct"] for g in grid), 2)
        # ileriye dönük test: ayarı yalnız ilk kısma (IS) bakarak seç, son kısımda (OOS) ölç
        best = max(grid, key=lambda g: g["is_return_pct"])
        row["walk_forward"] = {"picked": best["params"], "is_return_pct": best["is_return_pct"],
                               "oos_return_pct": best["oos_return_pct"]}
        results.append(row)

    bench = benchmarks(c1m, split_t)
    meta = {"symbol": sym, "from": _fmt(c1m[0][0]), "to": _fmt(c1m[-1][0]), "candles_1m": len(c1m),
            "split_at": _fmt(split_t), "sims": [asdict(s) for s in sims], "benchmarks": bench}
    with open(os.path.join(outdir, "results.json"), "w") as fh:
        json.dump({"meta": meta, "strategies": results}, fh, ensure_ascii=False, indent=1)
    with open(os.path.join(outdir, "equity_all.png"), "wb") as fh:
        fh.write(render_curves(c1m, curves, f"{sym} 5 STRATEJI 1x  BASLANGIC 1000 USD"))
    write_report(outdir, meta, results)
    print(json.dumps({"meta": meta, "summary": [
        {"name": r["name"], **{k: {kk: v[kk] for kk in ("final", "return_pct", "max_dd_pct", "trades",
                                                        "is_return_pct", "oos_return_pct", "liquidations")}
                               for k, v in r["runs"].items()},
         "grid_profitable": r["grid_profitable"], "grid_median_return": r["grid_median_return"]}
        for r in results]}, ensure_ascii=False, indent=1))
    return 0


def write_report(outdir: str, meta: dict[str, Any], results: list[dict[str, Any]]) -> None:
    b = meta["benchmarks"]
    L = [f"# {meta['symbol']}: 5 strateji backtest'i (1000 $)", "",
         f"- Veri: Binance spot 1 dk mumlar {meta['from']} -> {meta['to']} ({meta['candles_1m']} mum), "
         "saatler UTC+3",
         f"- Dönem ayrımı: ilk kısım (IS) -> {meta['split_at']} -> son kısım (OOS). Parametreler önceden "
         "sabitlendi, optimize edilmedi.",
         "- Maliyet: taker %0.05 + kayma %0.02 her yön, TP limit %0.02. Funding dahil değil.",
         f"- Kıyas: al-tut %{b['al_tut_long']['return_pct']}, hep short (1x) %{b['hep_short']['return_pct']} "
         f"(IS %{b['hep_short']['is_return_pct']}, OOS %{b['hep_short']['oos_return_pct']})",
         "", "## Sonuçlar (1x: tüm anapara teminat, kaldıraçsız)", "",
         "| Strateji | Son $ | Getiri % | Max DD % | İşlem | Kazanma % | PF | Long $ | Short $ | IS % | OOS % |",
         "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|"]
    for r in results:
        s = r["runs"]["1x"]
        L.append(f"| {r['title']} | {s['final']:.0f} | {s['return_pct']} | {s['max_dd_pct']} | {s['trades']} | "
                 f"{s['win_rate_pct']} | {s['profit_factor']} | {s['long_pnl']:.0f} | {s['short_pnl']:.0f} | "
                 f"{s['is_return_pct']} | {s['oos_return_pct']} |")
    L += ["", "## Kullanıcı tarzı: anaparanın 1/4'ü teminat, 10x", "",
          "| Strateji | Son $ | Getiri % | Max DD % | Likidasyon | IS % | OOS % |", "|---|---:|---:|---:|---:|---:|---:|"]
    for r in results:
        s = r["runs"]["0.25x10"]
        L.append(f"| {r['title']} | {s['final']:.0f} | {s['return_pct']} | {s['max_dd_pct']} | {s['liquidations']} | "
                 f"{s['is_return_pct']} | {s['oos_return_pct']} |")
    L += ["", "## Sağlamlık: komşu parametreler (1x)", ""]
    for r in results:
        L.append(f"- **{r['title']}**: {r['grid_profitable']}/{len(r['grid'])} ayar kârlı, medyan getiri "
                 f"%{r['grid_median_return']} — " + "; ".join(
                     f"{','.join(f'{k}={v}' for k, v in g['params'].items())}: %{g['return_pct']}" for g in r["grid"]))
    L += ["", "## İleriye dönük test (1x)", "",
          "Her strateji için ızgaradaki en iyi ayar yalnız ilk kısma (IS) bakarak seçildi, sonra görmediği son "
          "kısımda (OOS) ölçüldü. Gerçekte yapılabilecek seçim budur.", "",
          f"| Strateji | Seçilen ayar | IS % | OOS % | Hep short OOS % |", "|---|---|---:|---:|---:|"]
    for r in results:
        wf = r["walk_forward"]
        L.append(f"| {r['title']} | {','.join(f'{k}={v}' for k, v in wf['picked'].items())} | "
                 f"{wf['is_return_pct']} | {wf['oos_return_pct']} | {b['hep_short']['oos_return_pct']} |")
    L += ["", "## Aylık getiri (1x, %)", ""]
    months = list(results[0]["runs"]["1x"]["monthly_pct"].keys())
    L.append("| Strateji | " + " | ".join(months) + " |")
    L.append("|---|" + "---:|" * len(months))
    for r in results:
        mp = r["runs"]["1x"]["monthly_pct"]
        L.append(f"| {r['name']} | " + " | ".join(str(mp.get(m, "")) for m in months) + " |")
    L += ["", "## Strateji tanımları", ""] + [f"- **{r['title']}** ({r['params']}): {r['desc']}" for r in results]
    L += ["", "Geçmiş veri analizidir, yatırım tavsiyesi değildir."]
    with open(os.path.join(outdir, "REPORT.md"), "w") as fh:
        fh.write("\n".join(L) + "\n")


if __name__ == "__main__":
    sys.exit(main())
