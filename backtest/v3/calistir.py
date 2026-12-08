"""Tur 3: agresif stratejiler.

python3 -m backtest.v3.calistir --egitim   -> yalnızca test ÖNCESİ 4 pencere (23.11 → 05.12)
python3 -m backtest.v3.calistir --test     -> test penceresi 05.12 05:13 → 08.12 05:12
Her pencere: 3 gün ısınma (işlem yok) + 3 gün işlem.
"""
from __future__ import annotations

import argparse
import json
import math
import os

from ..v2.calistir import ROOT, stats, svg
from ..v2.motor import Engine
from ..v2.saglamlik import all_bars
from .stratejiler import ALL

D = 4320


def windows(bars):
    return [bars[w * D:(w + 2) * D] for w in range(len(bars) // D - 1)]


def main() -> None:
    ap = argparse.ArgumentParser()
    g = ap.add_mutually_exclusive_group(required=True)
    g.add_argument("--egitim", action="store_true")
    g.add_argument("--test", action="store_true")
    a = ap.parse_args()
    ws = windows(all_bars())
    assert len(ws) == 5
    out = os.path.join(ROOT, "backtest/v3/sonuc")
    os.makedirs(out, exist_ok=True)
    if a.egitim:
        rows = []
        for seg in ws[:4]:
            test = seg[D:]
            row = {"pencere": f"{test[0].ts[:10]}→{test[-1].ts[:10]}",
                   "al_tut": round(1000 * 0.9992 ** 2 * test[-1].c / test[0].o, 2)}
            for cls in ALL:
                e = Engine(cls()).run(seg, D)
                st = stats(e, cls.name)
                row[cls.name[:2]] = st["son"]
                row[cls.name[:2] + "n"] = st["islem"]
            rows.append(row)
            print(json.dumps(row, ensure_ascii=False))
        geo = {c.name[:2]: round(math.exp(sum(math.log(max(r[c.name[:2]], 1e-6) / 1000) for r in rows) / 4) * 1000, 2)
               for c in ALL}
        print("geometrik ortalama (1000 $ başına):", json.dumps(geo, ensure_ascii=False))
        json.dump({"pencereler": rows, "geo": geo}, open(os.path.join(out, "egitim.json"), "w"), ensure_ascii=False, indent=1)
        return
    seg = ws[4]
    test = seg[D:]
    res, curves, trades = [], [], {}
    for cls in ALL:
        e = Engine(cls()).run(seg, D)
        res.append(stats(e, cls.name))
        curves.append((cls.name, e.curve))
        trades[cls.name] = e.trades
    bh = [1000 * 0.9992 * b.c / test[0].o for b in test]
    curves.append(("Al-tut (karşılaştırma)", bh))
    info = {"pencere": f"{test[0].ts} -> {test[-1].ts}", "acilis": test[0].o, "kapanis": test[-1].c}
    json.dump({"veri": info, "sonuclar": res, "islemler": trades},
              open(os.path.join(out, "test_sonuclar.json"), "w"), ensure_ascii=False, indent=1)
    svg(curves, [b.ts for b in test], f"Tur 3 (agresif) SOXLB {info['pencere']}", os.path.join(out, "test_ozsermaye.svg"))
    for r in res:
        print(json.dumps(r, ensure_ascii=False))
    print(f"TOPLAM: {sum(r['son'] for r in res):.2f} $")


if __name__ == "__main__":
    main()
