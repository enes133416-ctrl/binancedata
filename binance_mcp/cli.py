"""Command line access to the same data (handy for testing or for scripts).

Examples:
    binance-data price btc eth sol
    binance-data book btc --levels 10 --group 100
    binance-data klines eth 4h --limit 50 --ind
    binance-data chart btc 1h --limit 150 -o btc.png
    binance-data ta sol --intervals 1h 4h 1d
    binance-data movers --sort losers
    binance-data futures btc
    binance-data scan                      # 10 coinlik izleme listesi, kısa vade sinyal
    binance-data scan hype night --threshold 50
    binance-data backtest soxsb --days 3   # aralık + hedge yöntemi testi
"""

from __future__ import annotations

import argparse
import json
import sys

from . import backtest as bt
from . import market as md
from . import signals as sg
from .client import BinanceError


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="binance-data", description="Binance anlık piyasa verisi")
    p.add_argument("--market", "-m", default=None, help="spot | futures (varsayılan: spot; scan için futures)")
    sub = p.add_subparsers(dest="cmd", required=True)

    s = sub.add_parser("price", help="anlık fiyat")
    s.add_argument("symbols", nargs="*")
    s.add_argument("--quote", default="USDT")

    s = sub.add_parser("ticker", help="24 saatlik istatistik")
    s.add_argument("symbol")

    s = sub.add_parser("book", help="emir defteri")
    s.add_argument("symbol")
    s.add_argument("--depth", type=int, default=500)
    s.add_argument("--levels", type=int, default=20)
    s.add_argument("--group", type=float, default=None)

    s = sub.add_parser("tops", help="tüm çiftlerin en iyi alış/satış fiyatı")
    s.add_argument("symbols", nargs="*")
    s.add_argument("--quote", default="USDT")

    s = sub.add_parser("klines", help="mum verisi")
    s.add_argument("symbol")
    s.add_argument("interval", nargs="?", default="1h")
    s.add_argument("--limit", type=int, default=100)
    s.add_argument("--start")
    s.add_argument("--end")
    s.add_argument("--ind", action="store_true", help="indikatörleri de hesapla")

    s = sub.add_parser("chart", help="mum grafiği PNG")
    s.add_argument("symbol")
    s.add_argument("interval", nargs="?", default="1h")
    s.add_argument("--limit", type=int, default=120)
    s.add_argument("--ema", type=int, nargs="*", default=None)
    s.add_argument("-o", "--output", default=None)

    s = sub.add_parser("ta", help="teknik analiz (çoklu zaman dilimi)")
    s.add_argument("symbol")
    s.add_argument("--intervals", nargs="*", default=None)

    s = sub.add_parser("trades", help="son işlemler")
    s.add_argument("symbol")
    s.add_argument("--limit", type=int, default=500)

    s = sub.add_parser("movers", help="en çok yükselen/düşen/hacimli")
    s.add_argument("--sort", default="gainers")
    s.add_argument("--quote", default="USDT")
    s.add_argument("--limit", type=int, default=20)

    s = sub.add_parser("overview", help="piyasa özeti")
    s.add_argument("--quote", default="USDT")

    s = sub.add_parser("search", help="sembol ara")
    s.add_argument("query", nargs="?", default="")
    s.add_argument("--quote")

    s = sub.add_parser("futures", help="funding, open interest, long/short")
    s.add_argument("symbol")
    s.add_argument("--period", default="1h")
    s.add_argument("--history", type=int, default=12)

    s = sub.add_parser("scan", help="izleme listesi için kısa vadeli long/short sinyal taraması")
    s.add_argument("coins", nargs="*")
    s.add_argument("--threshold", type=int, default=60)
    s.add_argument("--min-target", type=float, default=0.5)
    s.add_argument("--max-minutes", type=float, default=15)

    s = sub.add_parser("backtest", help="aralık (range) + hedge yönteminin geçmiş veri testi")
    s.add_argument("symbol")
    s.add_argument("--days", type=int, default=3, help="1-60 gün")
    s.add_argument("--window", type=int, help="aralığın dakika uzunluğu (60)")
    s.add_argument("--min-width", type=float, help="en dar aralık, %% (0.8)")
    s.add_argument("--max-width", type=float, help="en geniş aralık, %% (2)")
    s.add_argument("--flips", type=int, help="iki uç arasında en az gidiş geliş (3)")
    s.add_argument("--leverage", type=float, help="kaldıraç (10)")
    s.add_argument("--tp-roi", type=float, help="kâr al, %% ROI (10)")
    s.add_argument("--sl-roi", type=float, help="zarar durdur, %% ROI (20)")
    s.add_argument("--margin", type=float, help="işlem başı teminat, kasanın %%'si (50)")
    s.add_argument("--fine", action=argparse.BooleanOptionalAction, default=None,
                   help="dolumlar için 1s mum (spotta 3 güne kadar varsayılan)")
    s.add_argument("--json", action="store_true", help="tablo yerine JSON")

    sub.add_parser("status", help="bağlantı kontrolü")

    a = p.parse_args(argv)
    m = a.market or "spot"
    try:
        if a.cmd == "price":
            out = md.get_prices(a.symbols or None, m, a.quote)
        elif a.cmd == "ticker":
            out = md.get_ticker_24h(a.symbol, m)
        elif a.cmd == "book":
            out = md.get_order_book(a.symbol, m, a.depth, a.levels, a.group)
        elif a.cmd == "tops":
            out = md.get_book_tickers(a.symbols or None, m, a.quote)
        elif a.cmd == "klines":
            out = md.get_klines(a.symbol, a.interval, a.limit, m, a.start, a.end, a.ind)
        elif a.cmd == "chart":
            png, out = md.candlestick_chart(a.symbol, a.interval, a.limit, m, a.ema)
            path = a.output or f"{out['symbol']}_{out['interval']}.png"
            with open(path, "wb") as fh:
                fh.write(png)
            out["saved_to"] = path
        elif a.cmd == "ta":
            out = md.technical_analysis(a.symbol, a.intervals, m)
        elif a.cmd == "trades":
            out = md.get_recent_trades(a.symbol, m, a.limit)
        elif a.cmd == "movers":
            out = md.top_movers(m, a.quote, a.sort, a.limit)
        elif a.cmd == "overview":
            out = md.market_overview(m, a.quote)
        elif a.cmd == "search":
            out = md.search_symbols(a.query, m, a.quote)
        elif a.cmd == "futures":
            out = md.futures_metrics(a.symbol, a.period, a.history)
        elif a.cmd == "scan":
            out = sg.scan_watchlist(a.coins or None, a.market or "futures", a.threshold, a.min_target, a.max_minutes)
        elif a.cmd == "backtest":
            def share(x, by=100.0):
                return None if x is None else x / by

            lev = a.leverage or bt.DEFAULTS["leverage"]
            out = bt.backtest(a.symbol, a.days, m, a.fine, window=a.window, min_width=share(a.min_width),
                              max_width=share(a.max_width), flips=a.flips, leverage=a.leverage,
                              tp=share(10.0 if a.tp_roi is None else a.tp_roi, 100 * lev),
                              sl=share(20.0 if a.sl_roi is None else a.sl_roi, 100 * lev), margin=share(a.margin))
            if not a.json:
                print(bt.format_report(out))
                return 0
        else:
            out = md.status()
    except BinanceError as exc:
        print(f"HATA: {exc}", file=sys.stderr)
        return 1
    print(json.dumps(out, ensure_ascii=False, indent=1))
    return 0


if __name__ == "__main__":
    sys.exit(main())
