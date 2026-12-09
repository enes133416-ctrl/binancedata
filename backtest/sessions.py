"""US equity session calendar (NYSE regular trading hours, ET with DST)."""

from __future__ import annotations

from datetime import date, datetime
from functools import lru_cache
from zoneinfo import ZoneInfo

ET = ZoneInfo("America/New_York")

NYSE_HOLIDAYS = {
    date(2026, 1, 1), date(2026, 1, 19), date(2026, 2, 16), date(2026, 4, 3), date(2026, 5, 25),
    date(2026, 6, 19), date(2026, 7, 3), date(2026, 9, 7), date(2026, 11, 26), date(2026, 12, 25),
    date(2027, 1, 1), date(2027, 1, 18), date(2027, 2, 15), date(2027, 3, 26), date(2027, 5, 31),
    date(2027, 6, 18), date(2027, 7, 5), date(2027, 9, 6), date(2027, 11, 25), date(2027, 12, 24),
}
EARLY_CLOSE = {date(2026, 11, 27): 13 * 60, date(2026, 12, 24): 13 * 60, date(2027, 11, 26): 13 * 60}


def et(t_ms: int) -> datetime:
    return datetime.fromtimestamp(t_ms / 1000, ET)


@lru_cache(maxsize=None)
def _minute_info(t_min: int) -> tuple[str, int, int]:
    dt = et(t_min * 60_000)
    return session_name(dt), dt.weekday(), dt.hour * 60 + dt.minute


def session_name(dt: datetime) -> str:
    """'rth', 'pre' (04:00-09:30), 'post' (16:00-20:00), 'overnight' or 'weekend'."""
    d = dt.date()
    m = dt.hour * 60 + dt.minute
    if dt.weekday() >= 5 or d in NYSE_HOLIDAYS:
        return "weekend"
    close = EARLY_CLOSE.get(d, 16 * 60)
    if 570 <= m < close:
        return "rth"
    if 240 <= m < 570:
        return "pre"
    if close <= m < 20 * 60:
        return "post"
    return "overnight"


def session(t_ms: int) -> str:
    return _minute_info(t_ms // 60_000)[0]


def et_minute(t_ms: int) -> int:
    return _minute_info(t_ms // 60_000)[2]


def us_market_closed(t_ms: int) -> bool:
    return session(t_ms) != "rth"
