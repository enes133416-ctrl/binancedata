"""Offline tests for the strategy bar engine (synthetic bars, no network)."""

import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from binance_mcp.strategies import (  # noqa: E402
    STRATEGIES, Decision, Engine, Sim, render_curves, resample, run_strategy, stats,
)

M = 60_000
FREE = Sim(taker_fee=0, maker_fee=0, slippage=0)


def bars(prices):
    """One bar per move a->b."""
    return [(k * M, a, max(a, b), min(a, b), b) for k, (a, b) in enumerate(zip(prices, prices[1:]))]


def once(dec):
    """decide() that issues `dec` on bar 0 only."""
    return lambda i, p: dec if i == 0 else None


class Engine_(unittest.TestCase):
    def test_resample_aggregates(self):
        c = [(k * M, 10 + k, 11 + k, 9 + k, 10.5 + k) for k in range(120)]
        r = resample(c, 60)
        self.assertEqual(len(r), 2)
        self.assertEqual(r[0], (0, 10, 70, 9, 69.5))

    def test_take_profit_long(self):
        e = Engine(bars([100, 100, 104, 106]), FREE).run(once(Decision("long", stop=95, tp=105)))
        self.assertEqual(e.trades[0]["reason"], "tp")
        self.assertAlmostEqual(e.cash, 1050, places=6)

    def test_stop_short_with_gap_fills_at_open(self):
        b = [(0, 100, 100, 100, 100), (M, 100, 100.5, 99.5, 100), (2 * M, 110, 111, 109, 110)]
        e = Engine(b, FREE).run(once(Decision("short", stop=103)))
        t = e.trades[0]
        self.assertEqual((t["reason"], t["exit"]), ("stop", 110))
        self.assertAlmostEqual(e.cash, 900, places=6)

    def test_flip_closes_and_reopens(self):
        dec = {0: Decision("long"), 1: Decision("short")}
        e = Engine(bars([100, 100, 110, 100]), FREE).run(lambda i, p: dec.get(i))
        self.assertEqual([t["side"] for t in e.trades], ["long"])
        self.assertEqual(e.pos.side, "short")
        self.assertAlmostEqual(e.cash, 1100, places=6)

    def test_liquidation_loses_margin_only(self):
        sim = Sim(alloc=0.25, leverage=10, taker_fee=0, maker_fee=0, slippage=0)
        e = Engine(bars([100, 100, 89]), sim).run(once(Decision("long")))
        self.assertEqual(e.trades[0]["reason"], "liq")
        self.assertAlmostEqual(e.cash, 750, places=6)

    def test_oco_stop_entry_orders(self):
        d = Decision("keep", orders=[("long", 101, 99, 104), ("short", 99, 101, 96)], order_ttl=5)
        e = Engine(bars([100, 100, 100.5, 101.5, 104.5]), FREE).run(once(d))
        self.assertEqual([(t["side"], t["reason"]) for t in e.trades], [("long", "tp")])
        self.assertAlmostEqual(e.trades[0]["entry"], 101, places=6)
        self.assertEqual(e.orders, [])

    def test_orders_expire(self):
        d = Decision("keep", orders=[("long", 110, 90, 120)], order_ttl=2)
        e = Engine(bars([100, 100, 100, 100, 111, 121]), FREE).run(once(d))
        self.assertEqual(e.trades, [])
        self.assertIsNone(e.pos)

    def test_fees_reduce_pnl(self):
        e = Engine(bars([100, 100, 104, 106]), Sim()).run(once(Decision("long", tp=105)))
        self.assertLess(e.cash, 1050)

    def test_all_strategies_run(self):
        import math
        c = [(k * M, 100 + 10 * math.sin(k / 500), 0, 0, 0) for k in range(20000)]
        c = [(t, o, o + 0.3, o - 0.3, o + 0.1) for t, o, *_ in c]
        curves = {}
        for cls in STRATEGIES:
            eng = run_strategy(cls(), c, Sim())
            s = stats(eng, c[len(c) // 2][0])
            self.assertIn("oos_return_pct", s)
            curves[cls.name] = eng.curve
        self.assertTrue(render_curves(c, curves, "TEST").startswith(b"\x89PNG"))


if __name__ == "__main__":
    unittest.main()
