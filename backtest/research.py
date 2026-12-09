"""Shared helpers: load the 120d data and split it into train / validation / test.

test       = the last 2 days (the window the user asked about), never used for tuning
validation = the ~38 days before that, used only to accept/reject a tuned setup
train      = everything earlier (~80 days), where parameters are chosen
"""

from __future__ import annotations

import os

from .engine import Config, run
from .fetch import load_csv

DATA = os.path.join(os.path.dirname(__file__), "data")
SYMBOLS = ["SOXLUSDT", "SOXSUSDT"]
TEST_BARS = 2 * 1440
VALID_BARS = 38 * 1440


def load(days: int = 120) -> dict[str, list[dict]]:
    out = {}
    for s in SYMBOLS:
        bars = load_csv(os.path.join(DATA, f"{s}_1m_{days}d.csv"))
        seen, uniq = set(), []
        for b in bars:
            if b["t"] not in seen:
                seen.add(b["t"])
                uniq.append(b)
        out[s] = uniq
    return out


def split(n: int, test_bars: int = TEST_BARS, valid_bars: int = VALID_BARS) -> dict[str, tuple[int, int]]:
    """(start, end) bar indices of each part. Each part is run on the full
    series so earlier bars serve as indicator warm-up (no look-ahead)."""
    return {
        "train": (0, n - test_bars - valid_bars),
        "valid": (n - test_bars - valid_bars, n - test_bars),
        "test": (n - test_bars, n),
    }


def twin(symbol: str) -> str:
    return "SOXSUSDT" if symbol == "SOXLUSDT" else "SOXLUSDT"


def evaluate(make_strategy, data: dict[str, list[dict]], part: str, cfg: Config | None = None):
    """make_strategy(symbol, twin_bars) -> strategy. Returns {symbol: stats}."""
    out = {}
    for s in SYMBOLS:
        bars = data[s]
        start, end = split(len(bars))[part]
        out[s] = run(s, bars, make_strategy(s, data[twin(s)]), cfg=cfg, start=start, end=end).stats()
    return out
