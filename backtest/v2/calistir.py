"""SOXLB 3 gün, 5 strateji × 1000 $.

python3 -m backtest.v2.calistir            -> ana test (05.12 05:13 - 08.12 05:12), ısınma: önceki 3 gün
python3 -m backtest.v2.calistir --onceki   -> aynı kod, önceki 3 gün (02.12 - 05.12) sağlamlık kontrolü
"""
from __future__ import annotations

import argparse
import csv
import json
import math
import os
from datetime import datetime, timedelta, timezone

from .motor import Bar, Engine
from .stratejiler import ALL

TZ = timezone(timedelta(hours=3))
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


def ts(ms: int) -> str:
    return datetime.fromtimestamp(ms / 1000, TZ).strftime("%Y-%m-%d %H:%M")


def load_bars() -> list[Bar]:
    hist = json.load(open(os.path.join(ROOT, "data/soxl_gecmis/SOXLBUSDT_1m_onceki6gun.json")))
    bars = [Bar(r[0], ts(r[0]), float(r[1]), float(r[2]), float(r[3]), float(r[4]), float(r[5]),
                float(r[7]), int(r[8]), float(r[10])) for r in hist]
    # Test penceresi: OHLCV kullanıcının CSV'sinden; taker alış hacmi aynı mumların API kopyasından
    # (OHLCV'si CSV ile birebir aynı olduğu doğrulandı).
    taker = {r[0]: float(r[10]) for r in
             json.load(open(os.path.join(ROOT, "data/soxl_gecmis/SOXLBUSDT_1m_test3gun_taker.json")))}
    with open(os.path.join(ROOT, "data/soxl3gun/SOXLBUSDT_1m.csv")) as f:
        for r in csv.DictReader(f):
            ms = int(r["open_time_ms"])
            bars.append(Bar(ms, r["open_time_tr"], float(r["open"]), float(r["high"]),
                            float(r["low"]), float(r["close"]), float(r["volume"]), float(r["quote_volume"]),
                            int(r["trades"]), taker[ms]))
    for a, b in zip(bars, bars[1:]):
        assert b.ms - a.ms == 60_000, f"eksik/çift dakika: {a.ts} -> {b.ts}"
    return bars


def stats(e: Engine, name: str) -> dict:
    peak, mdd = 0.0, 0.0
    for v in e.curve:
        peak = max(peak, v)
        mdd = max(mdd, 1 - v / peak if peak else 0)
    wins = [t for t in e.trades if t["pnl"] > 0]
    return {"strateji": name, "son": round(e.curve[-1], 2), "getiri_%": round((e.curve[-1] / 1000 - 1) * 100, 2),
            "max_dd_%": round(mdd * 100, 2), "islem": len(e.trades),
            "kazanma_%": round(100 * len(wins) / len(e.trades), 1) if e.trades else 0.0,
            "dolum": len(e.fills), "komisyon_$": round(e.fees, 2), "fonlama_$": round(e.funding, 2),
            "likidasyon": e.dead}


def svg(curves: list[tuple[str, list[float]]], times: list[str], title: str, out: str) -> None:
    W, H, P = 1200, 540, 64
    cols = ["#2a6fdb", "#d9534f", "#2e9e5b", "#e08a1e", "#7b4bc4", "#888888"]
    allv = [v for _, c in curves for v in c] + [1000]
    lo, hi = min(allv), max(allv)
    pad = (hi - lo) * 0.06 or 1
    lo, hi = lo - pad, hi + pad
    n = len(times)
    X = lambda i: P + (W - 2 * P) * i / (n - 1)
    Y = lambda v: H - P - (H - 2 * P) * (v - lo) / (hi - lo)
    s = [f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" font-family="sans-serif" font-size="12">',
         f'<rect width="{W}" height="{H}" fill="white"/>',
         f'<text x="{P}" y="30" font-size="16" font-weight="bold">{title}</text>',
         f'<line x1="{P}" x2="{W-P}" y1="{Y(1000):.1f}" y2="{Y(1000):.1f}" stroke="#999" stroke-dasharray="4 4"/>']
    for k in range(6):
        v = lo + (hi - lo) * k / 5
        s.append(f'<text x="{P-8}" y="{Y(v)+4:.1f}" text-anchor="end" fill="#555">{v:.0f}</text>')
    for k in range(0, n, max(1, n // 6)):
        s.append(f'<text x="{X(k):.1f}" y="{H-P+18}" text-anchor="middle" fill="#555">{times[k]}</text>')
    for (name, c), col in zip(curves, cols):
        dash = ' stroke-dasharray="5 4"' if col == "#888888" else ""
        pts = " ".join(f"{X(i):.1f},{Y(c[i]):.1f}" for i in range(0, n, 3))
        s.append(f'<polyline fill="none" stroke="{col}" stroke-width="1.6"{dash} points="{pts}"/>')
    for k, ((name, c), col) in enumerate(zip(curves, cols)):
        y = 52 + k * 17
        s.append(f'<rect x="{P+10}" y="{y-8}" width="14" height="3" fill="{col}"/>'
                 f'<text x="{P+30}" y="{y-3}">{name}: {c[-1]:.2f} $</text>')
    s.append("</svg>")
    with open(out, "w") as f:
        f.write("\n".join(s))


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--onceki", action="store_true", help="önceki 3 günde sağlamlık testi")
    ap.add_argument("--out", default=os.path.join(ROOT, "backtest/v2/sonuc"))
    a = ap.parse_args()
    bars = load_bars()          # 9 gün: 29.11 05:13 -> 08.12 05:12
    if a.onceki:
        bars, start, tag = bars[:8640], 4320, "onceki3gun"
    else:
        bars, start, tag = bars[4320:], 4320, "ana"
    test = bars[start:]
    os.makedirs(a.out, exist_ok=True)
    res, curves, trades = [], [], {}
    for cls in ALL:
        e = Engine(cls()).run(bars, start)
        res.append(stats(e, cls.name))
        curves.append((cls.name, e.curve))
        trades[cls.name] = e.trades
    bh = [1000 * (1 - 0.0005 - 0.0003) * b.c / test[0].o for b in test]
    bh[-1] *= (1 - 0.0008)
    curves.append(("Al-tut (karşılaştırma)", bh))
    info = {"pencere": f"{test[0].ts} -> {test[-1].ts}", "mum": len(test), "isinma_mum": start,
            "acilis": test[0].o, "kapanis": test[-1].c, "max": max(b.h for b in test), "min": min(b.l for b in test),
            "al_tut_son": round(bh[-1], 2)}
    with open(os.path.join(a.out, f"{tag}_sonuclar.json"), "w") as f:
        json.dump({"veri": info, "sonuclar": res, "islemler": trades}, f, ensure_ascii=False, indent=1)
    svg(curves, [b.ts for b in test], f"SOXLB {info['pencere']}: 5 strateji × 1000 $", os.path.join(a.out, f"{tag}_ozsermaye.svg"))
    print(json.dumps(info, ensure_ascii=False))
    for r in res:
        print(json.dumps(r, ensure_ascii=False))
    print(f"TOPLAM: {sum(r['son'] for r in res):.2f} $   (al-tut 5 × {bh[-1]:.2f} = {5*bh[-1]:.2f} $)")


if __name__ == "__main__":
    main()
