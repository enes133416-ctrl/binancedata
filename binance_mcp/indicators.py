"""Pure-Python technical indicators (no numpy needed)."""

from __future__ import annotations

from typing import Sequence


def sma(values: Sequence[float], period: int) -> list[float | None]:
    out: list[float | None] = [None] * len(values)
    if period <= 0:
        return out
    s = 0.0
    for i, v in enumerate(values):
        s += v
        if i >= period:
            s -= values[i - period]
        if i >= period - 1:
            out[i] = s / period
    return out


def ema(values: Sequence[float], period: int) -> list[float | None]:
    out: list[float | None] = [None] * len(values)
    if len(values) < period or period <= 0:
        return out
    k = 2 / (period + 1)
    prev = sum(values[:period]) / period
    out[period - 1] = prev
    for i in range(period, len(values)):
        prev = values[i] * k + prev * (1 - k)
        out[i] = prev
    return out


def rsi(closes: Sequence[float], period: int = 14) -> list[float | None]:
    """Wilder's RSI."""
    out: list[float | None] = [None] * len(closes)
    if len(closes) <= period:
        return out
    gains = losses = 0.0
    for i in range(1, period + 1):
        d = closes[i] - closes[i - 1]
        gains += max(d, 0)
        losses += max(-d, 0)
    avg_g, avg_l = gains / period, losses / period

    def _val(g: float, l: float) -> float:
        if l == 0:
            return 100.0 if g > 0 else 50.0
        return 100 - 100 / (1 + g / l)

    out[period] = _val(avg_g, avg_l)
    for i in range(period + 1, len(closes)):
        d = closes[i] - closes[i - 1]
        avg_g = (avg_g * (period - 1) + max(d, 0)) / period
        avg_l = (avg_l * (period - 1) + max(-d, 0)) / period
        out[i] = _val(avg_g, avg_l)
    return out


def macd(closes: Sequence[float], fast: int = 12, slow: int = 26, signal: int = 9):
    ef, es = ema(closes, fast), ema(closes, slow)
    line: list[float | None] = [
        (f - s) if f is not None and s is not None else None for f, s in zip(ef, es)
    ]
    valid = [v for v in line if v is not None]
    sig_valid = ema(valid, signal)
    sig: list[float | None] = [None] * (len(line) - len(valid)) + sig_valid
    hist = [(m - s) if m is not None and s is not None else None for m, s in zip(line, sig)]
    return line, sig, hist


def bollinger(closes: Sequence[float], period: int = 20, mult: float = 2.0):
    mid = sma(closes, period)
    upper: list[float | None] = [None] * len(closes)
    lower: list[float | None] = [None] * len(closes)
    for i in range(period - 1, len(closes)):
        window = closes[i - period + 1 : i + 1]
        m = mid[i]
        assert m is not None
        sd = (sum((x - m) ** 2 for x in window) / period) ** 0.5
        upper[i], lower[i] = m + mult * sd, m - mult * sd
    return upper, mid, lower


def atr(highs: Sequence[float], lows: Sequence[float], closes: Sequence[float], period: int = 14):
    n = len(closes)
    out: list[float | None] = [None] * n
    if n <= period:
        return out
    trs = [highs[0] - lows[0]]
    for i in range(1, n):
        trs.append(max(highs[i] - lows[i], abs(highs[i] - closes[i - 1]), abs(lows[i] - closes[i - 1])))
    prev = sum(trs[1 : period + 1]) / period
    out[period] = prev
    for i in range(period + 1, n):
        prev = (prev * (period - 1) + trs[i]) / period
        out[i] = prev
    return out


def stoch_rsi(closes: Sequence[float], period: int = 14, k: int = 3, d: int = 3):
    r = rsi(closes, period)
    raw: list[float | None] = [None] * len(closes)
    for i in range(len(closes)):
        window = [x for x in r[max(0, i - period + 1) : i + 1] if x is not None]
        if r[i] is None or len(window) < period:
            continue
        lo, hi = min(window), max(window)
        raw[i] = 0.0 if hi == lo else (r[i] - lo) / (hi - lo) * 100  # type: ignore[operator]
    valid_start = next((i for i, v in enumerate(raw) if v is not None), len(raw))
    kv = [None] * valid_start + sma([v for v in raw[valid_start:]], k)  # type: ignore[arg-type]
    k_start = next((i for i, v in enumerate(kv) if v is not None), len(kv))
    dv = [None] * k_start + sma([v for v in kv[k_start:]], d)  # type: ignore[arg-type]
    return kv, dv


def vwap(highs, lows, closes, volumes) -> float | None:
    tot_v = sum(volumes)
    if not tot_v:
        return None
    return sum((h + l + c) / 3 * v for h, l, c, v in zip(highs, lows, closes, volumes)) / tot_v


def last(series: Sequence[float | None]) -> float | None:
    for v in reversed(series):
        if v is not None:
            return v
    return None
