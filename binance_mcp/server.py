"""MCP server exposing live Binance market data to Claude.

Run locally for Claude Desktop / Claude Code (stdio):
    python -m binance_mcp

Run as a remote connector for claude.ai (HTTP):
    python -m binance_mcp --transport http --port 8000
"""

from __future__ import annotations

import argparse
import json
import os
from functools import partial
from typing import Any, Callable

import anyio

from . import market as md
from . import coach as ch
from . import signals as sg
from .client import BinanceError

try:  # mcp >= 2
    from mcp.server.mcpserver import Image, MCPServer as _Server
    from mcp.server.mcpserver.exceptions import ToolError

    _MCP_V2 = True
except ImportError:  # mcp 1.x
    from mcp.server.fastmcp import FastMCP as _Server, Image  # type: ignore[no-redef]
    from mcp.server.fastmcp.exceptions import ToolError  # type: ignore[no-redef]

    _MCP_V2 = False


INSTRUCTIONS = """\
Live Binance market data (public data, no API key, read-only - it cannot trade).
Use these tools whenever the user asks about crypto prices, order books, candles/charts,
indicators, volume, funding or open interest: never answer such questions from memory.
Symbols are flexible: 'btc' -> BTCUSDT, 'eth/try' -> ETHTRY. market='spot' (default) or 'futures'
(USD-M perpetuals). Interval examples: 1m 5m 15m 1h 4h 1d 1w 1M. Times are shown in the timezone
reported in each result. Data reflects the moment of the call; re-call the tool for fresh numbers.
Not financial advice."""

server = _Server("binance", instructions=INSTRUCTIONS)


def _dump(data: Any) -> str:
    return json.dumps(data, ensure_ascii=False, separators=(",", ":"))


async def _run(fn: Callable[..., Any], *args: Any, **kwargs: Any) -> Any:
    try:
        return await anyio.to_thread.run_sync(partial(fn, *args, **kwargs))
    except BinanceError as exc:
        raise ToolError(str(exc)) from None
    except (ValueError, TypeError) as exc:
        raise ToolError(f"Geçersiz parametre: {exc}") from None


def _list(value: list[str] | str | None) -> list[str] | None:
    if value is None:
        return None
    if isinstance(value, str):
        value = [v for v in value.replace(";", ",").replace(" ", ",").split(",")]
    return [v for v in value if v and v.strip()] or None


# ---------------------------------------------------------------- tools
@server.tool()
async def get_price(symbols: list[str] | None = None, market: str = "spot", quote: str = "USDT") -> str:
    """Current last price for one or more symbols.

    symbols: e.g. ["BTC", "ETHUSDT", "sol/try"]. Leave empty to list ALL trading pairs
    of the given quote asset (quote='USDT', 'TRY', 'BTC', ...).
    market: 'spot' or 'futures'.
    """
    return _dump(await _run(md.get_prices, _list(symbols), market, quote))


@server.tool()
async def get_ticker_24h(symbol: str, market: str = "spot") -> str:
    """24-hour statistics for one symbol: last price, % change, open/high/low,
    weighted average, base & quote volume, trade count, best bid/ask and where the price
    sits inside the 24h range."""
    return _dump(await _run(md.get_ticker_24h, symbol, market))


@server.tool()
async def get_order_book(symbol: str, market: str = "spot", depth: int = 500, show_levels: int = 20,
                         group_step: float | None = None) -> str:
    """Live order book (depth) with analysis.

    Returns best bid/ask, spread, bid vs ask liquidity inside ±0.1/0.25/0.5/1/2/5/10% of mid
    with an imbalance score (-1 = all asks, +1 = all bids), the 5 biggest walls on each side
    and the top `show_levels` price levels with cumulative size.
    depth: levels to fetch per side (spot up to 5000, futures up to 1000). Larger = wider view.
    group_step: optional price bucket size to merge levels, e.g. 100 for BTC, 1 for ETH,
    which makes large walls easier to see.
    """
    return _dump(await _run(md.get_order_book, symbol, market, depth, show_levels, group_step))


@server.tool()
async def get_book_tickers(symbols: list[str] | None = None, market: str = "spot", quote: str = "USDT") -> str:
    """Top of book (best bid, best ask, sizes and spread %) for many symbols in one call.
    Leave symbols empty for every pair of the quote asset."""
    return _dump(await _run(md.get_book_tickers, _list(symbols), market, quote))


@server.tool()
async def get_klines(symbol: str, interval: str = "1h", limit: int = 100, market: str = "spot",
                     start_time: str | None = None, end_time: str | None = None,
                     with_indicators: bool = False) -> str:
    """Candlestick (OHLCV) data.

    interval: 1s(spot) 1m 3m 5m 15m 30m 1h 2h 4h 6h 8h 12h 1d 3d 1w 1M.
    limit: number of candles (1-5000, paginated automatically).
    start_time / end_time: optional, 'YYYY-MM-DD' or 'YYYY-MM-DD HH:MM' (local timezone of
    the server, see 'timezone' in the result) or epoch ms. Without them the latest candles are returned.
    with_indicators: also return RSI, MACD, EMAs/SMAs, Bollinger, ATR, supports/resistances
    computed on these candles.
    Each candle row: open_time, open, high, low, close, volume, quote_volume, trades, taker_buy_pct.
    """
    return _dump(await _run(md.get_klines, symbol, interval, limit, market, start_time, end_time,
                            with_indicators))


@server.tool()
async def get_candlestick_chart(symbol: str, interval: str = "1h", limit: int = 120, market: str = "spot",
                                emas: list[int] | None = None, start_time: str | None = None,
                                end_time: str | None = None):
    """Render a candlestick chart image (PNG) with volume bars and EMA lines so you can SEE
    the price action. limit: 10-500 candles. emas: up to 4 EMA periods, default [20, 50];
    pass [] for none. Also returns a short numeric summary."""
    png, summary = await _run(md.candlestick_chart, symbol, interval, limit, market,
                              [int(e) for e in emas] if emas is not None else None, start_time, end_time)
    return [Image(data=png, format="png"), _dump(summary)]


@server.tool()
async def get_technical_analysis(symbol: str, intervals: list[str] | None = None, market: str = "spot") -> str:
    """Multi-timeframe technical snapshot. For each interval (default 15m, 1h, 4h, 1d) using
    the last 300 candles: SMA 7/20/50/100/200, EMA 9/21/50/200, RSI14, Stoch RSI, MACD (+cross),
    Bollinger(20,2) with %B and width, ATR14, VWAP, volume vs 20-candle average, trend reading,
    and nearby swing supports/resistances."""
    return _dump(await _run(md.technical_analysis, symbol, _list(intervals), market))


@server.tool()
async def get_recent_trades(symbol: str, market: str = "spot", limit: int = 500) -> str:
    """Most recent trades (aggregated, up to 1000): taker buy vs sell volume and ratio,
    the biggest trades and the last 20 prints."""
    return _dump(await _run(md.get_recent_trades, symbol, market, limit))


@server.tool()
async def get_top_movers(sort_by: str = "gainers", market: str = "spot", quote: str = "USDT", limit: int = 20,
                         min_quote_volume: float = 100000) -> str:
    """Rank all trading pairs of a quote asset over the last 24h.
    sort_by: 'gainers', 'losers', 'volume', 'trades' or 'volatility'.
    min_quote_volume filters illiquid pairs (in quote currency)."""
    return _dump(await _run(md.top_movers, market, quote, sort_by, limit, min_quote_volume))


@server.tool()
async def get_market_overview(market: str = "spot", quote: str = "USDT") -> str:
    """One-call market summary: BTC/ETH/BNB/SOL/XRP, market breadth (how many pairs are up/down),
    total 24h volume, top gainers, losers and volume leaders."""
    return _dump(await _run(md.market_overview, market, quote))


@server.tool()
async def search_symbols(query: str = "", market: str = "spot", quote: str | None = None, limit: int = 50) -> str:
    """Find trading pairs by text (e.g. 'PEPE', 'TRY') and/or quote asset. Use it when unsure
    whether a pair exists."""
    return _dump(await _run(md.search_symbols, query, market, quote, limit))


@server.tool()
async def get_futures_metrics(symbol: str, period: str = "1h", history: int = 12) -> str:
    """USD-M perpetual futures data: mark/index price, basis, current & recent funding rates,
    next funding time, open interest (+ history), global long/short account ratio, top-trader
    long/short position ratio and taker buy/sell volume ratio.
    period: 5m 15m 30m 1h 2h 4h 6h 12h 1d; history: number of points (max 500, last 30 days)."""
    return _dump(await _run(md.futures_metrics, symbol, period, history))


@server.tool()
async def scan_watchlist(coins: list[str] | None = None, market: str = "futures", threshold: int = 60,
                         min_target_pct: float = 0.5, max_minutes: float = 15) -> str:
    """Short-term (seconds to 15 min) LONG/SHORT signal scan for a watchlist, for leveraged scalping.
    Default watchlist: SUN TRX JST GENIUS SC KMNO HYPE LUNC NIGHT LISTA. For each coin it combines
    aggressive trade flow (last 30 s / 2 min), order-book imbalance, second-level momentum, 1m/3m/5m
    candle momentum, the 15m trend and futures OI/funding into a score -100..+100 (+ long, - short),
    sorted strongest first. Coins near or above the threshold get a plan: limit entry, target, stop,
    reward/risk, typical time to target, and margin P&L + approx. liquidation for 5x/10x/20x isolated
    (fees included). market='futures' (USD-M, falls back to spot if blocked) or 'spot'.
    Use it for questions like "which of my coins is giving a signal now?". Not financial advice."""
    return _dump(await _run(sg.scan_watchlist, _list(coins), market, threshold, min_target_pct, max_minutes))


@server.tool()
async def soxl_coach(symbol: str = "SOXL", side: str | None = None, leverage: float | None = None,
                     entry_price: float | None = None, ref_price: float | None = None,
                     liquidations_today: int = 0, losses_in_a_row: int = 0, trades_today: int = 0) -> str:
    """SOXLUSDT futures expert + trading mentor in one call (works for any symbol). Use it EVERY time
    the user talks about trading SOXL: "girilir mi?", "short açayım mı?", "1-2 dk içinde nereye gider?",
    "şu an riskli mi?", "kaldıracı düşüreyim mi?", or reports a position / liquidation.
    Returns: verdict (DUR / BEKLE / DİKKATLİ GİR / UYGUN) with reasons; direction score (trade flow,
    order book, 1m-15m momentum); expected typical and bad price range for the next 1/2/5/15 minutes;
    volatility regime and spikes; worst 15/60/120 min moves today; short/long squeeze risk (funding,
    OI, long/short ratios); US stock session and hot hours (SOXL's underlying is a US ETF); for 3x-20x
    isolated: liquidation distance, chance of liquidation in 15/60 min, which leverage is safe and the
    max leverage now; trade plan when there is one; mentor (discipline) rules.
    side: 'LONG'/'SHORT' the user wants or holds. leverage: their leverage. entry_price: their open
    position's entry (gives liquidation price, distance, P&L and advice for it). ref_price: the live
    SOXLUSDT futures price when the tool had to use the spot proxy SOXLBUSDT (futures blocked, HTTP 451),
    so levels are scaled to it. liquidations_today / losses_in_a_row / trades_today: the user's day so
    far; 2+ liquidations today means DUR (stop for the day). Analysis only, not financial advice."""
    return _dump(await _run(ch.soxl_coach, symbol, side, leverage, entry_price, ref_price,
                            liquidations_today, losses_in_a_row, trades_today))


@server.tool()
async def binance_status() -> str:
    """Check connectivity: which Binance endpoint is in use for spot and futures and the server time."""
    return _dump(await _run(md.status))


# ---------------------------------------------------------------- entry
def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(prog="binance-mcp", description="Binance live market data MCP server")
    parser.add_argument("--transport", choices=["stdio", "http", "sse"], default=os.environ.get("MCP_TRANSPORT", "stdio"))
    parser.add_argument("--host", default=os.environ.get("HOST", "0.0.0.0"))
    parser.add_argument("--port", type=int, default=int(os.environ.get("PORT", "8000")))
    parser.add_argument("--path", default=os.environ.get("MCP_PATH", "/mcp"),
                        help="URL path of the MCP endpoint (use a long random path as a simple secret)")
    args = parser.parse_args(argv)
    if not args.path.startswith("/"):
        args.path = "/" + args.path

    if args.transport == "stdio":
        server.run()
        return
    transport = "streamable-http" if args.transport == "http" else "sse"
    if _MCP_V2:
        kwargs: dict[str, Any] = {"host": args.host, "port": args.port}
        if transport == "streamable-http":
            kwargs.update(streamable_http_path=args.path, stateless_http=True)
        else:
            kwargs.update(sse_path=args.path)
        server.run(transport, **kwargs)
    else:
        server.settings.host = args.host
        server.settings.port = args.port
        if transport == "streamable-http":
            server.settings.streamable_http_path = args.path
            server.settings.stateless_http = True
        else:
            server.settings.sse_path = args.path
        server.run(transport=transport)


if __name__ == "__main__":
    main()
