"""Strateji laboratuvarı: 5 farklı strateji ailesi x yön x saat x kaldıraç/Kelly/martingale taraması.

Yöntem (ileriye dönük, hile yok):
  1. Test penceresi = son `--test-days` gün (varsayılan 2). Eğitim = ondan önceki `--train-days` gün.
  2. Her aile için tüm kombinasyonlar yalnız EĞİTİM döneminde denenir; en iyi kombinasyon seçilir
     (en az N işlem ve en fazla %35 düşüş şartıyla en yüksek son anapara).
  3. Seçilen 5 strateji, hiç görmediği TEST döneminde 1000 $ ile çalıştırılır.
  4. Karşılaştırma için "geriye bakarak" (testte en iyi olan) sonuç da verilir: gerçekte elde edilemez.

Aileler: supertrend (trend), bb_revert (ortalamaya dönüş), donchian (kırılım), orb (ABD açılış aralığı),
gitgel_v2 (dar aralık kırılımı). Risk: sabit kaldıraç, yarım Kelly (eğitimden tahmin), martingale.

    python3 -m binance_mcp.lab soxlb --test-days 2 --train-days 28
"""

from __future__ import annotations

import argparse
import csv
import json
import os
import statistics
import sys

from multiprocessing import Pool
from typing import Any

from .backtest import Candle, _fmt, download_candles
from .strategies import (
    MINUTE, BBRevert, Decision, Donchian, Engine, GitgelV2, Pos, Sim, Strategy, Supertrend,
    render_curves, resample, us_session,
)

DAY = 1440 * MINUTE


class ORB(Strategy):
    name, title, tf = "orb", "ABD açılış aralığı kırılımı (1dk)", 1
    desc = ("ABD seansının ilk N dakikasının tepe/dibi = açılış aralığı. Tepeye long, dibe short stop emri "
            "(OCO); stop karşı kenar ya da orta, TP = rr x risk; seans kapanmadan 5 dk önce kapat.")

    def defaults(self):
        return {"orb_min": 30, "rr": 2.0, "stop": "opp"}

    def decide(self, i: int, pos: Pos | None) -> Decision | None:
        t = self.b[i][0]
        ses = us_session(t)
        if ses is None:
            return None
        o_ms, c_ms = ses
        if pos is not None:
            return Decision(None) if t + MINUTE >= c_ms - 5 * MINUTE else None
        m = self.p["orb_min"]
        if t != o_ms + (m - 1) * MINUTE:
            return None
        win = [x for x in self.b[max(0, i - m + 1) : i + 1] if x[0] >= o_ms]
        if len(win) < m * 0.8:
            return None
        hi, lo = max(x[2] for x in win), min(x[3] for x in win)
        if hi <= lo:
            return None
        mid = (hi + lo) / 2
        ls = lo if self.p["stop"] == "opp" else mid
        ss = hi if self.p["stop"] == "opp" else mid
        rr = self.p["rr"]
        ttl = int((c_ms - t) / MINUTE) - 6
        return Decision("keep", orders=[("long", hi, ls, hi + rr * (hi - ls)),
                                        ("short", lo, ss, lo - rr * (ss - lo))], order_ttl=ttl)


FAMILIES: dict[str, tuple[type[Strategy], str, list[dict[str, Any]]]] = {
    "supertrend": (Supertrend, "Trend takibi: Supertrend",
                   [{"tf": tf, "period": p, "mult": m} for tf in (5, 15, 60) for p, m in ((10, 2.0), (10, 3.0), (20, 4.0))]),
    "bb_revert": (BBRevert, "Ortalamaya dönüş: Bollinger + EMA200",
                  [{"tf": tf, "k": k, "atr_stop": a} for tf in (5, 15) for k in (2.0, 2.5) for a in (1.5, 2.5)]),
    "donchian": (Donchian, "Kanal kırılımı: Donchian",
                 [{"tf": tf, "entry": e, "exit": x} for tf in (5, 15, 60) for e, x in ((20, 10), (55, 20))]),
    "orb": (ORB, "Seans: ABD açılış aralığı kırılımı",
            [{"orb_min": m, "rr": r, "stop": s} for m in (15, 30, 60) for r in (1.0, 2.0, 3.0) for s in ("opp", "mid")]),
    "gitgel_v2": (GitgelV2, "Dar aralık kırılımı: gitgel v2",
                  [{"window": w, "rr": r} for w in (30, 60, 120) for r in (2.0, 3.0, 4.0)]),
}
DIRECTIONS = ("both", "long", "short")
HOURS = ("all", "us", "off")
RISKS: list[tuple[str, float | None, float | None]] = [
    ("fixed", 1, 1), ("fixed", 1, 3), ("fixed", 1, 5), ("fixed", 0.25, 10), ("fixed", 1, 10),
    ("half_kelly", None, None), ("martingale", 0.1, 3), ("martingale", 0.1, 10),
]
MAX_DD = 35.0

_DATA: dict[str, list[Candle]] = {}      # dataset -> 1m candles (fork ile işçilere geçer)
_BARS: dict[tuple[str, int], list[Candle]] = {}


def risk_label(r: tuple[str, float | None, float | None], kelly: float | None = None) -> str:
    kind, a, lev = r
    if kind == "fixed":
        return f"sabit {a:g}x{lev:g}"
    if kind == "half_kelly":
        return f"yarım Kelly ({kelly:g}x)" if kelly is not None else "yarım Kelly"
    return f"martingale 0.1x{lev:g} (x2, 4 adım)"


def kelly_exposure(trades: list[dict[str, Any]]) -> float:
    """Half-Kelly exposure from 1x trades: f* ~ mean(r)/var(r), halved, clamped to [0, 20]."""
    r = [t["roi_pct"] / 100 for t in trades]
    if len(r) < 5:
        return 0.0
    var = statistics.pvariance(r)
    if var <= 0:
        return 0.0
    return round(max(0.0, min(20.0, statistics.mean(r) / var / 2)), 2)


def make_sim(r, direction, hours, trade_from, kelly=None) -> Sim | None:
    kind, a, lev = r
    base = dict(direction=direction, hours=hours, trade_from=trade_from)
    if kind == "fixed":
        return Sim(alloc=a, leverage=lev, **base)
    if kind == "martingale":
        return Sim(alloc=a, leverage=lev, sizing="martingale", **base)
    if not kelly or kelly < 0.05:
        return None                      # Kelly "işlem yapma" diyor
    return Sim(alloc=min(1.0, kelly), leverage=max(1.0, kelly), **base)


def window_stats(eng: Engine, start: int) -> dict[str, Any]:
    eq = [v for t, v in eng.curve if t >= start]
    tr = [x for x in eng.trades if x["entry_time"] >= start]
    peak, mdd = (eq[0] if eq else eng.s.capital), 0.0
    for v in eq:
        peak = max(peak, v)
        mdd = max(mdd, (peak - v) / peak * 100 if peak > 0 else 100.0)
    final = eq[-1] if eq else eng.s.capital
    wins = sum(1 for x in tr if x["pnl"] > 0)
    return {"final": round(final, 2), "return_pct": round((final / eng.s.capital - 1) * 100, 2),
            "max_dd_pct": round(mdd, 2), "trades": len(tr),
            "win_rate_pct": round(wins / len(tr) * 100, 1) if tr else None,
            "liquidations": sum(1 for x in tr if x["reason"] == "liq"),
            "open_at_end": eng.pos is not None}


def _bars(ds: str, tf: int) -> list[Candle]:
    key = (ds, tf)
    if key not in _BARS:
        _BARS[key] = resample(_DATA[ds], tf)
    return _BARS[key]


def run_one(fam: str, params: dict[str, Any], ds: str, sim: Sim, keep: bool = False):
    cls = FAMILIES[fam][0]
    st = cls(**params)
    bars = _bars(ds, st.tf)
    st.prepare(bars)
    eng = Engine(bars, sim).run(st.decide)
    return eng if keep else window_stats(eng, sim.trade_from)


def _job(args) -> list[dict[str, Any]]:
    """All direction x hours x risk combos for one (family, params) on one dataset."""
    fam, params, ds, start, kellys = args
    cls = FAMILIES[fam][0]
    st = cls(**params)
    bars = _bars(ds, st.tf)
    st.prepare(bars)
    out = []
    hours_list = ("all",) if fam == "orb" else HOURS
    for d in DIRECTIONS:
        for h in hours_list:
            key = f"{fam}|{json.dumps(params, sort_keys=True)}|{d}|{h}"
            kelly = kellys.get(key) if kellys is not None else None
            base_trades = None
            for r in RISKS:
                if r[0] == "half_kelly" and kellys is None:
                    kelly = kelly_exposure(base_trades or [])
                sim = make_sim(r, d, h, start, kelly)
                if sim is None:
                    res = {"final": 1000.0, "return_pct": 0.0, "max_dd_pct": 0.0, "trades": 0,
                           "win_rate_pct": None, "liquidations": 0, "open_at_end": False}
                else:
                    st.reset()
                    eng = Engine(bars, sim).run(st.decide)
                    res = window_stats(eng, start)
                    if r == ("fixed", 1, 1):
                        base_trades = [x for x in eng.trades if x["entry_time"] >= start]
                out.append({"family": fam, "params": params, "direction": d, "hours": h, "risk": list(r),
                            "kelly": kelly if r[0] == "half_kelly" else None, "key": key, **res})
    return out


def sweep(ds: str, start: int, kellys: dict[str, float] | None, procs: int) -> list[dict[str, Any]]:
    jobs = [(fam, p, ds, start, kellys) for fam, (_, _, grid) in FAMILIES.items() for p in grid]
    with Pool(procs) as pool:
        rows = [r for chunk in pool.imap_unordered(_job, jobs) for r in chunk]
    return rows


def pick(rows: list[dict[str, Any]], fam: str) -> dict[str, Any]:
    min_tr = 5 if fam == "orb" else 10
    cand = [r for r in rows if r["family"] == fam and r["trades"] >= min_tr]
    ok = [r for r in cand if r["max_dd_pct"] <= MAX_DD]
    pool = ok or cand or [r for r in rows if r["family"] == fam]
    return max(pool, key=lambda r: (r["final"], -r["max_dd_pct"]))


def describe(r: dict[str, Any]) -> str:
    p = ",".join(f"{k}={v}" for k, v in r["params"].items())
    yon = {"both": "long+short", "long": "yalnız long", "short": "yalnız short"}[r["direction"]]
    saat = {"all": "tüm saatler", "us": "ABD seansı", "off": "seans dışı"}[r["hours"]]
    return f"{p}; {yon}; {saat}; {risk_label(tuple(r['risk']), r.get('kelly'))}"


def main(argv: list[str] | None = None) -> int:
    from .market import normalize_symbol

    ap = argparse.ArgumentParser(prog="lab", description="Strateji taraması + ileriye dönük test")
    ap.add_argument("symbol", nargs="?", default="SOXLB")
    ap.add_argument("--market", default="spot")
    ap.add_argument("--test-days", type=float, default=2)
    ap.add_argument("--train-days", type=float, default=28)
    ap.add_argument("--warmup-days", type=float, default=10)
    ap.add_argument("--procs", type=int, default=os.cpu_count() or 2)
    ap.add_argument("--data-dir", default="backtest/data")
    ap.add_argument("--out", default="backtest/results")
    a = ap.parse_args(argv)

    sym = normalize_symbol(a.symbol)
    c1m = download_candles(sym, "1m", a.market, os.path.join(a.data_dir, f"{sym}_1m_{a.market}.csv.gz"))
    end = c1m[-1][0] + MINUTE
    test_start = end - int(a.test_days * DAY)
    train_start = test_start - int(a.train_days * DAY)
    warm = int(a.warmup_days * DAY)
    _DATA["train"] = [x for x in c1m if train_start - warm <= x[0] < test_start]
    _DATA["test"] = [x for x in c1m if x[0] >= test_start - warm]
    outdir = os.path.join(a.out, sym, "lab")
    os.makedirs(outdir, exist_ok=True)

    print(f"eğitim {_fmt(train_start)} -> {_fmt(test_start)}, test {_fmt(test_start)} -> {_fmt(c1m[-1][0])}",
          file=sys.stderr)
    train = sweep("train", train_start, None, a.procs)
    kellys = {r["key"]: r["kelly"] for r in train if r["risk"][0] == "half_kelly"}
    print(f"eğitimde {len(train)} kombinasyon denendi", file=sys.stderr)
    test_all = sweep("test", test_start, kellys, a.procs)

    def find(rows, r):
        return next(x for x in rows if x["key"] == r["key"] and x["risk"] == r["risk"])

    chosen = []
    curves = {}
    for fam, (cls, ftitle, _) in FAMILIES.items():
        tr = pick(train, fam)
        te = find(test_all, tr)
        hind = max((x for x in test_all if x["family"] == fam), key=lambda x: x["final"])
        sim = make_sim(tuple(tr["risk"]), tr["direction"], tr["hours"], test_start, tr.get("kelly"))
        trades = []
        if sim is not None:
            eng = run_one(fam, tr["params"], "test", sim, keep=True)
            trades = [x for x in eng.trades if x["entry_time"] >= test_start]
            curves[fam] = [(t, v) for t, v in eng.curve if t >= test_start]
            if eng.pos is not None:
                p = eng.pos
                trades.append({"side": p.side, "entry_time": p.open_t, "entry": round(p.entry, 6),
                               "exit_time": None, "exit": None, "reason": "açık",
                               "pnl": round(curves[fam][-1][1] - eng.cash, 4), "roi_pct": None, "bars": None,
                               "equity_after": round(curves[fam][-1][1], 4)})
        with open(os.path.join(outdir, f"test_trades_{fam}.csv"), "w", newline="") as fh:
            w = csv.writer(fh)
            cols = ["side", "entry_time", "entry", "exit_time", "exit", "reason", "pnl", "roi_pct", "equity_after"]
            w.writerow(cols)
            for x in trades:
                w.writerow([_fmt(x[k]) if k.endswith("_time") else x[k] for k in cols])
        chosen.append({"family": fam, "title": ftitle, "desc": cls.desc, "setup": describe(tr), "train": tr,
                       "test": te, "test_trades": trades, "hindsight": hind, "hindsight_setup": describe(hind)})

    with open(os.path.join(outdir, "train_all.csv"), "w", newline="") as fh:
        w = csv.writer(fh)
        cols = ["family", "params", "direction", "hours", "risk", "kelly", "final", "return_pct", "max_dd_pct",
                "trades", "win_rate_pct", "liquidations"]
        w.writerow(cols)
        for r in sorted(train, key=lambda r: -r["final"]):
            w.writerow([json.dumps(r[k], ensure_ascii=False) if k in ("params", "risk") else r[k] for k in cols])
    meta = {"symbol": sym, "train_from": _fmt(train_start), "test_from": _fmt(test_start), "test_to": _fmt(c1m[-1][0]),
            "combinations": len(train), "max_dd_rule": MAX_DD,
            "test_price_change_pct": round((c1m[-1][4] / _DATA["test"][next(
                i for i, x in enumerate(_DATA["test"]) if x[0] >= test_start)][1] - 1) * 100, 2)}
    with open(os.path.join(outdir, "results.json"), "w") as fh:
        json.dump({"meta": meta, "chosen": chosen}, fh, ensure_ascii=False, indent=1, default=str)
    test_1m = [x for x in c1m if x[0] >= test_start]
    if curves:
        with open(os.path.join(outdir, "test_equity.png"), "wb") as fh:
            fh.write(render_curves(test_1m, curves, f"{sym} SON {a.test_days:g} GUN TEST  BASLANGIC 1000 USD"))
    write_report(outdir, meta, chosen, a)
    for c in chosen:
        print(f"{c['family']:11s} eğitim {c['train']['return_pct']:>8}%  test {c['test']['return_pct']:>7}% "
              f"({c['test']['trades']} işlem)  | {c['setup']}")
    return 0


def write_report(outdir: str, meta: dict[str, Any], chosen: list[dict[str, Any]], a) -> None:
    L = [f"# {meta['symbol']} strateji laboratuvarı: son {a.test_days:g} gün testi", "",
         f"- Eğitim (seçim): {meta['train_from']} -> {meta['test_from']} ({a.train_days:g} gün), "
         f"{meta['combinations']} kombinasyon",
         f"- Test (görülmemiş): {meta['test_from']} -> {meta['test_to']} (UTC+3); fiyat değişimi "
         f"%{meta['test_price_change_pct']}",
         f"- Seçim kuralı: eğitimde en az 10 işlem (ORB 5) ve en fazla %{meta['max_dd_rule']:g} düşüşle en yüksek son "
         "anapara.",
         "- Denenen boyutlar: strateji parametreleri x yön (long+short / long / short) x saat (tümü / ABD seansı / "
         "seans dışı) x risk (sabit 1x, 3x, 5x, 1/4 x10, 10x, yarım Kelly, martingale 0.1x3, 0.1x10).",
         "- Maliyet: taker %0.05 + kayma %0.02 her yön, TP %0.02. Funding yok. Spot fiyat kullanıldı.", "",
         "## Seçilen 5 strateji ve test sonucu (1000 $)", "",
         "| Aile | Seçilen kurulum | Eğitim getiri % | Eğitim max DD % | Test son $ | Test getiri % | Test işlem | "
         "Test max DD % |", "|---|---|---:|---:|---:|---:|---:|---:|"]
    for c in chosen:
        tr, te = c["train"], c["test"]
        L.append(f"| {c['title']} | {c['setup']} | {tr['return_pct']} | {tr['max_dd_pct']} | {te['final']:.2f} | "
                 f"{te['return_pct']} | {te['trades']} | {te['max_dd_pct']} |")
    L += ["", "## Geriye bakarak en iyisi (yalnız karşılaştırma, gerçekte seçilemez)", "",
          "| Aile | Testte en iyi kurulum | Test getiri % |", "|---|---|---:|"]
    for c in chosen:
        L.append(f"| {c['title']} | {c['hindsight_setup']} | {c['hindsight']['return_pct']} |")
    L += ["", "## Test işlemleri", ""]
    for c in chosen:
        L.append(f"### {c['title']}")
        if not c["test_trades"]:
            L.append("- işlem yok")
        for x in c["test_trades"]:
            L.append(f"- {x['side']} {_fmt(x['entry_time'])} @ {x['entry']} -> "
                     f"{_fmt(x['exit_time']) if x['exit_time'] else 'açık'} @ {x['exit']} ({x['reason']}), "
                     f"PnL {x['pnl']} $, anapara {x['equity_after']} $")
        L.append("")
    L += ["## Aile tanımları", ""] + [f"- **{c['title']}**: {c['desc']}" for c in chosen]
    L += ["", "2 günlük test çok kısa bir örnektir; sonuçlar şansa çok açıktır. Yatırım tavsiyesi değildir."]
    with open(os.path.join(outdir, "REPORT.md"), "w") as fh:
        fh.write("\n".join(L) + "\n")


if __name__ == "__main__":
    sys.exit(main())
