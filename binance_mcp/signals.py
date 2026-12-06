"""Short-term signal scanner for a watchlist (Python twin of web/engine.js).

Every coin gets component scores in -1..+1 (aggressive trade flow, order-book
imbalance, second-level momentum, 1m/3m/5m momentum, 15m trend, futures OI and
funding). Their weighted sum is a score in -100..+100 (+ = LONG, - = SHORT).
Target, stop and time estimate come from the coin's own volatility (ATR), and a
trade plan is given for 5x / 10x / 20x isolated leverage with fees included.

Keep the constants and formulas in sync with web/engine.js.
"""

from __future__ import annotations

import math
import time
from concurrent.futures import ThreadPoolExecutor
from typing import Any

from . import indicators as ind
from .client import BinanceError, client
from .market import PATHS, TZ_LABEL, fmt_time, n

DEFAULT_WATCHLIST = ["SUN", "TRX", "JST", "GENIUS", "SC", "KMNO", "HYPE", "LUNC", "NIGHT", "LISTA"]

WEIGHTS = {"flow30": 0.18, "flow120": 0.07, "book": 0.15, "micro": 0.12, "m1": 0.14, "m3": 0.10,
           "m5": 0.10, "t15": 0.10, "deriv": 0.04}
DEFAULTS = {"min_target": 0.5, "max_minutes": 15.0, "rr": 1.6, "taker_fee": 0.05, "mmr": 1.0, "threshold": 60}


def _clamp(x: float, a: float, b: float) -> float:
    return max(a, min(b, x))


def _sign(x: float) -> int:
    return (x > 0) - (x < 0)


def book_imbalance(bids: list[tuple[float, float]], asks: list[tuple[float, float]], mid: float,
                   half_pct: float = 0.25) -> float:
    if not bids or not asks or not mid:
        return 0.0

    def side(levels):
        return sum(p * q * math.exp(-(abs(p - mid) / mid * 100) / half_pct) for p, q in levels)

    b, a = side(bids), side(asks)
    return (b - a) / (b + a) if b + a > 0 else 0.0


def flow(trades: list[dict], now: float, ms: float) -> dict[str, float]:
    buy = sell = 0.0
    cnt = 0
    for t in reversed(trades):
        if t["T"] < now - ms:
            break
        v = t["p"] * t["q"]
        if t["buy"]:
            buy += v
        else:
            sell += v
        cnt += 1
    tot = buy + sell
    ratio = (buy - sell) / tot if tot > 0 else 0.0
    return {"ratio": ratio, "conf": ratio * (cnt / (cnt + 6)), "quote": tot, "n": cnt}


def price_at(trades: list[dict], k1: list[dict], ts: float) -> float | None:
    """Last traded price at or before ts (falls back to the 1m candle that contains ts)."""
    for t in reversed(trades):
        if t["T"] <= ts:
            return t["p"]
    for k in reversed(k1):
        if k["t"] <= ts:
            return k["o"]
    return trades[0]["p"] if trades else None


def momentum(candles: list[dict]) -> float | None:
    if not candles or len(candles) < 22:
        return None
    closes = [k["c"] for k in candles]
    e9, e21 = ind.last(ind.ema(closes, 9)), ind.last(ind.ema(closes, 21))
    a = ind.last(ind.atr([k["h"] for k in candles], [k["l"] for k in candles], closes, 14))
    last = closes[-1]
    if not a or not last or not e21 or e9 is None:
        return None
    a_pct = max(a / last * 100, 1e-6)
    d = (e9 - e21) / e21 * 100
    slope = (last - closes[-4]) / last * 100
    return _clamp(0.6 * math.tanh(1.5 * d / a_pct) + 0.4 * math.tanh(slope / a_pct), -1, 1)


def _atr_pct(candles: list[dict], price: float) -> float:
    c = candles[-60:]
    a = ind.last(ind.atr([k["h"] for k in c], [k["l"] for k in c], [k["c"] for k in c], 14)) or 0.0
    return a / price * 100 if price else 0.0


def evaluate(coin: dict[str, Any], s: dict[str, float], now: float) -> dict[str, Any]:
    k = coin["k"]
    k1, k3, k5, k15 = k.get("1m", []), k.get("3m", []), k.get("5m", []), k.get("15m", [])
    last, book = coin.get("last"), coin.get("book")
    if not last or len(k1) < 30 or len(k3) < 22 or len(k5) < 22 or len(k15) < 22 or not book \
            or not book["bids"] or not book["asks"]:
        return {"ready": False, "why": "yetersiz veri"}
    bid, ask = book["bids"][0][0], book["asks"][0][0]
    mid = (bid + ask) / 2
    spread_pct = (ask - bid) / mid * 100
    tick_pct = coin.get("tick", 0) / mid * 100 if coin.get("tick") else 0.0
    atr1, atr5 = _atr_pct(k1, last), _atr_pct(k5, last)
    a1 = max(atr1, 1e-6)
    trades = coin.get("trades", [])
    f30, f120 = flow(trades, now, 30000), flow(trades, now, 120000)
    p15, p60 = price_at(trades, k1, now - 15000), price_at(trades, k1, now - 60000)
    ch15 = (last - p15) / p15 * 100 if p15 else 0.0
    ch60 = (last - p60) / p60 * 100 if p60 else 0.0

    c = {
        "flow30": f30["conf"], "flow120": f120["conf"],
        "book": book_imbalance(book["bids"], book["asks"], mid),
        "micro": _clamp(0.6 * math.tanh(2 * ch15 / a1) + 0.4 * math.tanh(ch60 / a1), -1, 1),
        "m1": momentum(k1) or 0.0, "m3": momentum(k3) or 0.0, "m5": momentum(k5) or 0.0,
        "t15": momentum(k15) or 0.0, "deriv": 0.0,
    }
    oi_chg, funding = coin.get("oi_chg15"), coin.get("funding")
    if oi_chg is not None or funding is not None:
        pch = last - k15[-1]["o"]
        oi = _sign(pch) * math.tanh(oi_chg / 1.5) if oi_chg is not None else 0.0
        fund = -math.tanh(funding * 100 / 0.05) if funding is not None else 0.0
        c["deriv"] = _clamp(0.7 * oi + 0.3 * fund, -1, 1)

    raw = sum(WEIGHTS[key] * c[key] for key in WEIGHTS)
    r1 = ind.last(ind.rsi([x["c"] for x in k1][-100:], 14))
    r5 = ind.last(ind.rsi([x["c"] for x in k5][-100:], 14))
    vols = [x["v"] for x in k1]
    prev = vols[-22:-2]
    avg_prev = sum(prev) / max(len(prev), 1)
    elapsed = _clamp((now - k1[-1]["t"]) / 60000, 0.25, 1)
    vol_ratio = max(vols[-2], vols[-1] / elapsed) / avg_prev if avg_prev > 0 else 1.0
    warn: list[str] = []
    if raw > 0 and ((r1 is not None and r1 > 78) or (r5 is not None and r5 > 75)):
        raw *= 0.7
        warn.append("RSI aşırı alımda")
    if raw < 0 and ((r1 is not None and r1 < 22) or (r5 is not None and r5 < 25)):
        raw *= 0.7
        warn.append("RSI aşırı satımda")
    if vol_ratio > 2:
        raw *= 1.15
    d = _sign(raw)
    agree = sum(1 for x in ("flow30", "book", "micro", "m1", "m3", "m5") if _sign(c[x]) == d and abs(c[x]) > 0.1)
    if agree >= 5:
        raw *= 1.1
    if d and _sign(c["t15"]) == -d and abs(c["t15"]) > 0.3:
        warn.append("15dk trend ters yönde")
    raw = _clamp(raw, -1, 1)
    score = round(raw * 100)
    side = "LONG" if score > 0 else "SHORT" if score < 0 else None

    target = max(s["min_target"], min(0.8 * atr5, max(1.2, s["min_target"])))
    stop = max(target / s["rr"], max(1.0 * atr1, 3 * tick_pct, 2 * spread_pct, 0.15))
    t_min = max(1.0, target / a1)
    t_max = max(t_min + 1, (target / a1) ** 2)
    t_mid = math.sqrt(t_min * t_max)
    return {
        "ready": True, "score": score, "side": side, "comps": c, "bid": bid, "ask": ask, "mid": mid,
        "spread_pct": spread_pct, "atr1_pct": atr1, "atr5_pct": atr5, "rsi1": r1, "rsi5": r5,
        "vol_ratio": vol_ratio, "flow30": f30, "ch15": ch15, "ch60": ch60, "agree": agree,
        "target_pct": target, "stop_pct": stop, "rr_ok": target / stop >= 1.2,
        "t_min": t_min, "t_mid": t_mid, "t_max": t_max, "slow": t_mid > s["max_minutes"],
        "warn": warn, "reasons": reasons(c, side, vol_ratio, f30),
    }


def reasons(c: dict[str, float], side: str | None, vol_ratio: float, f30: dict[str, float]) -> list[str]:
    if not side:
        return []
    d = 1 if side == "LONG" else -1
    r: list[str] = []
    pct_buy = round((f30["ratio"] + 1) * 50)
    if c["flow30"] * d > 0.25:
        r.append(f"Son 30 sn alımlar baskın (%{pct_buy} alım)" if d > 0 else f"Son 30 sn satışlar baskın (%{100 - pct_buy} satış)")
    if c["book"] * d > 0.2:
        r.append("Defterde alıcılar ağır" if d > 0 else "Defterde satıcılar ağır")
    if c["micro"] * d > 0.3:
        r.append("Fiyat son saniyelerde hızlanıyor " + ("↑" if d > 0 else "↓"))
    tfs = [lbl for key, lbl in (("m1", "1dk"), ("m3", "3dk"), ("m5", "5dk")) if c[key] * d > 0.2]
    if tfs:
        r.append(f"{'/'.join(tfs)} momentum {'yukarı' if d > 0 else 'aşağı'}")
    if c["t15"] * d > 0.2:
        r.append("15dk trend aynı yönde")
    if c["deriv"] * d > 0.2:
        r.append("OI/fonlama destekliyor")
    if vol_ratio > 2:
        r.append(f"Hacim patlaması x{vol_ratio:.1f}")
    return r


def _round_tick(p: float, tick: float, mode: str) -> float:
    if not tick:
        return p
    x = p / tick
    r = math.floor(x + 1e-9) if mode == "down" else math.ceil(x - 1e-9) if mode == "up" else round(x)
    return round(r * tick, 12)


def plan(ev: dict[str, Any], s: dict[str, float], tick: float) -> dict[str, Any] | None:
    if not ev.get("ready") or not ev.get("side"):
        return None
    long = ev["side"] == "LONG"
    d = 1 if long else -1
    entry = ev["bid"] if long else ev["ask"]
    tp = _round_tick(entry * (1 + d * ev["target_pct"] / 100), tick, "up" if long else "down")
    sl = _round_tick(entry * (1 - d * ev["stop_pct"] / 100), tick, "down" if long else "up")
    tp_pct, sl_pct = abs(tp - entry) / entry * 100, abs(sl - entry) / entry * 100
    fee = 2 * s["taker_fee"]
    levs = []
    for lev in (5, 10, 20):
        liq_move = 1 / lev - s["mmr"] / 100
        levs.append({"leverage": f"{lev}x isolated", "margin_pnl_at_target_pct": round((tp_pct - fee) * lev, 2),
                     "margin_pnl_at_stop_pct": round(-(sl_pct + fee) * lev, 2),
                     "approx_liquidation": n(entry * (1 - d * liq_move), 8)})
    return {"side": ev["side"], "entry_limit": n(entry, 10), "target": n(tp, 10), "target_pct": round(tp_pct, 3),
            "stop": n(sl, 10), "stop_pct": round(sl_pct, 3), "reward_risk": round(tp_pct / sl_pct, 2),
            "eta_minutes": {"typical": round(ev["t_mid"], 1), "fast": round(ev["t_min"], 1), "slow": round(ev["t_max"], 1)},
            "round_trip_fee_pct": fee, "leverage": levs}


# ------------------------------------------------------------------ data
def _k(rows: list[list[Any]], mult: float = 1.0) -> list[dict]:
    return [{"t": int(r[0]), "o": float(r[1]) * mult, "h": float(r[2]) * mult, "l": float(r[3]) * mult,
             "c": float(r[4]) * mult, "v": float(r[5]) / mult} for r in rows]


def _tick(info: dict) -> float:
    for f in info.get("filters", []):
        if f.get("filterType") == "PRICE_FILTER":
            return float(f["tickSize"])
    return 0.0


def _resolve(base: str, market: str, fut_info: dict | None) -> tuple[str, str, float] | None:
    base = base.upper().strip().removesuffix("USDT")
    if market == "futures" and fut_info:
        for cand in (f"{base}USDT", f"1000{base}USDT", f"1000000{base}USDT", f"1M{base}USDT"):
            m = next((x for x in fut_info["symbols"] if x["symbol"] == cand and x.get("contractType") == "PERPETUAL"
                      and x.get("status") == "TRADING"), None)
            if m:
                return m["symbol"], "futures", _tick(m)
    try:
        info = client.get("spot", "/api/v3/exchangeInfo", {"symbol": f"{base}USDT"}, cache_ttl=3600)
        m = info["symbols"][0]
        if m.get("status") == "TRADING":
            return m["symbol"], "spot", _tick(m)
    except (BinanceError, IndexError, KeyError):
        pass
    return None


def _load(sym: str, m: str, tick: float) -> dict[str, Any]:
    p = PATHS[m]
    coin: dict[str, Any] = {"sym": sym, "market": m, "tick": tick, "k": {}}
    for tf, lim in (("1m", 120), ("3m", 60), ("5m", 60), ("15m", 60)):
        coin["k"][tf] = _k(client.get(m, p["klines"], {"symbol": sym, "interval": tf, "limit": lim}))
    depth = client.get(m, p["depth"], {"symbol": sym, "limit": 20})
    coin["book"] = {"bids": [(float(a), float(b)) for a, b in depth["bids"]],
                    "asks": [(float(a), float(b)) for a, b in depth["asks"]]}
    trades = client.get(m, p["aggTrades"], {"symbol": sym, "limit": 1000})
    coin["trades"] = [{"T": int(t["T"]), "p": float(t["p"]), "q": float(t["q"]), "buy": not t["m"]} for t in trades]
    coin["last"] = coin["trades"][-1]["p"] if coin["trades"] else coin["k"]["1m"][-1]["c"]
    if m == "futures":
        try:
            prem = client.get("futures", "/fapi/v1/premiumIndex", {"symbol": sym})
            coin["funding"] = float(prem["lastFundingRate"])
        except (BinanceError, KeyError, ValueError):
            pass
        try:
            h = client.get("futures", "/futures/data/openInterestHist", {"symbol": sym, "period": "5m", "limit": 4})
            if len(h) >= 2:
                a, b = float(h[0]["sumOpenInterestValue"]), float(h[-1]["sumOpenInterestValue"])
                coin["oi_chg15"] = (b - a) / a * 100 if a else None
        except (BinanceError, KeyError, ValueError):
            pass
    return coin


def _chg(coin: dict, tf: str) -> float | None:
    arr = coin["k"].get(tf) or []
    return round((coin["last"] - arr[-1]["o"]) / arr[-1]["o"] * 100, 3) if arr and arr[-1]["o"] else None


def scan_watchlist(coins: list[str] | None = None, market: str = "futures", threshold: int = 60,
                   min_target_pct: float = 0.5, max_minutes: float = 15) -> dict[str, Any]:
    """Score every coin and return them sorted by signal strength, with trade plans."""
    s = dict(DEFAULTS, min_target=float(min_target_pct), max_minutes=float(max_minutes), threshold=int(threshold))
    bases = [c.upper().strip() for c in (coins or DEFAULT_WATCHLIST) if c and c.strip()]
    notes: list[str] = []
    fut_info = None
    want = "futures" if market.lower().startswith(("f", "v", "u", "p")) else "spot"
    if want == "futures":
        try:
            fut_info = client.get("futures", "/fapi/v1/exchangeInfo", cache_ttl=3600)
        except BinanceError as exc:
            notes.append(f"Vadeli veriye ulaşılamadı, spot verisi kullanıldı (fonlama/OI yok): {exc}")

    def work(base: str) -> dict[str, Any]:
        r = _resolve(base, want, fut_info)
        if not r:
            return {"coin": base, "error": "Binance'te USDT paritesi bulunamadı"}
        sym, m, tick = r
        try:
            coin = _load(sym, m, tick)
        except BinanceError as exc:
            return {"coin": base, "symbol": sym, "error": str(exc)}
        now = time.time() * 1000
        ev = evaluate(coin, s, now)
        row: dict[str, Any] = {"coin": base, "symbol": sym, "market": m, "price": n(coin["last"], 10)}
        if not ev["ready"]:
            row["status"] = ev["why"]
            return row
        strong = abs(ev["score"]) >= s["threshold"] and ev["rr_ok"] and not ev["slow"]
        status = ("SİNYAL " + ev["side"]) if strong else (
            f"yavaş (%{ev['target_pct']:.2f} ≈ {ev['t_mid']:.0f} dk)" if ev["slow"] else
            (f"{ev['side'].lower()} yaklaşıyor" if ev["side"] and abs(ev["score"]) >= 0.75 * s["threshold"] else "izleniyor"))
        row.update({
            "score": ev["score"], "side": ev["side"], "status": status,
            "chg_pct": {"15s": round(ev["ch15"], 3), **{tf: _chg(coin, tf) for tf in ("1m", "3m", "5m", "15m")}},
            "spread_pct": round(ev["spread_pct"], 4), "atr_1m_pct": round(ev["atr1_pct"], 3),
            "atr_5m_pct": round(ev["atr5_pct"], 3),
            "rsi_1m": round(ev["rsi1"], 1) if ev["rsi1"] is not None else None,
            "rsi_5m": round(ev["rsi5"], 1) if ev["rsi5"] is not None else None,
            "volume_ratio": round(ev["vol_ratio"], 2),
            "components": {k: round(v * 100) for k, v in ev["comps"].items()},
            "reasons": ev["reasons"], "warnings": ev["warn"],
        })
        if coin.get("funding") is not None:
            row["funding_pct"] = round(coin["funding"] * 100, 5)
        if coin.get("oi_chg15") is not None:
            row["oi_change_15m_pct"] = round(coin["oi_chg15"], 3)
        if ev["side"] and (strong or abs(ev["score"]) >= 0.75 * s["threshold"]):
            row["plan"] = plan(ev, s, tick)
        return row

    with ThreadPoolExecutor(max_workers=5) as pool:
        rows = list(pool.map(work, bases))
    rows.sort(key=lambda r: -abs(r.get("score", 0)))
    used = sorted({r["market"] for r in rows if "market" in r})
    return {
        "time": fmt_time(time.time() * 1000), "timezone": TZ_LABEL, "markets_used": used,
        "settings": {"threshold": s["threshold"], "min_target_pct": s["min_target"], "max_minutes": s["max_minutes"],
                     "reward_risk": s["rr"], "taker_fee_pct_per_side": s["taker_fee"]},
        "how_to_read": "score -100..+100: + LONG, - SHORT. |score| >= threshold with reward/risk ok and typical "
                       "ETA <= max_minutes = SİNYAL. components: flow30/flow120 = aggressive buy-sell balance, "
                       "book = order book imbalance near price, micro = last 15-60 s momentum, m1/m3/m5 = candle "
                       "momentum, t15 = 15m trend, deriv = futures OI/funding. Snapshot only; for live "
                       "second-by-second tracking use the web panel (web/index.html). Not financial advice.",
        "notes": notes,
        "coins": rows,
    }
