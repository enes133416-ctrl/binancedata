"""Offline tests: Binance responses are mocked, so these run anywhere.

Run:  python -m unittest discover -s tests -v
"""

import os
import sys
import time
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from binance_mcp import indicators as ind  # noqa: E402
from binance_mcp import market as md  # noqa: E402
from binance_mcp.chart import render_candles  # noqa: E402
from binance_mcp.client import BinanceError  # noqa: E402

NOW = int(time.time() * 1000)
H = 3_600_000


def fake_klines(count, start=NOW - 400 * H, step=H, base=100.0):
    rows = []
    for i in range(count):
        o = base + i * 0.5 + (i % 7)
        c = o + (1 if i % 3 else -1.5)
        rows.append([start + i * step, str(o), str(max(o, c) + 1), str(min(o, c) - 1), str(c), "10.0",
                     start + (i + 1) * step - 1, str(10 * c), 50, "6.0", "600", "0"])
    return rows


FUT_INFO = {"symbols": [{"symbol": "BTCUSDT", "status": "TRADING", "baseAsset": "BTC", "quoteAsset": "USDT",
                         "contractType": "PERPETUAL"}]}
SPOT_INFO = {"symbols": [
    {"symbol": "BTCUSDT", "status": "TRADING", "baseAsset": "BTC", "quoteAsset": "USDT"},
    {"symbol": "ETHUSDT", "status": "TRADING", "baseAsset": "ETH", "quoteAsset": "USDT"},
    {"symbol": "BTCTRY", "status": "TRADING", "baseAsset": "BTC", "quoteAsset": "TRY"},
    {"symbol": "OLDUSDT", "status": "BREAK", "baseAsset": "OLD", "quoteAsset": "USDT"},
]}


def tick(sym, last, chg, qv):
    return {"symbol": sym, "lastPrice": str(last), "priceChangePercent": str(chg), "priceChange": "1",
            "openPrice": "1", "highPrice": str(last * 1.1), "lowPrice": str(last * 0.9), "weightedAvgPrice": "1",
            "volume": "100", "quoteVolume": str(qv), "count": 10, "openTime": NOW - 86_400_000, "closeTime": NOW}


def fake_get(market, path, params=None, cache_ttl=0):
    params = params or {}
    if path.endswith("exchangeInfo"):
        return SPOT_INFO if market == "spot" else FUT_INFO
    if path.endswith("ticker/price"):
        return [{"symbol": "BTCUSDT", "price": "50000"}, {"symbol": "ETHUSDT", "price": "2000"},
                {"symbol": "BTCTRY", "price": "2000000"}, {"symbol": "OLDUSDT", "price": "1"}]
    if path.endswith("ticker/24hr"):
        rows = [tick("BTCUSDT", 50000, 2, 5e9), tick("ETHUSDT", 2000, 5, 2e9), tick("BTCTRY", 2e6, 1, 1e9),
                tick("OLDUSDT", 1, 90, 1e9)]
        if "symbol" in params:
            return next(r for r in rows if r["symbol"] == params["symbol"])
        return rows
    if path.endswith("depth"):
        bids = [[str(100 - i * 0.1), str(1 + (5 if i == 7 else 0))] for i in range(100)]
        asks = [[str(100.1 + i * 0.1), "1"] for i in range(100)]
        return {"bids": bids, "asks": asks}
    if path.endswith("klines"):
        lim = params.get("limit", 500)
        return fake_klines(400)[-lim:] if "startTime" not in params else fake_klines(400)[:lim]
    if path.endswith("aggTrades"):
        return [{"p": "100", "q": str(1 + i % 3), "T": NOW - (50 - i) * 1000, "m": bool(i % 2)} for i in range(50)]
    if path.endswith("bookTicker"):
        return [{"symbol": "BTCUSDT", "bidPrice": "49999", "bidQty": "1", "askPrice": "50001", "askQty": "2"}]
    if path == "/fapi/v1/premiumIndex":
        return {"symbol": "BTCUSDT", "markPrice": "50010", "indexPrice": "50000", "lastFundingRate": "0.0001",
                "nextFundingTime": NOW + H}
    if path == "/fapi/v1/openInterest":
        return {"symbol": "BTCUSDT", "openInterest": "80000", "time": NOW}
    if path == "/fapi/v1/fundingRate":
        return [{"symbol": "BTCUSDT", "fundingRate": "0.0001", "fundingTime": NOW - 8 * H, "markPrice": "1"}]
    if path == "/futures/data/openInterestHist":
        return [{"symbol": "BTCUSDT", "sumOpenInterest": "79000", "sumOpenInterestValue": "3.9e9", "timestamp": NOW}]
    if path in ("/futures/data/globalLongShortAccountRatio", "/futures/data/topLongShortPositionRatio"):
        return [{"symbol": "BTCUSDT", "longShortRatio": "1.5", "longAccount": "0.6", "shortAccount": "0.4",
                 "timestamp": NOW}]
    if path == "/futures/data/takerlongshortRatio":
        return [{"buySellRatio": "1.1", "buyVol": "100", "sellVol": "90", "timestamp": NOW}]
    raise AssertionError(f"unexpected path {path}")


class IndicatorTests(unittest.TestCase):
    def test_sma_ema(self):
        self.assertEqual(ind.sma([1, 2, 3, 4], 2), [None, 1.5, 2.5, 3.5])
        e = ind.ema([1, 2, 3, 4, 5], 3)
        self.assertEqual(e[:2], [None, None])
        self.assertAlmostEqual(e[2], 2.0)
        self.assertAlmostEqual(e[4], 4.0)

    def test_rsi_bounds(self):
        up = list(range(1, 40))
        self.assertEqual(ind.last(ind.rsi(up)), 100.0)
        down = list(range(40, 1, -1))
        self.assertEqual(ind.last(ind.rsi(down)), 0.0)

    def test_macd_bollinger_atr(self):
        closes = [100 + (i % 10) for i in range(100)]
        line, sig, hist = ind.macd(closes)
        self.assertEqual(len(line), 100)
        self.assertIsNotNone(ind.last(hist))
        up, mid, lo = ind.bollinger(closes)
        self.assertGreater(ind.last(up), ind.last(mid))
        self.assertGreater(ind.last(mid), ind.last(lo))
        self.assertGreater(ind.last(ind.atr(closes, closes, closes)), 0)


class HelperTests(unittest.TestCase):
    def test_normalize(self):
        self.assertEqual(md.normalize_symbol("btc"), "BTCUSDT")
        self.assertEqual(md.normalize_symbol("eth/try"), "ETHTRY")
        self.assertEqual(md.normalize_symbol("SOL-USDC"), "SOLUSDC")
        self.assertEqual(md.normalize_symbol("ethbtc"), "ETHBTC")
        self.assertEqual(md.normalize_symbol("BTCUSDT.PERP".replace(".", "")), "BTCUSDT")

    def test_interval(self):
        self.assertEqual(md._interval("1H", "spot"), "1h")
        self.assertEqual(md._interval("1M", "spot"), "1M")
        with self.assertRaises(BinanceError):
            md._interval("1s", "futures")

    def test_parse_time(self):
        self.assertEqual(md.parse_time("1700000000"), 1_700_000_000_000)
        self.assertIsInstance(md.parse_time("2026-12-01 14:30"), int)
        with self.assertRaises(BinanceError):
            md.parse_time("yesterday")

    def test_market_alias(self):
        self.assertEqual(md._market("perp"), "futures")
        with self.assertRaises(BinanceError):
            md._market("margin")


@mock.patch.object(md.client, "get", side_effect=fake_get)
class MarketTests(unittest.TestCase):
    def test_prices(self, _):
        r = md.get_prices(["btc", "nope"])
        self.assertEqual(r["prices"], {"BTCUSDT": 50000.0})
        self.assertEqual(r["not_found"], ["NOPEUSDT"])
        r = md.get_prices(quote="USDT")
        self.assertEqual(set(r["prices"]), {"BTCUSDT", "ETHUSDT"})  # OLDUSDT is not trading

    def test_order_book(self, _):
        ob = md.get_order_book("btc", show_levels=3)
        self.assertEqual(ob["best_bid"], 100.0)
        self.assertEqual(ob["best_ask"], 100.1)
        self.assertEqual(len(ob["bids"]), 3)
        self.assertEqual(ob["biggest_walls"]["bids"][0]["qty"], 6.0)
        self.assertIn("±1%", ob["depth_bands"])
        grouped = md.get_order_book("btc", group_step=1, show_levels=2)
        self.assertEqual([row[0] for row in grouped["bids"]], [100.0, 99.0])

    def test_futures_depth_limit_snaps(self, _):
        md.get_order_book("btc", market="futures", limit=300)
        _.assert_called_with("futures", "/fapi/v1/depth", {"symbol": "BTCUSDT", "limit": 500})

    def test_klines(self, _):
        k = md.get_klines("btc", "1h", 50, with_indicators=True)
        self.assertEqual(k["count"], 50)
        self.assertEqual(len(k["candles"][0]), len(k["columns"]))
        self.assertEqual(k["indicators_last"]["candles_used"], 300)
        self.assertIsNotNone(k["indicators_last"]["rsi14"])

    def test_technical_analysis(self, _):
        ta = md.technical_analysis("eth", ["1h", "4h"])
        self.assertEqual(set(ta["timeframes"]), {"1h", "4h"})

    def test_trades(self, _):
        t = md.get_recent_trades("btc")
        self.assertEqual(t["count"], 50)
        self.assertAlmostEqual(t["taker_buy_qty"] + t["taker_sell_qty"], sum(1 + i % 3 for i in range(50)))

    def test_movers_and_overview(self, _):
        mv = md.top_movers(sort_by="gainers", min_quote_volume=0)
        self.assertEqual(mv["rows"][0][0], "ETHUSDT")
        ov = md.market_overview()
        self.assertIn("BTCUSDT", ov["majors"])
        with self.assertRaises(BinanceError):
            md.top_movers(sort_by="random")

    def test_search(self, _):
        r = md.search_symbols("btc")
        self.assertEqual({row[0] for row in r["rows"]}, {"BTCUSDT", "BTCTRY"})

    def test_futures_metrics(self, _):
        f = md.futures_metrics("btc")
        self.assertEqual(f["funding_rate_pct"], 0.01)
        self.assertEqual(f["open_interest_usd"], 80000 * 50010)
        self.assertEqual(f["global_long_short_account_ratio"][0][1], 1.5)
        self.assertEqual(f["basis_pct"], 0.02)

    def test_chart_png(self, _):
        png, summary = md.candlestick_chart("btc", "1h", 60)
        self.assertTrue(png.startswith(b"\x89PNG"))
        self.assertEqual(summary["candles"], 60)


class ChartTests(unittest.TestCase):
    def test_render_flat_series(self):
        png = render_candles(["2026-01-01 00:00"] * 3, [1, 1, 1], [1, 1, 1], [1, 1, 1], [1, 1, 1], [0, 0, 0])
        self.assertTrue(png.startswith(b"\x89PNG"))


class LeverageTests(unittest.TestCase):
    INFO = {"symbols": [
        {"symbol": s, "status": "TRADING", "quoteAsset": q, "contractType": "PERPETUAL"}
        for s, q in (("BTCUSDT", "USDT"), ("ETHUSDT", "USDT"), ("SOLUSDT", "USDT"), ("BTCUSDC", "USDC"))
    ] + [{"symbol": "OLDUSDT", "status": "SETTLING", "quoteAsset": "USDT", "contractType": "PERPETUAL"}]}
    BRACKETS = [
        {"symbol": "SOLUSDT", "brackets": [{"initialLeverage": 75, "notionalCap": 50000}, {"initialLeverage": 50, "notionalCap": 1e6}]},
        {"symbol": "ETHUSDT", "brackets": [{"initialLeverage": 125, "notionalCap": 80000}]},
        {"symbol": "BTCUSDT", "brackets": [{"initialLeverage": 125, "notionalCap": 300000}, {"initialLeverage": 100, "notionalCap": 8e5}]},
        {"symbol": "BTCUSDC", "brackets": [{"initialLeverage": 125, "notionalCap": 1e5}]},
        {"symbol": "OLDUSDT", "brackets": [{"initialLeverage": 200, "notionalCap": 1}]},
    ]

    def _get(self, market, path, params=None, cache_ttl=0):
        if path.endswith("exchangeInfo"):
            return self.INFO
        return [tick("BTCUSDT", 1, 0, 9e9), tick("ETHUSDT", 1, 0, 5e9), tick("SOLUSDT", 1, 0, 1e9)]

    def test_ranking(self):
        with mock.patch("binance_mcp.market.client.get", side_effect=self._get), \
                mock.patch("binance_mcp.market.client.signed_get", return_value=self.BRACKETS):
            out = md.max_leverage_ranking(limit=50)
            self.assertEqual([r[1] for r in out["rows"]], ["BTCUSDT", "ETHUSDT", "SOLUSDT"])
            self.assertEqual(out["rows"][0][:4], [1, "BTCUSDT", 125, 300000])
            self.assertEqual(len(md.max_leverage_ranking(limit=2)["rows"]), 2)
            self.assertEqual(md.max_leverage_ranking(quote=None)["universe_size"], 4)

    def test_signed_get_needs_key(self):
        from binance_mcp.client import BinanceClient
        with mock.patch.dict(os.environ, {"BINANCE_API_KEY": "", "BINANCE_API_SECRET": ""}):
            with self.assertRaises(BinanceError):
                BinanceClient().signed_get("futures", "/fapi/v1/leverageBracket")


if __name__ == "__main__":
    unittest.main()
