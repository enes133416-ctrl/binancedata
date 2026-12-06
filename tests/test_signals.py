"""Offline tests for the watchlist signal scanner (binance_mcp/signals.py).

Run:  python -m unittest discover -s tests -v
"""

import json
import os
import shutil
import subprocess
import sys
import time
import unittest
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

from binance_mcp import signals as sg  # noqa: E402
from binance_mcp.client import BinanceError  # noqa: E402

S = dict(sg.DEFAULTS)


def candles(n, start, step, t0, dt=60000, noise=0.0015):
    out, p = [], start
    for i in range(n):
        o = p
        p = p * (1 + step) * (1 + (noise if i % 2 else -noise) * 0.2)
        out.append({"t": t0 + i * dt, "o": o, "h": max(o, p) * (1 + noise), "l": min(o, p) * (1 - noise), "c": p, "v": 100.0})
    return out


def make_coin(step, buy_share, tilt, now):
    k1 = candles(120, 100, step, now - 120 * 60000)
    last = k1[-1]["c"]
    trades = [{"T": now - 60000 + i * 1000, "p": last, "q": 10.0, "buy": (i * 7919) % 100 < buy_share * 100}
              for i in range(60)]
    tick = 0.01
    book = {"bids": [(last - i * tick, 100 * (1 + tilt)) for i in range(1, 21)],
            "asks": [(last + i * tick, 100 * (1 - tilt)) for i in range(1, 21)]}
    return {"k": {"1m": k1, "3m": candles(100, 100, step * 3, 0, 180000), "5m": candles(100, 100, step * 5, 0, 300000),
                  "15m": candles(100, 100, step * 15, 0, 900000)},
            "trades": trades, "book": book, "last": last, "tick": tick}


class EngineTest(unittest.TestCase):
    def test_long_and_short(self):
        now = 10_000_000
        up = sg.evaluate(make_coin(0.0008, 0.85, 0.5, now), S, now)
        dn = sg.evaluate(make_coin(-0.0008, 0.15, -0.5, now), S, now)
        self.assertEqual(up["side"], "LONG")
        self.assertEqual(dn["side"], "SHORT")
        self.assertGreater(up["score"], 40)
        self.assertLess(dn["score"], -40)
        p = sg.plan(up, S, 0.01)
        self.assertGreater(p["target"], p["entry_limit"])
        self.assertLess(p["stop"], p["entry_limit"])
        lev20 = p["leverage"][2]
        self.assertAlmostEqual(lev20["margin_pnl_at_target_pct"], round((p["target_pct"] - 0.1) * 20, 2), places=1)
        self.assertLess(lev20["approx_liquidation"], p["stop"])

    def test_not_ready(self):
        self.assertFalse(sg.evaluate({"k": {}, "last": None}, S, 0)["ready"])

    @unittest.skipUnless(shutil.which("node"), "node yok")
    def test_parity_with_web_engine(self):
        """Python and web/engine.js must give the same score for the same data."""
        now = 10_000_000
        for args in ((0.0008, 0.85, 0.5), (-0.0005, 0.3, -0.2), (0.0001, 0.5, 0.1)):
            coin = make_coin(*args, now)
            py = sg.evaluate(coin, S, now)
            js_coin = dict(coin, book={"bids": [list(x) for x in coin["book"]["bids"]],
                                       "asks": [list(x) for x in coin["book"]["asks"]]},
                           # the web engine reads 1-second candles for the 15 s / 60 s momentum
                           sec=[{"t": t["T"], "o": t["p"], "h": t["p"], "l": t["p"], "c": t["p"]} for t in coin["trades"]])
            js_settings = {"minTarget": S["min_target"], "maxMin": S["max_minutes"], "rr": S["rr"],
                           "takerFee": S["taker_fee"], "mmr": S["mmr"]}
            script = ("const E=require(process.argv[1]);const d=JSON.parse(require('fs').readFileSync(0,'utf8'));"
                      "const ev=E.evaluate(d.c,d.s,d.now);console.log(JSON.stringify({score:ev.score,t:ev.targetPct,st:ev.stopPct}))")
            out = subprocess.run(["node", "-e", script, os.path.join(ROOT, "web", "engine.js")],
                                 input=json.dumps({"c": js_coin, "s": js_settings, "now": now}),
                                 capture_output=True, text=True, timeout=30, check=True)
            js = json.loads(out.stdout)
            self.assertEqual(py["score"], js["score"], f"{args}: py {py['score']} js {js['score']}")
            self.assertAlmostEqual(py["target_pct"], js["t"], places=9)
            self.assertAlmostEqual(py["stop_pct"], js["st"], places=9)


def _rows(n, step, start, base):
    rows, p = [], base
    for i in range(n):
        o = p
        p = p * (1 + step)
        rows.append([start + i * 60000, str(o), str(max(o, p) * 1.001), str(min(o, p) * 0.999), str(p), "100",
                     0, "0", 5, "50", "0", "0"])
    return rows


def fake_get(market, path, params=None, cache_ttl=0):
    params = params or {}
    now = int(time.time() * 1000)
    if market == "futures":
        raise BinanceError("HTTP 451")
    if path.endswith("exchangeInfo"):
        sym = params["symbol"]
        if sym == "NOPEUSDT":
            raise BinanceError("Invalid symbol")
        return {"symbols": [{"symbol": sym, "status": "TRADING",
                             "filters": [{"filterType": "PRICE_FILTER", "tickSize": "0.01000000"}]}]}
    if path.endswith("klines"):
        lim = params["limit"]
        return _rows(lim, 0.0006, now - lim * 60000, 100.0)
    if path.endswith("depth"):
        mid = 100 * 1.0006 ** 120
        return {"bids": [[str(mid - i * 0.01), "200"] for i in range(1, 21)],
                "asks": [[str(mid + i * 0.01), "50"] for i in range(1, 21)]}
    if path.endswith("aggTrades"):
        mid = 100 * 1.0006 ** 120
        return [{"T": now - 60000 + i * 1000, "p": str(mid), "q": "5", "m": i % 5 == 0} for i in range(60)]
    raise AssertionError(path)


class ScanTest(unittest.TestCase):
    def test_scan_falls_back_to_spot_and_sorts(self):
        with mock.patch.object(sg.client, "get", side_effect=fake_get):
            out = sg.scan_watchlist(["hype", "trx", "nope"], market="futures", threshold=30)
        self.assertEqual(out["markets_used"], ["spot"])
        self.assertTrue(out["notes"] and "spot" in out["notes"][0])
        syms = [r.get("symbol") for r in out["coins"]]
        self.assertIn("HYPEUSDT", syms)
        bad = next(r for r in out["coins"] if r["coin"] == "NOPE")
        self.assertIn("error", bad)
        good = next(r for r in out["coins"] if r.get("symbol") == "HYPEUSDT")
        self.assertEqual(good["side"], "LONG")
        self.assertIn("plan", good)
        self.assertEqual(len(good["plan"]["leverage"]), 3)
        scores = [abs(r.get("score", 0)) for r in out["coins"]]
        self.assertEqual(scores, sorted(scores, reverse=True))


if __name__ == "__main__":
    unittest.main()
