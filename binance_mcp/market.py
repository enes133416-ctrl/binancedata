"""Market data functions shared by the MCP server and the CLI.

Every function returns plain JSON-serialisable data, kept compact so an LLM can
read it cheaply. Times are shown in the timezone given by BINANCE_TZ_OFFSET
(hours from UTC, default 3 = Türkiye).
"""

from __future__ import annotations

import os
import time
from datetime import datetime, timedelta, timezone
from typing import Any

from . import indicators as ind
from .client import BinanceError, client

TZ_OFFSET = float(os.environ.get("BINANCE_TZ_OFFSET", "3"))
TZ = timezone(timedelta(hours=TZ_OFFSET))
TZ_LABEL = f"UTC{'+' if TZ_OFFSET >= 0 else '-'}{abs(TZ_OFFSET):g}"

SPOT_INTERVALS = ["1s", "1m", "3m", "5m", "15m", "30m", "1h", "2h", "4h", "6h", "8h", "12h", "1d", "3d", "1w", "1M"]
FUTURES_INTERVALS = SPOT_INTERVALS[1:]
FUTURES_DEPTH_LIMITS = [5, 10, 20, 50, 100, 500, 1000]
QUOTES = ["USDT", "USDC", "FDUSD", "TUSD", "BUSD", "TRY", "EUR", "BRL", "JPY", "BTC", "ETH", "BNB", "DAI", "USD"]
LEVERAGED_SUFFIXES = ("UP", "DOWN", "BULL", "BEAR")
_INTERVAL_ALIASES = {"1min": "1m", "5min": "5m", "15min": "15m", "30min": "30m", "1H": "1h", "4H": "4h",
                     "1D": "1d", "1W": "1w", "D": "1d", "W": "1w", "1mo": "1M", "1month": "1M"}

PATHS = {
    "spot": {
        "price": "/api/v3/ticker/price", "24hr": "/api/v3/ticker/24hr", "depth": "/api/v3/depth",
        "klines": "/api/v3/klines", "aggTrades": "/api/v3/aggTrades", "book": "/api/v3/ticker/bookTicker",
        "time": "/api/v3/time",
    },
    "futures": {
        "price": "/fapi/v1/ticker/price", "24hr": "/fapi/v1/ticker/24hr", "depth": "/fapi/v1/depth",
        "klines": "/fapi/v1/klines", "aggTrades": "/fapi/v1/aggTrades", "book": "/fapi/v1/ticker/bookTicker",
        "time": "/fapi/v1/time",
    },
}


# ----------------------------------------------------------------- helpers
def _market(market: str | None) -> str:
    m = (market or "spot").strip().lower()
    if m in ("spot", "s"):
        return "spot"
    if m in ("futures", "future", "f", "usdm", "usd-m", "perp", "perpetual", "vadeli"):
        return "futures"
    raise BinanceError(f"Geçersiz piyasa '{market}'. 'spot' veya 'futures' kullanın.")


def normalize_symbol(symbol: str) -> str:
    """'btc' -> BTCUSDT, 'eth/try' -> ETHTRY, 'SOL-USDC' -> SOLUSDC."""
    if not symbol or not symbol.strip():
        raise BinanceError("Sembol boş olamaz.")
    s = symbol.upper().strip()
    for ch in "/-_ :":
        s = s.replace(ch, "")
    if s.endswith("PERP"):
        s = s[:-4]
    if not any(s.endswith(q) and len(s) > len(q) for q in QUOTES):
        s += "USDT"
    return s


def _interval(interval: str, market: str) -> str:
    iv = _INTERVAL_ALIASES.get(interval.strip(), interval.strip())
    if iv not in SPOT_INTERVALS:
        iv_low = iv.lower()
        iv = iv_low if iv_low in SPOT_INTERVALS else iv
    allowed = SPOT_INTERVALS if market == "spot" else FUTURES_INTERVALS
    if iv not in allowed:
        raise BinanceError(f"Geçersiz zaman aralığı '{interval}'. Geçerli: {', '.join(allowed)}")
    return iv


def fmt_time(ms: int | float) -> str:
    return datetime.fromtimestamp(ms / 1000, TZ).strftime("%Y-%m-%d %H:%M")


def parse_time(value: str | int | None) -> int | None:
    """Accepts ms/second epoch or 'YYYY-MM-DD[ HH:MM[:SS]]' in the configured timezone."""
    if value is None or value == "":
        return None
    if isinstance(value, (int, float)) or str(value).strip().isdigit():
        v = int(value)
        return v * 1000 if v < 100_000_000_000 else v
    text = str(value).strip().replace("T", " ")
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M", "%Y-%m-%d", "%d.%m.%Y %H:%M", "%d.%m.%Y"):
        try:
            return int(datetime.strptime(text, fmt).replace(tzinfo=TZ).timestamp() * 1000)
        except ValueError:
            continue
    raise BinanceError(f"Tarih anlaşılamadı: '{value}'. Örnek: '2026-12-01' veya '2026-12-01 14:30'.")


def n(x: Any, sig: int = 8) -> float:
    """Round to significant digits to keep output short."""
    f = float(x)
    return float(f"{f:.{sig}g}") if f else 0.0


def pct(a: float, b: float) -> float | None:
    return round((a - b) / b * 100, 3) if b else None


def _round_opt(x: float | None, sig: int = 8) -> float | None:
    return None if x is None else n(x, sig)


def _trading_symbols(market: str) -> dict[str, dict[str, Any]]:
    info = client.exchange_info(market)
    return {s["symbol"]: s for s in info.get("symbols", []) if s.get("status") == "TRADING"}


# ------------------------------------------------------------------- prices
def get_prices(symbols: list[str] | None = None, market: str = "spot", quote: str | None = None) -> dict[str, Any]:
    m = _market(market)
    data = client.get(m, PATHS[m]["price"])
    prices = {d["symbol"]: n(d["price"], 10) for d in data}
    if symbols:
        wanted = [normalize_symbol(s) for s in symbols]
        found = {s: prices[s] for s in wanted if s in prices}
        missing = [s for s in wanted if s not in prices]
        out: dict[str, Any] = {"market": m, "prices": found}
        if missing:
            out["not_found"] = missing
    else:
        q = (quote or "USDT").upper()
        trading = _trading_symbols(m)
        found = {s: p for s, p in prices.items() if s in trading and trading[s].get("quoteAsset") == q}
        out = {"market": m, "quote": q, "count": len(found), "prices": dict(sorted(found.items()))}
    out["time"] = fmt_time(time.time() * 1000) + f" ({TZ_LABEL})"
    return out


def _ticker_row(t: dict[str, Any]) -> dict[str, Any]:
    return {
        "symbol": t["symbol"],
        "last": n(t["lastPrice"], 10),
        "change_pct": n(t["priceChangePercent"], 5),
        "change": n(t["priceChange"]),
        "open": n(t["openPrice"], 10),
        "high": n(t["highPrice"], 10),
        "low": n(t["lowPrice"], 10),
        "weighted_avg": n(t["weightedAvgPrice"], 10),
        "volume": n(t["volume"]),
        "quote_volume": n(t["quoteVolume"]),
        "trades": t.get("count"),
        **({"bid": n(t["bidPrice"], 10), "ask": n(t["askPrice"], 10)} if "bidPrice" in t else {}),
    }


def get_ticker_24h(symbol: str, market: str = "spot") -> dict[str, Any]:
    m = _market(market)
    sym = normalize_symbol(symbol)
    t = client.get(m, PATHS[m]["24hr"], {"symbol": sym})
    row = _ticker_row(t)
    row["market"] = m
    row["window"] = f"{fmt_time(t['openTime'])} -> {fmt_time(t['closeTime'])} ({TZ_LABEL})"
    if row["high"] != row["low"]:
        row["position_in_range_pct"] = round((row["last"] - row["low"]) / (row["high"] - row["low"]) * 100, 1)
    return row


def get_book_tickers(symbols: list[str] | None = None, market: str = "spot", quote: str | None = None) -> dict[str, Any]:
    """Best bid/ask (top of the order book) for many symbols at once."""
    m = _market(market)
    data = client.get(m, PATHS[m]["book"])
    rows = {d["symbol"]: d for d in data}
    if symbols:
        wanted = [normalize_symbol(s) for s in symbols]
    else:
        q = (quote or "USDT").upper()
        trading = _trading_symbols(m)
        wanted = sorted(s for s in rows if s in trading and trading[s].get("quoteAsset") == q)
    out = []
    for s in wanted:
        d = rows.get(s)
        if not d:
            continue
        bid, ask = float(d["bidPrice"]), float(d["askPrice"])
        mid = (bid + ask) / 2
        out.append({
            "symbol": s, "bid": n(bid, 10), "bid_qty": n(d["bidQty"]), "ask": n(ask, 10), "ask_qty": n(d["askQty"]),
            "spread_pct": round((ask - bid) / mid * 100, 6) if mid else None,
        })
    return {"market": m, "count": len(out), "books": out}


# --------------------------------------------------------------- order book
def _group(levels: list[tuple[float, float]], step: float, side: str) -> list[tuple[float, float]]:
    import math

    buckets: dict[float, float] = {}
    for p, q in levels:
        key = math.floor(p / step) * step if side == "bid" else math.ceil(p / step) * step
        key = round(key, 10)
        buckets[key] = buckets.get(key, 0.0) + q
    return sorted(buckets.items(), reverse=(side == "bid"))


def get_order_book(symbol: str, market: str = "spot", limit: int = 500, show_levels: int = 20,
                   group_step: float | None = None) -> dict[str, Any]:
    m = _market(market)
    sym = normalize_symbol(symbol)
    limit = max(1, min(int(limit), 5000 if m == "spot" else 1000))
    if m == "futures":
        limit = min((v for v in FUTURES_DEPTH_LIMITS if v >= limit), default=1000)
    book = client.get(m, PATHS[m]["depth"], {"symbol": sym, "limit": limit})
    bids = [(float(p), float(q)) for p, q in book["bids"]]
    asks = [(float(p), float(q)) for p, q in book["asks"]]
    if not bids or not asks:
        raise BinanceError(f"{sym} için emir defteri boş.")
    best_bid, best_ask = bids[0][0], asks[0][0]
    mid = (best_bid + best_ask) / 2

    bid_cover = (mid - bids[-1][0]) / mid * 100
    ask_cover = (asks[-1][0] - mid) / mid * 100
    bands = {}
    for band in (0.1, 0.25, 0.5, 1, 2, 5, 10):
        if band > min(bid_cover, ask_cover) + 1e-9:
            break
        b_not = sum(p * q for p, q in bids if p >= mid * (1 - band / 100))
        a_not = sum(p * q for p, q in asks if p <= mid * (1 + band / 100))
        tot = b_not + a_not
        bands[f"±{band}%"] = {
            "bid_notional": n(b_not, 6), "ask_notional": n(a_not, 6),
            "imbalance": round((b_not - a_not) / tot, 4) if tot else 0,
        }

    gb = _group(bids, group_step, "bid") if group_step else bids
    ga = _group(asks, group_step, "ask") if group_step else asks

    def walls(levels):
        top = sorted(levels, key=lambda x: x[0] * x[1], reverse=True)[:5]
        return [{"price": n(p, 10), "qty": n(q), "notional": n(p * q, 6), "dist_pct": round(abs(p - mid) / mid * 100, 3)}
                for p, q in top]

    def table(levels):
        cum, rows = 0.0, []
        for p, q in levels[: max(0, int(show_levels))]:
            cum += q
            rows.append([n(p, 10), n(q), n(cum)])
        return rows

    tot_bid_q = sum(q for _, q in bids)
    tot_ask_q = sum(q for _, q in asks)
    return {
        "symbol": sym,
        "market": m,
        "time": fmt_time(time.time() * 1000) + f" ({TZ_LABEL})",
        "depth_levels_fetched": {"bids": len(bids), "asks": len(asks)},
        "best_bid": n(best_bid, 10), "best_ask": n(best_ask, 10), "mid": n(mid, 10),
        "spread": n(best_ask - best_bid), "spread_pct": round((best_ask - best_bid) / mid * 100, 5),
        "range_covered_pct": {"bids": round(bid_cover, 3), "asks": round(ask_cover, 3)},
        "total_qty": {"bids": n(tot_bid_q), "asks": n(tot_ask_q)},
        "total_notional": {"bids": n(sum(p * q for p, q in bids), 6), "asks": n(sum(p * q for p, q in asks), 6)},
        "depth_bands": bands,
        "biggest_walls": {"bids": walls(gb), "asks": walls(ga)},
        "grouped_by": group_step,
        "levels_columns": ["price", "qty", "cumulative_qty"],
        "bids": table(gb),
        "asks": table(ga),
    }


# ------------------------------------------------------------------- klines
def fetch_klines(sym: str, interval: str, market: str, limit: int = 100, start_ms: int | None = None,
                 end_ms: int | None = None) -> list[list[Any]]:
    """Fetch up to `limit` klines, paginating beyond the per-request maximum."""
    per_req = 1000 if market == "spot" else 1500
    limit = max(1, min(int(limit), 5000))
    path = PATHS[market]["klines"]
    out: list[list[Any]] = []
    if start_ms is not None:
        cursor = start_ms
        while len(out) < limit:
            req = min(per_req, limit - len(out))
            batch = client.get(market, path, {"symbol": sym, "interval": interval, "startTime": cursor,
                                              "endTime": end_ms, "limit": req})
            if not batch:
                break
            out.extend(batch)
            cursor = batch[-1][6] + 1
            if len(batch) < req or (end_ms and cursor > end_ms):
                break
    else:
        cursor_end = end_ms
        while len(out) < limit:
            req = min(per_req, limit - len(out))
            batch = client.get(market, path, {"symbol": sym, "interval": interval, "endTime": cursor_end,
                                              "limit": req})
            if not batch:
                break
            out = batch + out
            cursor_end = batch[0][0] - 1
            if len(batch) < req:
                break
    return out[:limit] if start_ms is not None else out[-limit:]


def get_klines(symbol: str, interval: str = "1h", limit: int = 100, market: str = "spot",
               start_time: str | None = None, end_time: str | None = None,
               with_indicators: bool = False) -> dict[str, Any]:
    m = _market(market)
    sym = normalize_symbol(symbol)
    iv = _interval(interval, m)
    limit = max(1, min(int(limit), 5000))
    start_ms, end_ms = parse_time(start_time), parse_time(end_time)
    # indicators need history: fetch at least 300 candles, show only `limit`
    fetch_n = max(limit, 300) if with_indicators and start_ms is None else limit
    history = fetch_klines(sym, iv, m, fetch_n, start_ms, end_ms)
    if not history:
        raise BinanceError(f"{sym} {iv} için mum verisi bulunamadı.")
    raw = history[-limit:]
    now = time.time() * 1000
    rows = []
    for k in raw:
        rows.append([fmt_time(k[0]), n(k[1], 10), n(k[2], 10), n(k[3], 10), n(k[4], 10), n(k[5]),
                     n(k[7], 6), k[8], round(float(k[9]) / float(k[5]) * 100, 1) if float(k[5]) else None])
    closes = [float(k[4]) for k in raw]
    highs = [float(k[2]) for k in raw]
    lows = [float(k[3]) for k in raw]
    out: dict[str, Any] = {
        "symbol": sym, "market": m, "interval": iv, "timezone": TZ_LABEL, "count": len(rows),
        "last_candle_open": bool(raw[-1][6] > now),
        "summary": {
            "first_open": n(raw[0][1], 10), "last_close": n(closes[-1], 10),
            "change_pct": pct(closes[-1], float(raw[0][1])),
            "highest": n(max(highs), 10), "highest_at": rows[highs.index(max(highs))][0],
            "lowest": n(min(lows), 10), "lowest_at": rows[lows.index(min(lows))][0],
            "total_volume": n(sum(float(k[5]) for k in raw)),
            "green_candles": sum(1 for k in raw if float(k[4]) >= float(k[1])),
            "red_candles": sum(1 for k in raw if float(k[4]) < float(k[1])),
        },
        "columns": ["open_time", "open", "high", "low", "close", "volume", "quote_volume", "trades", "taker_buy_pct"],
        "candles": rows,
    }
    if with_indicators:
        out["indicators_last"] = _indicator_snapshot(history)
    return out


def _indicator_snapshot(raw: list[list[Any]]) -> dict[str, Any]:
    h = [float(k[2]) for k in raw]
    lo = [float(k[3]) for k in raw]
    c = [float(k[4]) for k in raw]
    v = [float(k[5]) for k in raw]
    price = c[-1]
    res: dict[str, Any] = {"price": n(price, 10)}
    for p in (7, 20, 50, 100, 200):
        val = ind.last(ind.sma(c, p)) if len(c) >= p else None
        res[f"sma{p}"] = _round_opt(val)
    for p in (9, 21, 50, 200):
        val = ind.last(ind.ema(c, p)) if len(c) >= p else None
        res[f"ema{p}"] = _round_opt(val)
    r = ind.rsi(c, 14)
    res["rsi14"] = _round_opt(ind.last(r), 4)
    k_line, d_line = ind.stoch_rsi(c)
    res["stoch_rsi_k"], res["stoch_rsi_d"] = _round_opt(ind.last(k_line), 4), _round_opt(ind.last(d_line), 4)
    ml, sl, hist = ind.macd(c)
    res["macd"] = {"line": _round_opt(ind.last(ml), 6), "signal": _round_opt(ind.last(sl), 6),
                   "hist": _round_opt(ind.last(hist), 6)}
    valid_hist = [x for x in hist if x is not None]
    if len(valid_hist) >= 2:
        res["macd"]["hist_rising"] = valid_hist[-1] > valid_hist[-2]
        if valid_hist[-1] > 0 >= valid_hist[-2]:
            res["macd"]["cross"] = "bullish (just crossed up)"
        elif valid_hist[-1] < 0 <= valid_hist[-2]:
            res["macd"]["cross"] = "bearish (just crossed down)"
    up, mid, low = ind.bollinger(c, 20, 2)
    if ind.last(up) is not None:
        bu, bm, bl = ind.last(up), ind.last(mid), ind.last(low)
        res["bollinger"] = {"upper": n(bu), "mid": n(bm), "lower": n(bl),
                            "width_pct": round((bu - bl) / bm * 100, 3),
                            "percent_b": round((price - bl) / (bu - bl), 3) if bu != bl else None}
    a = ind.last(ind.atr(h, lo, c, 14))
    res["atr14"] = _round_opt(a)
    res["atr14_pct"] = round(a / price * 100, 3) if a else None
    res["vwap_window"] = _round_opt(ind.vwap(h, lo, c, v))
    if len(v) >= 21:
        avg_v = sum(v[-21:-1]) / 20
        res["volume_vs_avg20"] = round(v[-1] / avg_v, 2) if avg_v else None

    # trend reading
    trend_votes = []
    for key in ("ema21", "ema50", "sma200"):
        if res.get(key):
            trend_votes.append(price > res[key])
    if trend_votes:
        ratio = sum(trend_votes) / len(trend_votes)
        res["trend"] = "yukarı (bullish)" if ratio > 0.66 else "aşağı (bearish)" if ratio < 0.34 else "karışık/yatay"
    if res["rsi14"] is not None:
        res["rsi_state"] = ("aşırı alım" if res["rsi14"] >= 70 else "aşırı satım" if res["rsi14"] <= 30 else "nötr")

    # simple swing support/resistance from fractal pivots (5-bar)
    piv_hi, piv_lo = [], []
    for i in range(2, len(c) - 2):
        if h[i] == max(h[i - 2 : i + 3]):
            piv_hi.append(h[i])
        if lo[i] == min(lo[i - 2 : i + 3]):
            piv_lo.append(lo[i])
    res["resistances_above"] = [n(x) for x in sorted({p for p in piv_hi if p > price})[:4]]
    res["supports_below"] = [n(x) for x in sorted({p for p in piv_lo if p < price}, reverse=True)[:4]]
    res["range_high"], res["range_low"] = n(max(h)), n(min(lo))
    res["candles_used"] = len(c)
    return res


def technical_analysis(symbol: str, intervals: list[str] | None = None, market: str = "spot") -> dict[str, Any]:
    m = _market(market)
    sym = normalize_symbol(symbol)
    ivs = [_interval(i, m) for i in (intervals or ["15m", "1h", "4h", "1d"])]
    out: dict[str, Any] = {"symbol": sym, "market": m, "time": fmt_time(time.time() * 1000) + f" ({TZ_LABEL})",
                           "timeframes": {}}
    for iv in ivs:
        raw = fetch_klines(sym, iv, m, 300)
        out["timeframes"][iv] = _indicator_snapshot(raw) if raw else {"error": "veri yok"}
    return out


# ------------------------------------------------------------------- trades
def get_recent_trades(symbol: str, market: str = "spot", limit: int = 500, big_trade_count: int = 10) -> dict[str, Any]:
    m = _market(market)
    sym = normalize_symbol(symbol)
    limit = max(1, min(int(limit), 1000))
    trades = client.get(m, PATHS[m]["aggTrades"], {"symbol": sym, "limit": limit})
    if not trades:
        raise BinanceError(f"{sym} için işlem bulunamadı.")
    buy_q = sum(float(t["q"]) for t in trades if not t["m"])
    sell_q = sum(float(t["q"]) for t in trades if t["m"])
    buy_n = sum(float(t["q"]) * float(t["p"]) for t in trades if not t["m"])
    sell_n = sum(float(t["q"]) * float(t["p"]) for t in trades if t["m"])
    big = sorted(trades, key=lambda t: float(t["q"]) * float(t["p"]), reverse=True)[:big_trade_count]
    prices = [float(t["p"]) for t in trades]
    return {
        "symbol": sym, "market": m, "count": len(trades),
        "from": datetime.fromtimestamp(trades[0]["T"] / 1000, TZ).strftime("%Y-%m-%d %H:%M:%S"),
        "to": datetime.fromtimestamp(trades[-1]["T"] / 1000, TZ).strftime("%Y-%m-%d %H:%M:%S"),
        "timezone": TZ_LABEL,
        "last_price": n(prices[-1], 10), "high": n(max(prices), 10), "low": n(min(prices), 10),
        "taker_buy_qty": n(buy_q), "taker_sell_qty": n(sell_q),
        "taker_buy_notional": n(buy_n, 6), "taker_sell_notional": n(sell_n, 6),
        "buy_ratio": round(buy_n / (buy_n + sell_n), 4) if buy_n + sell_n else None,
        "biggest_trades": [{
            "time": datetime.fromtimestamp(t["T"] / 1000, TZ).strftime("%H:%M:%S"),
            "side": "SELL" if t["m"] else "BUY", "price": n(t["p"], 10), "qty": n(t["q"]),
            "notional": n(float(t["p"]) * float(t["q"]), 6)} for t in big],
        "last_20": [[datetime.fromtimestamp(t["T"] / 1000, TZ).strftime("%H:%M:%S"),
                     "S" if t["m"] else "B", n(t["p"], 10), n(t["q"])] for t in trades[-20:]],
        "last_20_columns": ["time", "taker_side(B=buy,S=sell)", "price", "qty"],
    }


# ------------------------------------------------------------------- movers
def _all_tickers(m: str, quote: str, include_leveraged: bool = False, min_quote_volume: float = 0) -> list[dict]:
    data = client.get(m, PATHS[m]["24hr"], cache_ttl=10)
    trading = _trading_symbols(m)
    rows = []
    for t in data:
        s = trading.get(t["symbol"])
        if not s or s.get("quoteAsset") != quote:
            continue
        if not include_leveraged and s.get("baseAsset", "").endswith(LEVERAGED_SUFFIXES) and len(s["baseAsset"]) > 4:
            continue
        if float(t["quoteVolume"]) < min_quote_volume:
            continue
        rows.append(t)
    return rows


def top_movers(market: str = "spot", quote: str = "USDT", sort_by: str = "gainers", limit: int = 20,
               min_quote_volume: float = 100_000) -> dict[str, Any]:
    m = _market(market)
    q = quote.upper()
    rows = _all_tickers(m, q, min_quote_volume=min_quote_volume)
    keys = {
        "gainers": (lambda t: float(t["priceChangePercent"]), True),
        "losers": (lambda t: float(t["priceChangePercent"]), False),
        "volume": (lambda t: float(t["quoteVolume"]), True),
        "trades": (lambda t: int(t.get("count") or 0), True),
        "volatility": (lambda t: (float(t["highPrice"]) - float(t["lowPrice"])) / float(t["lowPrice"])
                       if float(t["lowPrice"]) else 0, True),
    }
    if sort_by not in keys:
        raise BinanceError(f"sort_by şunlardan biri olmalı: {', '.join(keys)}")
    fn, rev = keys[sort_by]
    rows.sort(key=fn, reverse=rev)
    cols = ["symbol", "last", "change_pct", "high", "low", "quote_volume", "trades"]
    return {
        "market": m, "quote": q, "sort_by": sort_by, "min_quote_volume": min_quote_volume,
        "universe_size": len(rows), "columns": cols,
        "rows": [[r[c] for c in cols] for r in (_ticker_row(t) for t in rows[: max(1, min(limit, 500))])],
    }


def market_overview(market: str = "spot", quote: str = "USDT") -> dict[str, Any]:
    m = _market(market)
    q = quote.upper()
    rows = _all_tickers(m, q, min_quote_volume=0)
    liquid = [t for t in rows if float(t["quoteVolume"]) >= 1_000_000]
    up = sum(1 for t in liquid if float(t["priceChangePercent"]) > 0)
    down = sum(1 for t in liquid if float(t["priceChangePercent"]) < 0)
    majors = {}
    for base in ("BTC", "ETH", "BNB", "SOL", "XRP"):
        t = next((t for t in rows if t["symbol"] == base + q), None)
        if t:
            majors[t["symbol"]] = {"last": n(t["lastPrice"], 10), "change_pct": n(t["priceChangePercent"], 5),
                                   "quote_volume": n(t["quoteVolume"])}
    by_chg = sorted(liquid, key=lambda t: float(t["priceChangePercent"]))
    by_vol = sorted(rows, key=lambda t: float(t["quoteVolume"]), reverse=True)

    def brief(ts):
        return [[t["symbol"], n(t["lastPrice"], 10), n(t["priceChangePercent"], 5), n(t["quoteVolume"], 4)] for t in ts]

    changes = sorted(float(t["priceChangePercent"]) for t in liquid)
    return {
        "market": m, "quote": q, "time": fmt_time(time.time() * 1000) + f" ({TZ_LABEL})",
        "majors": majors,
        "breadth_liquid_pairs(>=1M quote vol)": {"total": len(liquid), "up": up, "down": down,
                                                  "median_change_pct": changes[len(changes) // 2] if changes else None},
        "total_quote_volume_24h": n(sum(float(t["quoteVolume"]) for t in rows), 6),
        "columns": ["symbol", "last", "change_pct", "quote_volume"],
        "top_gainers": brief(by_chg[::-1][:7]),
        "top_losers": brief(by_chg[:7]),
        "top_volume": brief(by_vol[:7]),
    }


def search_symbols(query: str = "", market: str = "spot", quote: str | None = None, limit: int = 50) -> dict[str, Any]:
    m = _market(market)
    q = query.upper().strip()
    rows = []
    for s, info in sorted(_trading_symbols(m).items()):
        if quote and info.get("quoteAsset") != quote.upper():
            continue
        if q and q not in s and q != info.get("baseAsset"):
            continue
        rows.append([s, info.get("baseAsset"), info.get("quoteAsset")] +
                    ([info.get("contractType")] if m == "futures" else []))
    exact = [r for r in rows if r[1] == q]
    rows = exact + [r for r in rows if r not in exact]
    cols = ["symbol", "base", "quote"] + (["contract_type"] if m == "futures" else [])
    return {"market": m, "matches": len(rows), "columns": cols, "rows": rows[:limit]}


# ------------------------------------------------------------------ futures
def futures_metrics(symbol: str, period: str = "1h", history: int = 12) -> dict[str, Any]:
    sym = normalize_symbol(symbol)
    if period not in ("5m", "15m", "30m", "1h", "2h", "4h", "6h", "12h", "1d"):
        raise BinanceError("period şunlardan biri olmalı: 5m,15m,30m,1h,2h,4h,6h,12h,1d")
    history = max(1, min(int(history), 500))
    prem = client.get("futures", "/fapi/v1/premiumIndex", {"symbol": sym})
    oi = client.get("futures", "/fapi/v1/openInterest", {"symbol": sym})
    mark = float(prem["markPrice"])
    out: dict[str, Any] = {
        "symbol": sym, "market": "futures (USDⓈ-M perpetual)", "timezone": TZ_LABEL,
        "mark_price": n(mark, 10), "index_price": n(prem["indexPrice"], 10),
        "basis_pct": pct(mark, float(prem["indexPrice"])),
        "funding_rate_pct": round(float(prem["lastFundingRate"]) * 100, 5),
        "funding_annualized_pct(3x/day)": round(float(prem["lastFundingRate"]) * 100 * 3 * 365, 2),
        "next_funding": fmt_time(prem["nextFundingTime"]),
        "open_interest": n(oi["openInterest"]),
        "open_interest_usd": n(float(oi["openInterest"]) * mark, 6),
    }

    def safe(path, params, fn):
        try:
            return fn(client.get("futures", path, params))
        except BinanceError as exc:
            return {"error": str(exc)}

    params = {"symbol": sym, "period": period, "limit": history}
    out["funding_history_pct"] = safe("/fapi/v1/fundingRate", {"symbol": sym, "limit": min(history, 20)},
                                      lambda d: [[fmt_time(x["fundingTime"]), round(float(x["fundingRate"]) * 100, 5)]
                                                 for x in d])
    out["open_interest_history"] = safe("/futures/data/openInterestHist", params, lambda d: [
        [fmt_time(x["timestamp"]), n(x["sumOpenInterest"]), n(x["sumOpenInterestValue"], 6)] for x in d])
    out["global_long_short_account_ratio"] = safe("/futures/data/globalLongShortAccountRatio", params, lambda d: [
        [fmt_time(x["timestamp"]), n(x["longShortRatio"], 5), n(float(x["longAccount"]) * 100, 4)] for x in d])
    out["top_trader_long_short_position_ratio"] = safe("/futures/data/topLongShortPositionRatio", params, lambda d: [
        [fmt_time(x["timestamp"]), n(x["longShortRatio"], 5)] for x in d])
    out["taker_buy_sell_ratio"] = safe("/futures/data/takerlongshortRatio", params, lambda d: [
        [fmt_time(x["timestamp"]), n(x["buySellRatio"], 5), n(x["buyVol"]), n(x["sellVol"])] for x in d])
    out["columns"] = {
        "funding_history_pct": ["time", "rate_pct"],
        "open_interest_history": ["time", "oi_contracts", "oi_usd"],
        "global_long_short_account_ratio": ["time", "ratio", "long_accounts_pct"],
        "top_trader_long_short_position_ratio": ["time", "ratio"],
        "taker_buy_sell_ratio": ["time", "buy_sell_ratio", "buy_vol", "sell_vol"],
    }
    return out


def max_leverage_ranking(limit: int = 50, quote: str | None = "USDT") -> dict[str, Any]:
    """USDⓈ-M perpetuals ranked by maximum leverage (needs a read-only API key).

    max_leverage is the first (smallest) bracket's initialLeverage; max_leverage_notional_cap is
    the largest position size (USDT) at which that leverage is still allowed. Ties are broken by
    24h quote volume.
    """
    brackets = client.signed_get("futures", "/fapi/v1/leverageBracket")
    info = client.exchange_info("futures")
    perps = {s["symbol"]: s for s in info.get("symbols", [])
             if s.get("status") == "TRADING" and s.get("contractType") == "PERPETUAL"}
    q = quote.upper() if quote else None
    try:
        vol = {t["symbol"]: float(t["quoteVolume"]) for t in client.get("futures", PATHS["futures"]["24hr"], cache_ttl=10)}
    except BinanceError:
        vol = {}
    rows = []
    for b in brackets:
        sym = b.get("symbol")
        s = perps.get(sym)
        tiers = b.get("brackets") or []
        if not s or not tiers or (q and s.get("quoteAsset") != q):
            continue
        top = max(tiers, key=lambda t: int(t["initialLeverage"]))
        rows.append({
            "symbol": sym, "max_leverage": int(top["initialLeverage"]),
            "max_leverage_notional_cap": n(top["notionalCap"]),
            "quote_volume_24h": n(vol.get(sym, 0), 6), "brackets": len(tiers),
        })
    rows.sort(key=lambda r: (-r["max_leverage"], -r["quote_volume_24h"]))
    limit = max(1, min(int(limit), 1000))
    cols = ["rank", "symbol", "max_leverage", "max_leverage_notional_cap", "quote_volume_24h", "brackets"]
    return {
        "market": "futures (USDⓈ-M perpetual)", "quote": q or "ALL", "timezone": TZ_LABEL,
        "time": fmt_time(time.time() * 1000), "universe_size": len(rows), "columns": cols,
        "rows": [[i + 1] + [r[c] for c in cols[1:]] for i, r in enumerate(rows[:limit])],
        "note": "Maksimum kaldıraç sadece en küçük pozisyon diliminde geçerlidir; pozisyon büyüdükçe düşer.",
    }


def status() -> dict[str, Any]:
    out: dict[str, Any] = {"timezone": TZ_LABEL}
    for m in ("spot", "futures"):
        try:
            t = client.get(m, PATHS[m]["time"])
            out[m] = {"ok": True, "endpoint": client.active_base(m), "server_time": fmt_time(t["serverTime"])}
        except BinanceError as exc:
            out[m] = {"ok": False, "error": str(exc)}
    return out


# -------------------------------------------------------------------- chart
def candlestick_chart(symbol: str, interval: str = "1h", limit: int = 120, market: str = "spot",
                      emas: list[int] | None = None, start_time: str | None = None,
                      end_time: str | None = None) -> tuple[bytes, dict[str, Any]]:
    """Return (PNG bytes, short text summary) for a candlestick chart."""
    from .chart import render_candles

    m = _market(market)
    sym = normalize_symbol(symbol)
    iv = _interval(interval, m)
    limit = max(10, min(int(limit), 500))
    emas = [20, 50] if emas is None else [int(e) for e in emas][:4]
    longest = max(emas, default=0)
    # fetch extra history so EMA lines start at the left edge
    raw = fetch_klines(sym, iv, m, limit + longest, parse_time(start_time), parse_time(end_time))
    if not raw:
        raise BinanceError(f"{sym} {iv} için mum verisi bulunamadı.")
    closes_all = [float(k[4]) for k in raw]
    overlays = {f"EMA{p}": ind.ema(closes_all, p)[-limit:] for p in emas}
    raw = raw[-limit:]
    times = [fmt_time(k[0]) for k in raw]
    o = [float(k[1]) for k in raw]
    h = [float(k[2]) for k in raw]
    lo = [float(k[3]) for k in raw]
    c = [float(k[4]) for k in raw]
    v = [float(k[5]) for k in raw]
    chg = pct(c[-1], o[0])
    title = f"{sym} {m.upper()} {iv}  LAST {c[-1]:,.8g}  ({chg:+.2f}%)  {times[0]} - {times[-1]} {TZ_LABEL}"
    png = render_candles(times, o, h, lo, c, v, title=title, overlays=overlays)
    summary = {
        "symbol": sym, "market": m, "interval": iv, "candles": len(raw), "from": times[0], "to": times[-1],
        "timezone": TZ_LABEL, "last_close": n(c[-1], 10), "change_pct": chg, "high": n(max(h), 10),
        "low": n(min(lo), 10), "emas": {k: _round_opt(ind.last(s)) for k, s in overlays.items()},
    }
    return png, summary
