"""Offline tests for sizing / filter options and the strategy lab (synthetic data, no network)."""

import calendar
import os
import sys
import time
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from binance_mcp.lab import ORB, kelly_exposure, make_sim, pick  # noqa: E402
from binance_mcp.strategies import Decision, Engine, Sim, us_session  # noqa: E402

M = 60_000
FREE = dict(taker_fee=0, maker_fee=0, slippage=0)


def ts(s):
    return calendar.timegm(time.strptime(s, "%Y-%m-%d %H:%M")) * 1000


class SessionAndFilters(unittest.TestCase):
    def test_us_session_dst(self):
        self.assertEqual(us_session(ts("2026-12-07 10:00"))[0], ts("2026-12-07 14:30"))   # kış
        self.assertEqual(us_session(ts("2026-07-08 10:00"))[0], ts("2026-07-08 13:30"))   # yaz
        self.assertIsNone(us_session(ts("2026-12-06 15:00")))                             # pazar

    def test_direction_filter_blocks_short(self):
        b = [(k * M, 100.0, 101.0, 99.0, 100.0) for k in range(5)]
        e = Engine(b, Sim(direction="long", **FREE)).run(lambda i, p: Decision("short") if i == 0 else None)
        self.assertIsNone(e.pos)
        self.assertEqual(e.trades, [])

    def test_hours_filter(self):
        t0 = ts("2026-12-07 12:00")
        b = [(t0 + k * M, 100.0, 100.0, 100.0, 100.0) for k in range(5)]
        e = Engine(b, Sim(hours="us", **FREE)).run(lambda i, p: Decision("long") if i == 0 else None)
        self.assertIsNone(e.pos)                       # 12:00 UTC seans dışı
        e = Engine(b, Sim(hours="off", **FREE)).run(lambda i, p: Decision("long") if i == 0 else None)
        self.assertEqual(e.pos.side, "long")

    def test_martingale_doubles_after_loss_and_resets(self):
        # long aç, stop ol (kayıp) -> sonraki teminat 2 kat; kazançta sıfırlanır
        prices = [100, 100, 98, 98, 98, 103, 103]
        b = [(k * M, a, max(a, c), min(a, c), c) for k, (a, c) in enumerate(zip(prices, prices[1:]))]
        dec = {0: Decision("long", stop=99), 2: Decision("long", stop=97, tp=100)}
        e = Engine(b, Sim(alloc=0.1, sizing="martingale", **FREE)).run(lambda i, p: dec.get(i))
        self.assertEqual([t["reason"] for t in e.trades], ["stop", "tp"])
        m1 = 100.0
        m2 = (1000 - 1) * 0.1 * 2                      # ilk kayıp: 1 adet x 1 $ = 1 $
        self.assertAlmostEqual(e.trades[0]["pnl"], -m1 * 0.01, places=6)
        self.assertAlmostEqual(e.trades[1]["pnl"], m2 / 98 * 2, places=4)
        self.assertEqual(e.streak, 0)

    def test_kelly_exposure(self):
        self.assertEqual(kelly_exposure([{"roi_pct": -1}] * 10), 0.0)        # kenar yok -> işlem yok
        trades = [{"roi_pct": 2}] * 6 + [{"roi_pct": -1}] * 4
        k = kelly_exposure(trades)
        self.assertGreater(k, 0)
        self.assertLessEqual(k, 20)
        self.assertIsNone(make_sim(("half_kelly", None, None), "both", "all", 0, 0.0))
        s = make_sim(("half_kelly", None, None), "both", "all", 0, 4.0)
        self.assertEqual((s.alloc, s.leverage), (1.0, 4.0))

    def test_pick_respects_drawdown_rule(self):
        rows = [{"family": "x", "final": 5000, "max_dd_pct": 80, "trades": 20},
                {"family": "x", "final": 1500, "max_dd_pct": 20, "trades": 20},
                {"family": "x", "final": 9000, "max_dd_pct": 10, "trades": 2}]
        self.assertEqual(pick(rows, "x")["final"], 1500)


class OpeningRange(unittest.TestCase):
    def test_orb_long_breakout_hits_target(self):
        o = ts("2026-12-07 14:30")
        b = [(o - 5 * M + k * M, 100.0, 100.0, 100.0, 100.0) for k in range(5)]
        for k in range(15):                              # açılış aralığı 99-101
            b.append((o + k * M, 100.0, 101.0, 99.0, 100.0))
        t = o + 15 * M
        for px in (100.5, 101.5, 102.5, 103.5):          # kırılım ve hedef (rr=1, stop=99 -> tp=103)
            b.append((t, px - 0.5, px + 0.2, px - 0.6, px))
            t += M
        st = ORB(orb_min=15, rr=1.0, stop="opp")
        st.prepare(b)
        e = Engine(b, Sim(**FREE)).run(st.decide)
        self.assertEqual([(x["side"], x["reason"]) for x in e.trades], [("long", "tp")])
        self.assertAlmostEqual(e.trades[0]["entry"], 101.0, places=6)
        self.assertAlmostEqual(e.trades[0]["exit"], 103.0, places=6)


if __name__ == "__main__":
    unittest.main()
