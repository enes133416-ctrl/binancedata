"""Download 1m futures klines from Binance into a CSV (stdlib only).

fapi.binance.com answers HTTP 451 from US cloud servers; www.binance.com/fapi
serves the same public endpoints, so it is tried as a fallback.

    python3 -m backtest.fetch SOXLUSDT SOXSUSDT --days 2 --out backtest/data
"""

from __future__ import annotations

import argparse
import csv
import json
import os
import time
import urllib.error
import urllib.request

BASES = ["https://fapi.binance.com", "https://www.binance.com"]
HEADERS = {"User-Agent": "binance-backtest/1.0", "Accept": "application/json"}
FIELDS = ["open_time", "open", "high", "low", "close", "volume", "close_time",
          "quote_volume", "trades", "taker_buy_base", "taker_buy_quote"]


def _get(path: str) -> object:
    errors = []
    for base in BASES:
        req = urllib.request.Request(base + path, headers=HEADERS)
        try:
            with urllib.request.urlopen(req, timeout=20) as resp:
                return json.loads(resp.read().decode())
        except urllib.error.HTTPError as exc:
            errors.append(f"{base}: HTTP {exc.code}")
        except OSError as exc:
            errors.append(f"{base}: {exc}")
    raise RuntimeError("; ".join(errors))


def fetch_klines(symbol: str, start_ms: int, end_ms: int, interval: str = "1m") -> list[list]:
    rows: list[list] = []
    cur = start_ms
    while cur < end_ms:
        batch = _get(f"/fapi/v1/klines?symbol={symbol}&interval={interval}"
                     f"&startTime={cur}&endTime={end_ms}&limit=1500")
        if not batch:
            break
        rows.extend(batch)
        cur = batch[-1][0] + 60_000
        time.sleep(0.15)
    now = int(time.time() * 1000)
    # Drop the still-open candle.
    return [r for r in rows if r[6] < now]


def save_csv(rows: list[list], path: str) -> None:
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    with open(path, "w", newline="") as fh:
        w = csv.writer(fh)
        w.writerow(FIELDS)
        for r in rows:
            w.writerow(r[:11])


def load_csv(path: str) -> list[dict]:
    out = []
    with open(path) as fh:
        for row in csv.DictReader(fh):
            out.append({
                "t": int(row["open_time"]), "o": float(row["open"]), "h": float(row["high"]),
                "l": float(row["low"]), "c": float(row["close"]), "v": float(row["volume"]),
                "n": int(row["trades"]),
            })
    return out


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("symbols", nargs="+")
    ap.add_argument("--days", type=float, default=2)
    ap.add_argument("--out", default="backtest/data")
    a = ap.parse_args()
    end = int(time.time() * 1000) // 60_000 * 60_000
    start = end - int(a.days * 86_400_000)
    for sym in a.symbols:
        rows = fetch_klines(sym.upper(), start, end)
        path = os.path.join(a.out, f"{sym.upper()}_1m_{int(a.days)}d.csv")
        save_csv(rows, path)
        print(f"{sym.upper()}: {len(rows)} candles -> {path}")


if __name__ == "__main__":
    main()
