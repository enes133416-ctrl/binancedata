"""Run the SOXL/SOXS off-hours backtests.

    python3 -m backtest.run                  # last 2 days, earlier data = warm-up only
    python3 -m backtest.run --fetch          # download fresh data first (--data-days, default 30)
    python3 -m backtest.run --data-days 120 --split   # train / validation / test table
    python3 -m backtest.run --trades         # list every trade

Strategies: baseline (the original method) and final (the improved one).
"""

from __future__ import annotations

import argparse
import csv
import os
import time

from .engine import Config, run
from .fetch import fetch_klines, save_csv
from .research import DATA, SYMBOLS, load, split
from .sessions import et, session
from .strategies import FINAL, baseline, improved

STRATS = {"baseline": lambda: baseline(), "final": lambda: improved(FINAL)}


def _line(name: str, st: dict) -> str:
    return (f"  {name:9s} {st['symbol']:9s} trades={st['trades']:3d} win={st['win_rate']:5.1f}% "
            f"net={st['net_pnl']:+8.2f}$ ({st['return_pct']:+7.2f}%) fees={st['fees']:6.2f}$ "
            f"PF={st['profit_factor']} maxDD={st['max_drawdown_pct']:.1f}% final={st['final_equity']:.2f}$")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--days", type=int, default=2, help="days to trade (the last N days)")
    ap.add_argument("--data-days", type=int, default=30, help="data file to load (30 or 120)")
    ap.add_argument("--fetch", action="store_true", help="download --data-days of candles first")
    ap.add_argument("--split", action="store_true", help="report train / validation / test separately")
    ap.add_argument("--trades", action="store_true", help="print every trade")
    ap.add_argument("--equity", type=float, default=100.0)
    ap.add_argument("--taker", type=float, default=0.0005)
    ap.add_argument("--maker", type=float, default=0.0002)
    ap.add_argument("--slippage", type=float, default=0.0002)
    ap.add_argument("--csv", default="", help="write all trades to this CSV")
    a = ap.parse_args()

    missing = any(not os.path.exists(os.path.join(DATA, f"{s}_1m_{a.data_days}d.csv")) for s in SYMBOLS)
    if a.fetch or missing:
        end = int(time.time() * 1000) // 60_000 * 60_000
        for s in SYMBOLS:
            rows = fetch_klines(s, end - a.data_days * 86_400_000, end)
            save_csv(rows, os.path.join(DATA, f"{s}_1m_{a.data_days}d.csv"))
            print(f"{s}: {len(rows)} candles")

    cfg = Config(maker_fee=a.maker, taker_fee=a.taker, slippage=a.slippage)
    data = load(a.data_days)
    n = len(data[SYMBOLS[0]])
    if a.split:
        parts = split(n, test_bars=a.days * 1440)
    else:
        parts = {f"last {a.days}d": (n - a.days * 1440, n)}
    all_trades = []
    for part, (start, end) in parts.items():
        first = data[SYMBOLS[0]]
        print(f"\n[{part}] {et(first[start]['t']):%Y-%m-%d %H:%M} -> {et(first[end - 1]['t']):%Y-%m-%d %H:%M} ET, "
              f"{end - start} x 1m candles, start {a.equity:.0f}$ per symbol")
        for name, make in STRATS.items():
            for s in SYMBOLS:
                res = run(s, data[s], make(), equity=a.equity, cfg=cfg, start=start, end=end)
                print(_line(name, res.stats()))
                for t in res.trades:
                    all_trades.append((part, name, t))
                    if a.trades:
                        print(f"      {et(t.entry_t):%a %m-%d %H:%M} ET [{session(t.entry_t)}] {t.side:5s} "
                              f"{t.entry:.2f} -> {t.exit:.2f} {t.reason:12s} pnl={t.pnl:+.2f} eq={t.equity_after:.2f}")
    if a.csv:
        with open(a.csv, "w", newline="") as fh:
            w = csv.writer(fh)
            w.writerow(["part", "strategy", "symbol", "side", "tag", "entry_time_et", "exit_time_et", "session",
                        "entry", "exit", "qty", "fees", "pnl", "reason", "equity_after"])
            for part, name, t in all_trades:
                w.writerow([part, name, t.symbol, t.side, t.tag, f"{et(t.entry_t):%Y-%m-%d %H:%M}",
                            f"{et(t.exit_t):%Y-%m-%d %H:%M}", session(t.entry_t), round(t.entry, 4),
                            round(t.exit, 4), round(t.qty, 4), round(t.fees, 4), round(t.pnl, 4), t.reason,
                            round(t.equity_after, 2)])
        print(f"\ntrades -> {a.csv}")


if __name__ == "__main__":
    main()
