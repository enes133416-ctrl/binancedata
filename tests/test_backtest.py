"""Offline tests for the range + hedge backtest (binance_mcp/backtest.py)."""

import contextlib
import io
import os
import sys
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from binance_mcp import backtest as bt  # noqa: E402
from binance_mcp import cli  # noqa: E402
from binance_mcp.client import BinanceError  # noqa: E402

M = bt.MIN
# Range 100-101.4: short limit 101.26, hedge trigger 101.82, long limit 100.14.
RANGE = {0: (101.4, 100.0, 4)}


def bars(*ohlc):
    return [(i * M, *map(float, b)) for i, b in enumerate(ohlc)]


def run(*ohlc, **params):
    return bt.simulate(bars(*ohlc), RANGE, 0.01, params)


class SimulateTest(unittest.TestCase):
    def test_short_take_profit(self):
        r = run((101, 101.3, 101, 101.2), (101.2, 101.2, 100.2, 100.3))
        self.assertEqual([(x["kind"], x["side"], x["why"]) for x in r["trades"]], [("main", "SHORT", "TP")])
        self.assertAlmostEqual(r["trades"][0]["roi"], 0.1 - 0.002 - 0.00198, places=6)
        self.assertAlmostEqual(r["equity"], 1 + 0.5 * r["trades"][0]["roi"])

    def test_real_breakout_locks_a_loss(self):
        r = run((101, 101.3, 101, 101.2), (101.3, 101.9, 101.3, 101.9), (101.9, 103, 101.9, 103), (103, 103.5, 103, 103.4))
        self.assertEqual([(x["kind"], x["why"]) for x in r["trades"]], [("hedge", "TP"), ("main", "SL")])
        self.assertTrue(r["setups"][0]["hedged"])
        self.assertLess(r["setups"][0]["pnl"], 0)

    def test_trailing_hedge_rides_the_breakout(self):
        r = run((101, 101.3, 101, 101.2), (101.3, 101.9, 101.3, 101.9), (101.9, 108, 101.9, 108), (108, 108, 104, 104), trail=0.01)
        self.assertEqual(r["trades"][-1]["why"], "TRAIL")
        self.assertGreater(r["setups"][0]["pnl"], 0)

    def test_stop_wins_when_one_candle_hits_both(self):
        r = run((101, 101.3, 101, 101.2), (101.2, 104, 100, 101), hedge=False)
        self.assertEqual([x["why"] for x in r["trades"]], ["SL"])

    def test_risk_sizing_limits_stop_loss(self):
        r = run((101, 101.3, 101, 101.2), (101.3, 104, 101.3, 104), hedge=False, risk=0.01)
        self.assertAlmostEqual(r["equity"], 0.99, places=3)

    def test_no_range_no_trade(self):
        self.assertEqual(run((101, 101.3, 101, 101.2), flips=5)["trades"], [])


class RangeTest(unittest.TestCase):
    def test_uses_only_closed_candles(self):
        seq = [(100, 101, 100, 101) if i % 20 < 10 else (101, 101, 100.5, 101) for i in range(60)]
        data = bars(*seq, (100, 200, 50, 100))
        found = bt.find_ranges(data, 60, 0.02)
        self.assertEqual(found[60 * M][:2], (101.0, 100.0))
        self.assertNotIn(61 * M, found)

    def test_gap_is_skipped(self):
        data = bars(*[(100, 101, 100, 100)] * 20)
        del data[5]
        self.assertEqual(bt.find_ranges(data, 19, 0.02), {})


class BacktestTest(unittest.TestCase):
    def fake(self, sym, market, interval, start, end):
        step = 1000 if interval == "1s" else M
        return [(t, 100.0, 100.0 + (t // M % 20 > 9), 99.9, 100.5) for t in range(start, end, step)]

    def test_cli_report(self):
        out = io.StringIO()
        with mock.patch.object(bt, "_api_bars", self.fake), mock.patch.object(bt, "_tick", return_value=0.01), \
                contextlib.redirect_stdout(out):
            self.assertEqual(cli.main(["backtest", "btc", "--days", "1", "--no-fine"]), 0)
        self.assertIn("BTCUSDT spot", out.getvalue())
        self.assertIn("Hedge yok", out.getvalue())

    def test_blocked_futures_uses_archive(self):
        data = self.fake("", "", "1m", 0, bt.DAY + 60 * M)
        with mock.patch.object(bt, "_api_bars", side_effect=BinanceError("HTTP 451")), \
                mock.patch.object(bt, "_archive_bars", return_value=data):
            r = bt.backtest("btc", 1, "futures")
        self.assertEqual(r["source"], "data.binance.vision")

    def test_bad_input(self):
        for kw in ({"days": 0}, {"tp": 0}, {"min_width": 0.03}):
            with self.assertRaises(BinanceError):
                bt.backtest("btc", **kw)


if __name__ == "__main__":
    unittest.main()
