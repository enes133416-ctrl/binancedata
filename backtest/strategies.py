"""Range strategies for SOXL/SOXS TradFi perpetuals.

`baseline` is the user's method as stated. `improved` is the reworked version;
every change has a reason documented next to its parameter.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Optional

from .engine import Order, OrderGroup
from .sessions import et_minute, session, us_market_closed


def find_range(bars: list[dict], i: int, n: int, tol: float = 0.15) -> Optional[dict]:
    """Box made by the last n bars ending at i, with the number of separate
    visits to the bottom and the top zone (tol = fraction of the box height)."""
    if i + 1 < n:
        return None
    win = bars[i - n + 1:i + 1]
    hi = max(b["h"] for b in win)
    lo = min(b["l"] for b in win)
    if hi <= lo:
        return None
    zone = (hi - lo) * tol
    bot = top = 0
    in_bot = in_top = False
    for b in win:
        nb, nt = b["l"] <= lo + zone, b["h"] >= hi - zone
        bot += nb and not in_bot
        top += nt and not in_top
        in_bot, in_top = nb, nt
    mid = (hi + lo) / 2
    return {"hi": hi, "lo": lo, "mid": mid, "width": (hi - lo) / mid, "bot": bot, "top": top}


# ------------------------------------------------------------------ baseline
@dataclass
class BaselineParams:
    window: int = 30            # minutes that define the box
    min_width: float = 0.003    # 0.3% ... 1.0% box (user example 56-56.4 = 0.71%)
    max_width: float = 0.010
    touches: int = 2            # "gitgel": at least 2 visits to each edge
    at_bottom: float = 0.25     # close in the lowest 25% of the box
    offset: float = 0.02        # 55.98 / 56.02 around 56
    margin_frac: float = 0.5    # $50 of $100 per order, grows with equity
    leverage: float = 10
    roi: float = 0.10           # TP and SL at 10% ROI = 1% price move at 10x
    expire: int = 30


def baseline(p: BaselineParams | None = None):
    p = p or BaselineParams()
    move = p.roi / p.leverage

    def strat(i: int, bars: list[dict], equity: float) -> Optional[OrderGroup]:
        b = bars[i]
        if not us_market_closed(b["t"]) or not us_market_closed(b["t"] + 60_000):
            return None
        r = find_range(bars, i, p.window)
        if not r or not (p.min_width <= r["width"] <= p.max_width):
            return None
        if r["bot"] < p.touches or r["top"] < p.touches:
            return None
        if b["c"] > r["lo"] + p.at_bottom * (r["hi"] - r["lo"]):
            return None
        lvl = r["lo"]
        long_px, short_px = lvl + p.offset, lvl - p.offset
        return OrderGroup(
            [Order("long", long_px, long_px * (1 + move), long_px * (1 - move), "base_long"),
             Order("short", short_px, short_px * (1 - move), short_px * (1 + move), "base_short")],
            margin=equity * p.margin_frac, leverage=p.leverage, expire_bars=p.expire)

    return strat


# ------------------------------------------------------------------ improved
_CACHE: dict[tuple, tuple[list, list]] = {}


def _cached(kind: str, bars: list[dict], arg, build):
    """Per-series cache; keeps a reference to bars so a recycled id() never
    returns another series' values."""
    key = (kind, id(bars), arg)
    hit = _CACHE.get(key)
    if hit is None or hit[0] is not bars or len(hit[1]) != len(bars):
        hit = (bars, build())
        _CACHE[key] = hit
    return hit[1]


def ranges(bars: list[dict], n: int) -> list:
    """find_range for every bar, computed once per (series, window)."""
    return _cached("range", bars, n, lambda: [find_range(bars, i, n) for i in range(len(bars))])


def in_blackout(t_ms: int, p: "ImprovedParams") -> bool:
    """News / session-transition windows where off-hours stops get gapped."""
    s = session(t_ms)
    if s == "rth":
        return True
    if s == "weekend":
        return not p.trade_weekend
    m = et_minute(t_ms)
    # 08:25-09:35 ET: US macro data at 08:30, opening auction at 09:30.
    if 505 <= m < 575:
        return True
    # 15:55-16:15 ET: close auction and first earnings prints.
    if 955 <= m < 975:
        return True
    # 03:55-04:10 ET: pre-market opens.
    if 235 <= m < 250:
        return True
    return False


@dataclass
class ImprovedParams:
    window: int = 45            # minutes that define the box
    min_width: float = 0.004    # box must pay for fees: 0.4% .. 1.5%
    max_width: float = 0.015
    touches: int = 2            # separate visits to each edge
    # --- fade: buy the bottom / sell the top with maker limit orders
    fade: bool = True
    entry_in: float = 0.10      # limit sits 10% of the box inside the edge
    tp_at: float = 0.60         # take profit at 60% of the box from the entry edge
    sl_out: float = 0.35        # stop 35% of the box beyond the edge
    # --- breakout: only after a 1m close outside the box
    breakout: bool = False
    bo_confirm: float = 0.15    # close at least 15% of box height beyond the edge
    bo_tp: float = 1.0          # target = box height beyond the edge
    bo_sl_in: float = 0.5       # stop this far back inside the box (0.5 = middle)
    bo_market: bool = True      # enter at the next open (taker) instead of a retest limit
    bo_vol: float = 0.0         # breakout candle volume >= bo_vol x box average (0 = off)
    # --- filters
    width_atr: tuple = ()        # (min_k, max_k): box height in units of the mean 1m range
                                 # of the last day instead of fixed %; adapts to volatility
    trade_weekend: bool = True
    trend_bars: int = 240       # 4h drift filter
    trend_max: float = 0.03     # skip fades when price moved > 3% over trend_bars
    cross_confirm: bool = False # SOXL/SOXS: the twin must not be breaking out
    # --- risk
    risk_frac: float = 0.02     # equity lost if the stop hits (before fees/gaps)
    max_leverage: float = 10
    time_stop: int = 90         # minutes
    expire: int = 15


def mean_range(bars: list[dict], n: int = 1440) -> list[float]:
    """Rolling mean of (high-low) over the last n bars (0 until warmed up)."""
    def build() -> list[float]:
        out, acc = [], 0.0
        for i, b in enumerate(bars):
            acc += b["h"] - b["l"]
            if i >= n:
                acc -= bars[i - n]["h"] - bars[i - n]["l"]
            out.append(acc / n if i >= n - 1 else 0.0)
        return out
    return _cached("atr", bars, n, build)


def improved(p: ImprovedParams | None = None, other: list[dict] | None = None):
    p = p or ImprovedParams()
    other_idx = {b["t"]: k for k, b in enumerate(other)} if other else {}
    state = {"bars": None, "rng": None, "orng": None}

    def strat(i: int, bars: list[dict], equity: float) -> Optional[OrderGroup]:
        if state["bars"] is not bars:
            state["bars"] = bars
            state["rng"] = ranges(bars, p.window)
            state["orng"] = ranges(other, p.window) if other else None
            state["atr"] = mean_range(bars) if p.width_atr else None
        b = bars[i]
        if in_blackout(b["t"], p) or in_blackout(b["t"] + 60_000 * p.expire, p):
            return None
        def box_ok(rr, k):
            if not rr or rr["bot"] < p.touches or rr["top"] < p.touches:
                return False
            if p.width_atr:
                a = state["atr"][k]
                return a > 0 and p.width_atr[0] * a <= rr["hi"] - rr["lo"] <= p.width_atr[1] * a
            return p.min_width <= rr["width"] <= p.max_width

        r = state["rng"][i]
        prev_r = state["rng"][i - 1] if i else None
        if not box_ok(r, i) and not (p.breakout and box_ok(prev_r, i - 1)):
            return None
        c = b["c"]
        drift = 0.0
        if i >= p.trend_bars:
            drift = c / bars[i - p.trend_bars]["c"] - 1

        twin_quiet = True
        if p.cross_confirm and other:
            k = other_idx.get(b["t"])
            orr = state["orng"][k] if k is not None else None
            if orr is None:
                return None
            oc = other[k]["c"]
            twin_quiet = orr["lo"] < oc < orr["hi"]

        def size(entry: float, stop: float) -> tuple[float, float]:
            dist = abs(entry - stop) / entry
            notional = min(equity * p.risk_frac / dist, equity * p.max_leverage)
            return notional / p.max_leverage, p.max_leverage

        orders: list[Order] = []
        if p.fade and box_ok(r, i) and abs(drift) <= p.trend_max and twin_quiet:
            lo, hi = r["lo"], r["hi"]
            h = hi - lo
            if c <= lo + 0.35 * h:   # near the bottom: buy limit
                e = lo + p.entry_in * h
                if e < c:
                    orders.append(Order("long", e, lo + p.tp_at * h, lo - p.sl_out * h, "fade_long", p.time_stop))
            elif c >= hi - 0.35 * h:  # near the top: sell limit
                e = hi - p.entry_in * h
                if e > c:
                    orders.append(Order("short", e, hi - p.tp_at * h, hi + p.sl_out * h, "fade_short", p.time_stop))
        if p.breakout and not orders:
            prev = state["rng"][i - 1] if i else None
            if box_ok(prev, i - 1):
                ph = prev["hi"] - prev["lo"]
                vol_ok = True
                if p.bo_vol:
                    avg = sum(x["v"] for x in bars[i - p.window:i]) / p.window
                    vol_ok = b["v"] >= p.bo_vol * avg
                if vol_ok and c >= prev["hi"] + p.bo_confirm * ph:
                    e = c if p.bo_market else prev["hi"] + p.bo_confirm * ph * 0.5
                    orders.append(Order("long", e, c + p.bo_tp * ph, prev["hi"] - p.bo_sl_in * ph,
                                        "bo_long", p.time_stop, p.bo_market))
                elif vol_ok and c <= prev["lo"] - p.bo_confirm * ph:
                    e = c if p.bo_market else prev["lo"] - p.bo_confirm * ph * 0.5
                    orders.append(Order("short", e, c - p.bo_tp * ph, prev["lo"] + p.bo_sl_in * ph,
                                        "bo_short", p.time_stop, p.bo_market))
        if not orders:
            return None
        od = orders[0]
        margin, lev = size(od.price, od.sl)
        return OrderGroup(orders, margin=margin, leverage=lev, expire_bars=p.expire)

    return strat


# Chosen on the train split only (best worst-case profit factor over both
# symbols, >= 40 trades each), then checked on validation and the last 2 days.
FINAL = ImprovedParams(
    fade=False, breakout=True, window=90, width_atr=(4, 10), bo_confirm=0.1, bo_tp=2.5,
    bo_sl_in=0.5, bo_vol=0.0, bo_market=True, trade_weekend=False, trend_max=1.0,
    time_stop=120, risk_frac=0.02, max_leverage=10,
)
