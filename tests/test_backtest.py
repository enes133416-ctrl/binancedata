"""Offline tests for the range-breakout backtest engine (synthetic candles, no network)."""

import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from binance_mcp.backtest import Params, render_equity, run_backtest  # noqa: E402

M = 60_000


def range_candles(n=30, lo=100.0, hi=100.3):
    """n candles bouncing between lo and hi (a valid <0.5% range)."""
    out = []
    for i in range(n):
        o, c = (lo + 0.05, hi - 0.05) if i % 2 else (hi - 0.05, lo + 0.05)
        out.append((i * M, o, hi, lo, c))
    return out


def path(start_t, prices):
    """Candles that each move from the previous price to the next one (green/red bodies)."""
    out = []
    for k, (a, b) in enumerate(zip(prices, prices[1:])):
        out.append((start_t + k * M, a, max(a, b), min(a, b), b))
    return out


def build(moves):
    base = range_candles()
    return base + path(len(base) * M, [base[-1][4]] + moves)


P = Params(window=30, taker_fee=0, maker_fee=0)  # ücretsiz: hesaplar elle doğrulanabilsin


class BacktestEngine(unittest.TestCase):
    def test_long_breakout_take_profit(self):
        bt = run_backtest(build([100.3, 101.0, 103.0]), P)
        self.assertEqual(len(bt.trades), 1)
        t = bt.trades[0]
        self.assertEqual((t["side"], t["exit_reason"]), ("long", "tp"))
        self.assertAlmostEqual(t["entry"], 100.32, places=6)      # tepe + 0.02
        self.assertAlmostEqual(t["exit"], 100.32 * 1.025, places=6)
        self.assertAlmostEqual(t["pnl"], 250 * 0.25, places=2)    # 1/4 anapara, %25 ROI
        self.assertAlmostEqual(bt.capital, 1062.5, places=2)

    def test_oco_short_then_liquidation(self):
        bt = run_backtest(build([99.5, 104.0, 110.0]), P)
        self.assertEqual([t["exit_reason"] for t in bt.trades], ["liq"])
        self.assertEqual(bt.trades[0]["side"], "short")
        self.assertAlmostEqual(bt.capital, 750.0, places=2)       # teminatın tamamı gider
        self.assertEqual(bt.cycles[0]["result"], "liq")

    def test_both_mode_whipsaw_closes_other_leg(self):
        p = Params(window=30, taker_fee=0, maker_fee=0, mode="both")
        bt = run_backtest(build([99.0, 100.5, 104.0]), p)
        reasons = sorted((t["side"], t["exit_reason"]) for t in bt.trades)
        self.assertEqual(reasons, [("long", "tp"), ("short", "closed_by_tp")])
        short = next(t for t in bt.trades if t["side"] == "short")
        self.assertLess(short["pnl"], 0)
        self.assertEqual(len(bt.cycles), 1)

    def test_gap_fills_stop_at_open(self):
        c = range_candles()
        c.append((30 * M, 102.0, 106.0, 101.9, 105.0))   # açılışta tepe üstüne boşluk
        bt = run_backtest(c, P)
        self.assertAlmostEqual(bt.trades[0]["entry"], 102.0, places=6)
        self.assertEqual(bt.trades[0]["exit_reason"], "tp")

    def test_no_range_no_trade(self):
        wide = [(i * M, 100.0, 101.0 + i % 2, 99.0, 100.5) for i in range(100)]
        bt = run_backtest(wide, P)
        self.assertEqual(bt.trades, [])
        self.assertEqual(bt.capital, 1000)

    def test_fees_and_summary_and_chart(self):
        bt = run_backtest(build([100.3, 101.0, 103.0]), Params(window=30))
        s = bt.summary()
        self.assertLess(s["final_capital"], 1062.5)
        self.assertEqual(s["tp_trades"], 1)
        self.assertTrue(render_equity(bt, "TEST").startswith(b"\x89PNG"))


if __name__ == "__main__":
    unittest.main()
