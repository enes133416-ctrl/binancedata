"""Offline tests for the backtest engine, sessions and strategies."""

import os
import sys
import unittest
from datetime import datetime
from zoneinfo import ZoneInfo

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from backtest.engine import Config, Order, OrderGroup, _first_cross, _path, run
from backtest.sessions import session
from backtest.strategies import FINAL, find_range, improved

ET = ZoneInfo("America/New_York")
T0 = 1_796_000_000_000 // 60_000 * 60_000
NOFEE = Config(maker_fee=0, taker_fee=0, slippage=0)


def bar(i, o, h, l, c, v=1.0):
    return {"t": T0 + i * 60_000, "o": o, "h": h, "l": l, "c": c, "v": v, "n": 1}


def once(group):
    """Strategy that places `group` once, at the close of bar 0."""
    def strat(i, bars, equity):
        return group if i == 0 else None
    return strat


class EngineTests(unittest.TestCase):
    def test_path_and_cross(self):
        self.assertEqual(_path(10, 12, 9, 11), [10, 9, 12, 11])   # green: low first
        self.assertEqual(_path(10, 12, 9, 9.5), [10, 12, 9, 9.5])  # red: high first
        self.assertEqual(_first_cross([10, 9, 12, 11], 11.5, "up"), 1)
        self.assertEqual(_first_cross([10, 9, 12, 11], 9.5, "down"), 0)
        self.assertEqual(_first_cross([10, 9, 12, 11], 13, "up"), None)
        self.assertEqual(_first_cross([10, 9, 12, 11], 9.9, "up"), -1)  # already above at open

    def test_stop_entry_then_take_profit(self):
        bars = [bar(0, 100, 100, 100, 100), bar(1, 100, 101.5, 99.9, 101.4), bar(2, 101.4, 103, 101, 102.5)]
        g = OrderGroup([Order("long", 101, 102, 99)], margin=10, leverage=10)
        res = run("X", bars, once(g), equity=100, cfg=NOFEE)
        self.assertEqual(len(res.trades), 1)
        t = res.trades[0]
        self.assertEqual((t.entry, t.exit, t.reason), (101, 102, "take_profit"))
        self.assertAlmostEqual(t.pnl, 100 / 101 * 1, places=9)
        self.assertAlmostEqual(res.equity, 100 + t.pnl, places=9)

    def test_fees_are_charged(self):
        bars = [bar(0, 100, 100, 100, 100), bar(1, 100, 101.5, 99.9, 101.4), bar(2, 101.4, 103, 101, 102.5)]
        g = OrderGroup([Order("long", 101, 102, 99)], margin=10, leverage=10)
        cfg = Config(maker_fee=0.0002, taker_fee=0.0005, slippage=0)
        t = run("X", bars, once(g), equity=100, cfg=cfg).trades[0]
        qty = 100 / 101
        self.assertAlmostEqual(t.fees, 100 * 0.0005 + qty * 102 * 0.0002, places=9)

    def test_pessimistic_when_both_hit_in_one_candle(self):
        bars = [bar(0, 100, 100, 100, 100), bar(1, 100, 100.2, 99.9, 100.1), bar(2, 100.1, 103, 97, 102)]
        g = OrderGroup([Order("long", 100.05, 102, 98)], margin=10, leverage=10)
        res = run("X", bars, once(g), equity=100, cfg=NOFEE)
        self.assertEqual(res.trades[0].reason, "stop_loss")
        res = run("X", bars, once(g), equity=100, cfg=Config(0, 0, 0, pessimistic=False))
        self.assertEqual(res.trades[0].reason, "stop_loss")  # green candle: low comes first anyway

    def test_oco_only_one_fills(self):
        bars = [bar(0, 100, 100, 100, 100), bar(1, 100, 100.5, 98.5, 99), bar(2, 99, 99, 97, 97.5)]
        g = OrderGroup([Order("long", 100.2, 102, 99.5), Order("short", 99.8, 97.8, 100.8)],
                       margin=10, leverage=10)
        res = run("X", bars, once(g), equity=100, cfg=NOFEE)
        self.assertEqual(len(res.trades), 1)
        self.assertEqual(res.trades[0].side, "long")  # red candle: high (long trigger) comes first
        self.assertEqual(res.trades[0].reason, "stop_loss")

    def test_market_order_fills_next_open_as_taker(self):
        bars = [bar(0, 100, 100, 100, 100), bar(1, 100.3, 100.4, 100.2, 100.3)]
        g = OrderGroup([Order("short", 100, 90, 110, market=True)], margin=10, leverage=10)
        res = run("X", bars, once(g), equity=100, cfg=Config(0, 0.0005, 0.001))
        t = res.trades[0]
        self.assertAlmostEqual(t.entry, 100.3 * 0.999, places=9)
        self.assertEqual(t.reason, "end_of_data")

    def test_pending_order_expires(self):
        bars = [bar(i, 100, 100.1, 99.9, 100) for i in range(10)]
        g = OrderGroup([Order("long", 105, 106, 104)], margin=10, leverage=10, expire_bars=3)
        self.assertEqual(run("X", bars, once(g), cfg=NOFEE).trades, [])

    def test_start_index_is_warmup_only(self):
        seen = []

        def strat(i, bars, equity):
            seen.append(i)
            return None
        run("X", [bar(i, 1, 1, 1, 1) for i in range(10)], strat, start=4, end=8)
        self.assertEqual(seen, [4, 5, 6, 7])


class SessionTests(unittest.TestCase):
    def ms(self, *args):
        return int(datetime(*args, tzinfo=ET).timestamp() * 1000)

    def test_sessions_follow_dst_and_holidays(self):
        self.assertEqual(session(self.ms(2026, 7, 15, 10, 0)), "rth")       # summer (EDT)
        self.assertEqual(session(self.ms(2026, 12, 9, 10, 0)), "rth")       # winter (EST)
        self.assertEqual(session(self.ms(2026, 12, 9, 9, 29)), "pre")
        self.assertEqual(session(self.ms(2026, 12, 9, 16, 0)), "post")
        self.assertEqual(session(self.ms(2026, 12, 9, 23, 0)), "overnight")
        self.assertEqual(session(self.ms(2026, 12, 12, 12, 0)), "weekend")  # Saturday
        self.assertEqual(session(self.ms(2026, 11, 26, 12, 0)), "weekend")  # Thanksgiving
        self.assertEqual(session(self.ms(2026, 11, 27, 13, 30)), "post")    # early close


class StrategyTests(unittest.TestCase):
    def test_find_range_counts_visits(self):
        bars = []
        for i, lowside in enumerate([1, 0, 1, 0, 1, 0]):
            lo, hi = (10.0, 10.2) if lowside else (10.2, 10.4)
            bars.append(bar(i, lo, hi, lo, hi))
        r = find_range(bars, len(bars) - 1, 6)
        self.assertEqual((r["lo"], r["hi"], r["bot"], r["top"]), (10.0, 10.4, 3, 3))
        self.assertIsNone(find_range(bars, 2, 6))

    def test_final_runs_without_trades_in_flat_market(self):
        bars = [bar(i, 50, 50.05, 49.95, 50) for i in range(3000)]
        self.assertEqual(run("X", bars, improved(FINAL), cfg=NOFEE).trades, [])


if __name__ == "__main__":
    unittest.main()
