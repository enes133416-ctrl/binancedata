"""Son N günün dakikalık (1m) mumlarını Binance spot'tan çekip CSV/JSON + PNG grafik olarak kaydeder.

Kullanım: python3 -m scripts.fetch_minute_klines SOXLBUSDT --days 3 --out data/soxl3gun
"""
from __future__ import annotations

import argparse
import csv
import json
import os
import time
from datetime import datetime, timedelta, timezone

from binance_mcp.chart import render_candles
from binance_mcp.client import client

MINUTE_MS = 60_000
TZ = timezone(timedelta(hours=3))  # Türkiye saati (UTC+3)


def fetch(symbol: str, start_ms: int, end_ms: int) -> list[list]:
    rows: list[list] = []
    cursor = start_ms
    while cursor < end_ms:
        batch = client.get(
            "spot", "/api/v3/klines",
            {"symbol": symbol, "interval": "1m", "startTime": cursor, "endTime": end_ms - 1, "limit": 1000},
        )
        if not batch:
            break
        rows.extend(batch)
        cursor = batch[-1][0] + MINUTE_MS
        time.sleep(0.2)
    seen: dict[int, list] = {r[0]: r for r in rows}
    return [seen[k] for k in sorted(seen)]


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("symbol")
    ap.add_argument("--days", type=int, default=3)
    ap.add_argument("--out", required=True)
    a = ap.parse_args()

    now_ms = int(time.time() * 1000)
    end_ms = now_ms - now_ms % MINUTE_MS  # yalnızca kapanmış mumlar
    start_ms = end_ms - a.days * 1440 * MINUTE_MS
    rows = fetch(a.symbol.upper(), start_ms, end_ms)
    os.makedirs(a.out, exist_ok=True)
    base = os.path.join(a.out, f"{a.symbol.upper()}_1m")

    def ts(ms: int) -> str:
        return datetime.fromtimestamp(ms / 1000, TZ).strftime("%Y-%m-%d %H:%M")

    records = [
        {
            "open_time_ms": r[0], "open_time_tr": ts(r[0]),
            "open": float(r[1]), "high": float(r[2]), "low": float(r[3]), "close": float(r[4]),
            "volume": float(r[5]), "quote_volume": float(r[7]), "trades": int(r[8]),
        }
        for r in rows
    ]
    with open(base + ".csv", "w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=list(records[0]))
        w.writeheader()
        w.writerows(records)
    with open(base + ".json", "w") as f:
        json.dump({"symbol": a.symbol.upper(), "interval": "1m", "timezone": "UTC+3",
                   "start": ts(start_ms), "end": ts(end_ms), "count": len(records), "candles": records}, f)

    # Gün gün PNG grafik (her biri ~1440 dakikalık mum)
    by_day: dict[str, list[dict]] = {}
    for r in records:
        by_day.setdefault(r["open_time_tr"][:10], []).append(r)
    for day, rs in by_day.items():
        png = render_candles(
            [r["open_time_tr"][11:] for r in rs], [r["open"] for r in rs], [r["high"] for r in rs],
            [r["low"] for r in rs], [r["close"] for r in rs], [r["volume"] for r in rs],
            title=f"{a.symbol.upper()} 1m  {day} (UTC+3)  {len(rs)} mum", width=3200, height=900,
        )
        with open(f"{base}_{day}.png", "wb") as f:
            f.write(png)
    expected = a.days * 1440
    print(f"{len(records)} mum (beklenen {expected}) {ts(start_ms)} -> {ts(end_ms)} UTC+3; günler: {list(by_day)}")


if __name__ == "__main__":
    main()
