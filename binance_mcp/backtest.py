"""Backtest of the "range + hedge" method on 1-minute candles, for any Binance symbol.

The method: when price is squeezed in a narrow range, short near the top / long near the bottom,
and place a conditional order in the opposite direction just outside the range (the hedge).
Ranges are detected on closed 1m candles; fills are simulated on 1s candles when available.
Anything ambiguous inside one candle is resolved against the trader (stop before target).
Read-only: this never places orders.
"""

from __future__ import annotations

import csv
import io
import time
import urllib.error
import urllib.request
import zipfile
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from typing import Any

from . import market as md
from .client import TIMEOUT, USER_AGENT, BinanceError, client

MIN = 60_000
DAY = 86_400_000
ARCHIVE = "https://data.binance.vision/data/futures/um/daily/klines"
Bar = tuple[int, float, float, float, float]  # open time, open, high, low, close

DEFAULTS: dict[str, Any] = {
    "window": 60,         # minutes of closed candles that define the range
    "min_width": 0.008,   # range width / low
    "max_width": 0.02,
    "flips": 3,           # alternating visits to the top and bottom 15% of the range
    "edge": 0.10,         # entry distance from the range edge, as a share of its width
    "hedge_gap": 0.30,    # hedge trigger distance outside the range, as a share of its width
    "tp": 0.01,           # price moves: 1% = 10% ROI at 10x
    "sl": 0.02,
    "leverage": 10.0,
    "margin": 0.5,        # share of equity used as margin per position
    "maker": 0.0002,
    "taker": 0.0005,
    "slip_ticks": 1,
    "hedge": True,
    "trail": None,        # trailing stop for the hedge leg, replaces its take profit
    "risk": None,         # share of equity lost at the stop; overrides "margin"
}

VARIANTS: dict[str, tuple[str, dict[str, Any]]] = {
    "original": ("Orijinal yöntem (hedge + sabit kâr al)", {}),
    "trail": ("Hedge'e %1 takip eden stop", {"trail": 0.01}),
    "nohedge": ("Hedge yok, sadece stop", {"hedge": False}),
    "risk1": ("Hedge yok + işlem başı %1 risk", {"hedge": False, "risk": 0.01}),
}


# ---------------------------------------------------------------- data
def _api_bars(sym: str, market: str, interval: str, start: int, end: int) -> list[Bar]:
    path = "/api/v3/klines" if market == "spot" else "/fapi/v1/klines"
    span = 1000 * (1000 if interval == "1s" else MIN)

    def page(t: int):
        return client.get(market, path, {"symbol": sym, "interval": interval, "startTime": t,
                                         "endTime": min(end, t + span) - 1, "limit": 1000})

    starts = list(range(start, end, span))
    if not starts:
        return []
    first = page(starts[0])  # settles which base URL works before going parallel
    with ThreadPoolExecutor(8) as pool:
        pages = [first, *pool.map(page, starts[1:])]
    return [(int(k[0]), float(k[1]), float(k[2]), float(k[3]), float(k[4])) for p in pages for k in p]


def _archive_day(sym: str, day: str) -> list[Bar]:
    url = f"{ARCHIVE}/{sym}/1m/{sym}-1m-{day}.zip"
    try:
        req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
        with urllib.request.urlopen(req, timeout=max(TIMEOUT, 30)) as resp:
            raw = resp.read()
    except urllib.error.HTTPError as exc:
        if exc.code == 404:  # not listed yet, or the day is not published yet
            return []
        raise BinanceError(f"Futures arşivi okunamadı ({day}): HTTP {exc.code}") from None
    except OSError as exc:
        raise BinanceError(f"Futures arşivi okunamadı ({day}): {exc}") from None
    with zipfile.ZipFile(io.BytesIO(raw)) as z:
        rows = csv.reader(io.StringIO(z.read(z.namelist()[0]).decode()))
        return [(int(r[0]), float(r[1]), float(r[2]), float(r[3]), float(r[4])) for r in rows if r and r[0].isdigit()]


def _archive_bars(sym: str, days: int, now: int) -> list[Bar]:
    today = datetime.fromtimestamp(now / 1000, timezone.utc).date()
    # Two spare days: one for the range warm-up, one in case yesterday is not published yet.
    names = [str(today - timedelta(days=i)) for i in range(days + 2, 0, -1)]
    with ThreadPoolExecutor(8) as pool:
        return [b for part in pool.map(lambda d: _archive_day(sym, d), names) for b in part]


def _tick(sym: str) -> float | None:
    info = client.get("spot", "/api/v3/exchangeInfo", {"symbol": sym}, cache_ttl=3600)
    for f in info["symbols"][0].get("filters", []):
        if f["filterType"] == "PRICE_FILTER":
            return float(f["tickSize"])
    return None


def _guess_tick(bars: list[Bar]) -> float:
    """Smallest price step seen in the data (futures metadata is not reachable everywhere)."""
    decimals = max(len(repr(b[4]).partition(".")[2]) if "e" not in repr(b[4]) else 8 for b in bars[-2000:])
    return 10.0 ** -decimals


# ---------------------------------------------------------------- strategy
def find_ranges(bars: list[Bar], window: int, max_width: float) -> dict[int, tuple[float, float, int]]:
    """{minute at which the range is known: (high, low, flips)} from the previous `window` closed candles."""
    out = {}
    for i in range(window - 1, len(bars)):
        w = bars[i - window + 1:i + 1]
        if w[-1][0] - w[0][0] != (window - 1) * MIN:
            continue  # gap in the data
        hi, lo = max(b[2] for b in w), min(b[3] for b in w)
        width = hi - lo
        if width <= 0 or width / lo > max_width:
            continue
        top, bottom = hi - 0.15 * width, lo + 0.15 * width
        state = flips = 0
        for b in w:
            up, down = b[2] >= top, b[3] <= bottom
            if up == down:
                continue
            side = 1 if up else -1
            if side != state:
                state, flips = side, flips + 1
        out[bars[i][0] + MIN] = (hi, lo, flips)
    return out


def simulate(bars: list[Bar], ranges: dict[int, tuple[float, float, int]], tick: float,
             params: dict[str, Any] | None = None) -> dict[str, Any]:
    """Run the method over `bars` (1s or 1m). Equity starts at 1.0 and compounds."""
    p = {**DEFAULTS, **(params or {})}
    slip, lev = p["slip_ticks"] * tick, p["leverage"]
    minute_bars = len(bars) > 1 and bars[1][0] - bars[0][0] >= MIN
    eq = peak = 1.0
    drawdown = 0.0
    legs: list[dict[str, Any]] = []
    trades: list[dict[str, Any]] = []
    setups: list[dict[str, Any]] = []
    order = None   # resting range for this minute
    hedge = None   # (side, trigger price)

    def enter(kind, side, price, fee, t, tp, sl, margin):
        legs.append({"kind": kind, "side": side, "entry": price, "fee": fee, "t": t, "tp": tp, "sl": sl,
                     "margin": eq * margin, "best": price})

    def leave(g, price, fee, t, why):
        nonlocal eq, peak, drawdown
        roi = (g["side"] * (price / g["entry"] - 1) - g["fee"] - fee * price / g["entry"]) * lev
        pnl = g["margin"] * roi
        eq += pnl
        peak = max(peak, eq)
        drawdown = max(drawdown, 1 - eq / peak)
        legs.remove(g)
        setups[-1]["pnl"] += pnl
        trades.append({"kind": g["kind"], "side": "LONG" if g["side"] > 0 else "SHORT", "opened": g["t"],
                       "closed": t, "entry": g["entry"], "exit": price, "why": why, "roi": roi, "pnl": pnl})

    for t, o, h, l, c in bars:
        if t % MIN == 0:
            r = ranges.get(t)
            order = r if (r and not legs and r[2] >= p["flips"]
                          and p["min_width"] <= (r[0] - r[1]) / r[1] <= p["max_width"]) else None

        # 1) exits, stop first
        for g in legs[:]:
            s = g["side"]
            worst, best = (l, h) if s > 0 else (h, l)
            if p["trail"] and g["kind"] == "hedge":
                trail = g["best"] * (1 - s * p["trail"])
                g["sl"] = max(g["sl"], trail) if s > 0 else min(g["sl"], trail)
            if s * (worst - g["sl"]) <= 0:
                price = (min(o, g["sl"]) if s > 0 else max(o, g["sl"])) - s * slip
                leave(g, price, p["taker"], t, "SL" if s * (price - g["entry"]) < 0 else "TRAIL")
            elif g["tp"] and s * (best - g["tp"]) > 0:  # must trade through, not just touch
                leave(g, g["tp"], p["maker"], t, "TP")
            else:
                g["best"] = max(g["best"], h) if s > 0 else min(g["best"], l)
        if hedge and not any(g["kind"] == "main" for g in legs):
            hedge = None  # main position is closed, so its hedge order is cancelled

        # 2) entry at the edge of the range
        opened = None
        if order and not legs:
            hi, lo, _ = order
            width = hi - lo
            top, bottom = hi - p["edge"] * width, lo + p["edge"] * width
            side = 0
            if h > top:
                side, (price, fee) = -1, ((o - slip, p["taker"]) if o > top else (top, p["maker"]))
            elif l < bottom:
                side, (price, fee) = 1, ((o + slip, p["taker"]) if o < bottom else (bottom, p["maker"]))
            if side:
                margin = p["margin"]
                if p["risk"]:
                    margin = min(1.0, p["risk"] / ((p["sl"] + 2 * p["taker"]) * lev))
                setups.append({"t": t, "pnl": 0.0, "hedged": False})
                enter("main", side, price, fee, t, price * (1 + side * p["tp"]), price * (1 - side * p["sl"]), margin)
                opened, order = legs[-1], None
                if p["hedge"]:
                    hedge = (-side, (hi if side < 0 else lo) - side * p["hedge_gap"] * width)

        # 3) hedge trigger
        if hedge:
            s, level = hedge
            if (h >= level) if s > 0 else (l <= level):
                price = level if opened else (max(o, level) if s > 0 else min(o, level))
                price += s * slip
                enter("hedge", s, price, p["taker"], t, None if p["trail"] else price * (1 + s * p["tp"]),
                      price * (1 - s * p["sl"]), p["margin"])
                setups[-1]["hedged"], hedge = True, None

        # 4) a 1m entry candle can also hit the stop
        if minute_bars and opened in legs:
            s = opened["side"]
            if s * ((l if s > 0 else h) - opened["sl"]) <= 0:
                leave(opened, opened["sl"] - s * slip, p["taker"], t, "SL")
        if eq <= 0.05:
            break

    if bars:
        for g in legs[:]:
            leave(g, bars[-1][4], p["taker"], bars[-1][0], "OPEN")
    return {"equity": eq, "drawdown": drawdown, "trades": trades, "setups": setups}


# ---------------------------------------------------------------- report
def _summary(label: str, r: dict[str, Any]) -> dict[str, Any]:
    pnl = [s["pnl"] for s in r["setups"]]
    hedged = [s["pnl"] for s in r["setups"] if s["hedged"]]
    gain = sum(x["pnl"] for x in r["trades"] if x["pnl"] > 0)
    loss = -sum(x["pnl"] for x in r["trades"] if x["pnl"] <= 0)
    return {"name": label, "setups": len(pnl), "wins": sum(x > 0 for x in pnl), "losses": sum(x <= 0 for x in pnl),
            "hedged_setups": len(hedged), "hedged_wins": sum(x > 0 for x in hedged),
            "net_pct": round(100 * (r["equity"] - 1), 2), "max_drawdown_pct": round(100 * r["drawdown"], 2),
            "profit_factor": round(gain / loss, 2) if loss else None}


def backtest(symbol: str, days: int = 3, market: str = "spot", fine: bool | None = None,
             **params: Any) -> dict[str, Any]:
    """Compare the method's variants on the last `days` days. `params` override DEFAULTS."""
    days = int(days)
    if not 1 <= days <= 60:
        raise BinanceError("days 1 ile 60 arasında olmalı.")
    p = {**DEFAULTS, **{k: v for k, v in params.items() if v is not None}}
    p["window"] = int(p["window"])
    if not 10 <= p["window"] <= 1440 or not 0 <= p["min_width"] < p["max_width"]:
        raise BinanceError("window 10-1440 dakika olmalı ve min_width < max_width olmalı.")
    if min(p["tp"], p["sl"], p["leverage"], p["margin"]) <= 0:
        raise BinanceError("tp, sl, leverage ve margin sıfırdan büyük olmalı.")
    m, sym = md._market(market), md.normalize_symbol(symbol)
    now = int(time.time() * 1000) // MIN * MIN
    warm = p["window"] * MIN
    notes = ["Fonlama (funding) ücreti ve likidasyon dahil değil."]

    source = "api"
    try:
        minute = _api_bars(sym, m, "1m", now - days * DAY - warm, now)
    except BinanceError as exc:
        if m != "futures" or not ("451" in str(exc) or "403" in str(exc)):
            raise
        source, minute = "data.binance.vision", _archive_bars(sym, days, now)
        notes.append("Futures API engelli: günlük arşiv kullanıldı, bugünün verisi yok.")
    if not minute:
        raise BinanceError(f"{sym} için {m} piyasasında mum verisi bulunamadı.")
    end = minute[-1][0] + MIN
    start = max(end - days * DAY, minute[0][0] + warm)

    use_1s = m == "spot" and (days <= 3 if fine is None else fine)
    if fine and m != "spot":
        notes.append("1 saniyelik mum yalnızca spot piyasada var; 1 dakikalık kullanıldı.")
    bars = _api_bars(sym, m, "1s", start, end) if use_1s else [b for b in minute if b[0] >= start]
    tick = (_tick(sym) if m == "spot" else None) or _guess_tick(minute)
    ranges = find_ranges(minute, p["window"], p["max_width"])

    results, trades = {}, []
    for key, (label, override) in VARIANTS.items():
        r = simulate(bars, ranges, tick, {**p, **override})
        results[key] = _summary(label, r)
        if key == "original":
            trades = [{**x, "opened": md.fmt_time(x["opened"]), "closed": md.fmt_time(x["closed"]),
                       "entry": md.n(x["entry"], 6), "exit": md.n(x["exit"], 6),
                       "roi_pct": round(100 * x["roi"], 1)} for x in r["trades"]]
            for x in trades:
                del x["roi"], x["pnl"]
            if any(x["why"] == "OPEN" for x in trades):
                notes.append("Dönem sonunda açık kalan işlem son fiyattan kapatıldı (OPEN).")
    if results["original"]["setups"] < 30:
        notes.append("30'dan az kurulum var: sonuç istatistiksel olarak zayıf, --days ile uzatın.")
    return {"symbol": sym, "market": m, "from": f"{md.fmt_time(start)} ({md.TZ_LABEL})",
            "to": f"{md.fmt_time(end)} ({md.TZ_LABEL})", "source": source, "fill_candles": "1s" if use_1s else "1m",
            "params": {**p, "tick": tick}, "results": results, "original_trades": trades, "notes": notes}


def format_report(r: dict[str, Any]) -> str:
    lines = [f"{r['symbol']} {r['market']} | {r['from']} -> {r['to']} | dolum: {r['fill_candles']} mum", "",
             f"{'Versiyon':40s}{'Kurulum':>8s}{'Kârlı':>7s}{'Hedge K/T':>11s}{'Net %':>9s}{'Düşüş %':>9s}{'PF':>6s}"]
    for v in r["results"].values():
        pf = "-" if v["profit_factor"] is None else f"{v['profit_factor']:.2f}"
        lines.append(f"{v['name']:40s}{v['setups']:8d}{v['wins']:7d}"
                     f"{str(v['hedged_wins']) + '/' + str(v['hedged_setups']):>11s}"
                     f"{v['net_pct']:+9.1f}{v['max_drawdown_pct']:9.1f}{pf:>6s}")
    if r["original_trades"]:
        lines += ["", "Orijinal yöntemin işlemleri:"]
        lines += [f"  {x['opened']} -> {x['closed']}  {x['kind']:5s} {x['side']:5s} "
                  f"{x['entry']:g} -> {x['exit']:g}  {x['why']:5s} {x['roi_pct']:+.1f}% ROI" for x in r["original_trades"]]
    return "\n".join(lines + [""] + [f"Not: {x}" for x in r["notes"]] + ["Yatırım tavsiyesi değildir."])
