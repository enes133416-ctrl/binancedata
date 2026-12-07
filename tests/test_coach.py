"""Offline tests for the SOXL coach (binance_mcp/coach.py).

Run:  python -m unittest discover -s tests -v
"""

import os
import sys
import time
import unittest
from datetime import datetime, timezone
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

from binance_mcp import coach as ch  # noqa: E402
from binance_mcp.client import BinanceError  # noqa: E402


def _rows(n, step, start, base, spike_at=None):
    rows, p = [], base
    for i in range(n):
        o = p
        p = p * (1 + step) * (1.06 if i == spike_at else 1)
        rows.append([start + i * 60000, str(o), str(max(o, p) * 1.001), str(min(o, p) * 0.999), str(p), "100",
                     0, "0", 5, "50", "0", "0"])
    return rows


def fake_get_factory(step=0.0004, spike_at=None):
    def fake_get(market, path, params=None, cache_ttl=0):
        params = params or {}
        now = (int(time.time() * 1000) // 60000) * 60000
        if market == "futures":
            raise BinanceError("HTTP 451")
        if path.endswith("exchangeInfo"):
            if params["symbol"] == "SOXLUSDT":
                raise BinanceError("Invalid symbol")
            return {"symbols": [{"symbol": params["symbol"], "status": "TRADING",
                                 "filters": [{"filterType": "PRICE_FILTER", "tickSize": "0.01000000"}]}]}
        if path.endswith("klines"):
            lim = params["limit"]
            mult = {"1m": 1, "3m": 3, "5m": 5, "15m": 15}[params["interval"]]
            sa = spike_at if mult == 1 and lim == 1000 else None
            return _rows(lim, step * mult, now - (lim - 1) * 60000 * mult, 40.0, sa)
        last = 40.0 * (1 + step) ** 1000 * (1.06 if spike_at is not None else 1)
        if path.endswith("depth"):
            return {"bids": [[str(last - i * 0.01), "200"] for i in range(1, 21)],
                    "asks": [[str(last + i * 0.01), "60"] for i in range(1, 21)]}
        if path.endswith("aggTrades"):
            return [{"T": now - 60000 + i * 1000, "p": str(last), "q": "5", "m": i % 5 == 0} for i in range(60)]
        raise AssertionError(path)
    return fake_get


class MathTest(unittest.TestCase):
    def test_liq_and_touch(self):
        self.assertAlmostEqual(ch.liq_move_pct(20, 1.0), 4.0)
        self.assertAlmostEqual(ch.liq_move_pct(10, 1.0), 9.0)
        self.assertEqual(ch.p_touch(0, 0.2, 10), 1.0)
        near, far = ch.p_touch(0.5, 0.2, 15), ch.p_touch(4.0, 0.2, 15)
        self.assertGreater(near, far)
        self.assertLess(ch.p_touch(4.0, 0.2, 15), ch.p_touch(4.0, 0.2, 60))

    def test_excursions(self):
        k = [{"o": 100, "h": 101, "l": 99, "c": 100}, {"o": 100, "h": 103, "l": 98, "c": 102}]
        ups, dns = ch.excursions(k, 2)
        self.assertEqual(len(ups), 1)
        self.assertAlmostEqual(ups[0], 3.0)
        self.assertAlmostEqual(dns[0], 2.0)

    def test_session(self):
        sat = ch.us_session(datetime(2026, 12, 5, 18, 0, tzinfo=timezone.utc))
        self.assertTrue(sat["weekend"])
        # Tuesday 09:40 ET (winter, UTC-5) = 14:40 UTC: the opening hot window
        tue = ch.us_session(datetime(2026, 12, 8, 14, 40, tzinfo=timezone.utc))
        self.assertFalse(tue["weekend"])
        self.assertIn("açık", tue["phase"])
        self.assertTrue(tue["hot_window_now"])
        self.assertEqual(tue["us_regular_hours_local"], "17:30-00:00")
        # Sunday 20:00 ET (04:00 Türkiye, Monday) = overnight session open, the 7 Dec 2026 crash
        sun = ch.us_session(datetime(2026, 12, 7, 1, 2, tzinfo=timezone.utc))
        self.assertTrue(sun["weekend"])
        self.assertTrue(sun["hot_window_now"])
        self.assertIn("gece seansı", sun["hot_window_now"][0])
        soon = ch.us_session(datetime(2026, 12, 6, 22, 40, tzinfo=timezone.utc))
        self.assertTrue(soon["hot_window_soon"])

    def test_squeeze(self):
        sq = ch.squeeze_risk(2.0, 0.8, -0.0005, 4.0, 0.7, 1.3, 1.4)
        self.assertEqual(sq["short_squeeze"]["level"], "yüksek")
        self.assertEqual(sq["long_squeeze"]["level"], "düşük")


class CoachTest(unittest.TestCase):
    def run_coach(self, step=0.0004, spike_at=None, **kw):
        with mock.patch.object(ch.client, "get", side_effect=fake_get_factory(step, spike_at)), \
                mock.patch.object(ch, "us_session", return_value={
                    "weekend": False, "phase": "ABD borsası açık (normal seans)", "hot_window_now": [],
                    "hot_window_soon": [], "notes": [], "et_time": "Tue 11:00 ET", "us_regular_hours_local": "17:30-00:00"}):
            return ch.soxl_coach(**kw)

    def test_proxy_fallback_and_shape(self):
        out = self.run_coach()
        self.assertEqual(out["symbol"], "SOXLBUSDT")
        self.assertEqual(out["market"], "spot")
        self.assertTrue(any("VEKİL" in x for x in out["data_notes"]))
        self.assertIn(out["verdict"], ("DUR", "BEKLE", "DİKKATLİ GİR", "UYGUN"))
        for h in ("1m", "2m", "5m", "15m"):
            r = out["next_minutes_range"][h]
            self.assertLessEqual(r["low_bad"], r["low_typical"])
            self.assertGreaterEqual(r["high_bad"], r["high_typical"])
        self.assertEqual([r["leverage"] for r in out["leverage_table"]], ["3x", "5x", "10x", "15x", "20x"])
        liq = [r["liquidation_move_pct"] for r in out["leverage_table"]]
        self.assertEqual(liq, sorted(liq, reverse=True))

    def test_two_liquidations_means_stop(self):
        out = self.run_coach(liquidations_today=2)
        self.assertEqual(out["verdict"], "DUR")
        self.assertIsNone(out["plan"])
        self.assertTrue(out["mentor"][0].startswith("Bugün 2 kez"))

    def test_short_against_uptrend_is_not_ok(self):
        out = self.run_coach(step=0.0008, side="short", leverage=20)
        self.assertEqual(out["direction"]["side"], "LONG")
        self.assertNotIn(out["verdict"], ("UYGUN", "DİKKATLİ GİR"))

    def test_spike_today_makes_20x_unsafe(self):
        out = self.run_coach(step=0.0, spike_at=500, side="short", leverage=20, entry_price=42.0, ref_price=42.0)
        row20 = out["leverage_table"][-1]
        self.assertFalse(row20["survives_worst_60m_today"])
        self.assertFalse(row20["safe"])
        self.assertFalse(out["leverage_ok"])
        pos = out["position"]
        self.assertAlmostEqual(pos["approx_liquidation"], 42.0 * 1.04, places=2)
        self.assertTrue(any("60 dk" in a for a in pos["advice"]))

    def test_bad_side(self):
        with self.assertRaises(ValueError):
            ch._side("yukarı")


if __name__ == "__main__":
    unittest.main()
