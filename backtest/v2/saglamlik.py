"""Aynı kilitli stratejileri test öncesi 3 günlük pencerelerde de çalıştırır (şans mı, kenar mı?).

python3 -m backtest.v2.saglamlik
"""
from __future__ import annotations

import json
import os

from .calistir import ROOT, load_bars, stats, ts
from .motor import Bar, Engine
from .stratejiler import ALL

D = 4320  # 3 gün


def all_bars() -> list[Bar]:
    rows = json.load(open(os.path.join(ROOT, "data/soxl_gecmis/SOXLBUSDT_1m_daha_onceki9gun.json")))
    early = [Bar(r[0], ts(r[0]), float(r[1]), float(r[2]), float(r[3]), float(r[4]), float(r[5]),
                 float(r[7]), int(r[8]), float(r[10])) for r in rows]
    bars = early + load_bars()
    for a, b in zip(bars, bars[1:]):
        assert b.ms - a.ms == 60_000
    return bars


def main() -> None:
    bars = all_bars()
    n_win = len(bars) // D - 1
    table = []
    for w in range(n_win):
        seg = bars[w * D:(w + 2) * D]
        test = seg[D:]
        row = {"pencere": f"{test[0].ts} -> {test[-1].ts}",
               "al_tut": round(1000 * (1 - 0.0008) ** 2 * test[-1].c / test[0].o, 2),
               "fiyat": f"{test[0].o} -> {test[-1].c}"}
        for cls in ALL:
            row[cls.name[:2]] = stats(Engine(cls()).run(seg, D), cls.name)["son"]
        row["toplam"] = round(sum(row[c.name[:2]] for c in ALL), 2)
        table.append(row)
        print(json.dumps(row, ensure_ascii=False))
    avg = {c.name[:2]: round(sum(r[c.name[:2]] for r in table) / len(table), 2) for c in ALL}
    print("ortalama:", json.dumps(avg, ensure_ascii=False), "al-tut ort:", round(sum(r["al_tut"] for r in table) / len(table), 2))
    with open(os.path.join(ROOT, "backtest/v2/sonuc/saglamlik.json"), "w") as f:
        json.dump({"pencereler": table, "ortalama": avg}, f, ensure_ascii=False, indent=1)


if __name__ == "__main__":
    main()
