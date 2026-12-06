"""Candlestick chart renderer that writes PNG with the standard library only.

Draws candles, a volume panel, optional EMA lines, a price axis, time labels
and a title using a tiny built-in bitmap font. No matplotlib needed.
"""

from __future__ import annotations

import struct
import zlib
from typing import Sequence

# 5x7 bitmap font, one int per row, MSB = leftmost pixel.
_FONT = {
    "0": (0x0E, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0E), "1": (0x04, 0x0C, 0x04, 0x04, 0x04, 0x04, 0x0E),
    "2": (0x0E, 0x11, 0x01, 0x02, 0x04, 0x08, 0x1F), "3": (0x1F, 0x02, 0x04, 0x02, 0x01, 0x11, 0x0E),
    "4": (0x02, 0x06, 0x0A, 0x12, 0x1F, 0x02, 0x02), "5": (0x1F, 0x10, 0x1E, 0x01, 0x01, 0x11, 0x0E),
    "6": (0x06, 0x08, 0x10, 0x1E, 0x11, 0x11, 0x0E), "7": (0x1F, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08),
    "8": (0x0E, 0x11, 0x11, 0x0E, 0x11, 0x11, 0x0E), "9": (0x0E, 0x11, 0x11, 0x0F, 0x01, 0x02, 0x0C),
    ".": (0, 0, 0, 0, 0, 0x0C, 0x0C), "-": (0, 0, 0, 0x1F, 0, 0, 0), ":": (0, 0x0C, 0x0C, 0, 0x0C, 0x0C, 0),
    "%": (0x18, 0x19, 0x02, 0x04, 0x08, 0x13, 0x03), "/": (0, 0x01, 0x02, 0x04, 0x08, 0x10, 0),
    " ": (0,) * 7, "+": (0, 0x04, 0x04, 0x1F, 0x04, 0x04, 0), "(": (0x02, 0x04, 0x08, 0x08, 0x08, 0x04, 0x02),
    ")": (0x08, 0x04, 0x02, 0x02, 0x02, 0x04, 0x08), "_": (0, 0, 0, 0, 0, 0, 0x1F), ",": (0, 0, 0, 0, 0x0C, 0x04, 0x08),
    "=": (0, 0, 0x1F, 0, 0x1F, 0, 0),
    "A": (0x0E, 0x11, 0x11, 0x1F, 0x11, 0x11, 0x11), "B": (0x1E, 0x11, 0x11, 0x1E, 0x11, 0x11, 0x1E),
    "C": (0x0E, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0E), "D": (0x1E, 0x11, 0x11, 0x11, 0x11, 0x11, 0x1E),
    "E": (0x1F, 0x10, 0x10, 0x1E, 0x10, 0x10, 0x1F), "F": (0x1F, 0x10, 0x10, 0x1E, 0x10, 0x10, 0x10),
    "G": (0x0E, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0F), "H": (0x11, 0x11, 0x11, 0x1F, 0x11, 0x11, 0x11),
    "I": (0x0E, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0E), "J": (0x07, 0x02, 0x02, 0x02, 0x02, 0x12, 0x0C),
    "K": (0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11), "L": (0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1F),
    "M": (0x11, 0x1B, 0x15, 0x15, 0x11, 0x11, 0x11), "N": (0x11, 0x11, 0x19, 0x15, 0x13, 0x11, 0x11),
    "O": (0x0E, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0E), "P": (0x1E, 0x11, 0x11, 0x1E, 0x10, 0x10, 0x10),
    "Q": (0x0E, 0x11, 0x11, 0x11, 0x15, 0x12, 0x0D), "R": (0x1E, 0x11, 0x11, 0x1E, 0x14, 0x12, 0x11),
    "S": (0x0F, 0x10, 0x10, 0x0E, 0x01, 0x01, 0x1E), "T": (0x1F, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04),
    "U": (0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0E), "V": (0x11, 0x11, 0x11, 0x11, 0x11, 0x0A, 0x04),
    "W": (0x11, 0x11, 0x11, 0x15, 0x15, 0x15, 0x0A), "X": (0x11, 0x11, 0x0A, 0x04, 0x0A, 0x11, 0x11),
    "Y": (0x11, 0x11, 0x11, 0x0A, 0x04, 0x04, 0x04), "Z": (0x1F, 0x01, 0x02, 0x04, 0x08, 0x10, 0x1F),
    # a few lowercase letters so that 1m (minute) and 1M (month) differ
    "m": (0, 0, 0x1A, 0x15, 0x15, 0x11, 0x11), "h": (0x10, 0x10, 0x16, 0x19, 0x11, 0x11, 0x11),
    "d": (0x01, 0x01, 0x0D, 0x13, 0x11, 0x11, 0x0F), "w": (0, 0, 0x11, 0x11, 0x15, 0x15, 0x0A),
    "s": (0, 0, 0x0E, 0x10, 0x0E, 0x01, 0x1E),
}

BG = (19, 23, 34)
GRID = (38, 43, 56)
AXIS_TEXT = (170, 176, 190)
TITLE = (230, 232, 238)
UP = (38, 166, 154)
DOWN = (239, 83, 80)
UP_VOL = (24, 92, 88)
DOWN_VOL = (122, 48, 50)
LAST_LINE = (90, 120, 200)
LINE_COLORS = [(255, 167, 38), (66, 165, 245), (171, 71, 188), (236, 64, 122)]


class Canvas:
    def __init__(self, w: int, h: int, bg=BG):
        self.w, self.h = w, h
        self.buf = bytearray(bytes(bg) * (w * h))

    def rect(self, x0: int, y0: int, x1: int, y1: int, color) -> None:
        x0, x1 = max(0, min(x0, x1)), min(self.w - 1, max(x0, x1))
        y0, y1 = max(0, min(y0, y1)), min(self.h - 1, max(y0, y1))
        if x1 < x0 or y1 < y0:
            return
        row = bytes(color) * (x1 - x0 + 1)
        for y in range(y0, y1 + 1):
            off = (y * self.w + x0) * 3
            self.buf[off : off + len(row)] = row

    def px(self, x: int, y: int, color) -> None:
        if 0 <= x < self.w and 0 <= y < self.h:
            off = (y * self.w + x) * 3
            self.buf[off : off + 3] = bytes(color)

    def line(self, x0: int, y0: int, x1: int, y1: int, color, thick: int = 1) -> None:
        dx, dy = abs(x1 - x0), -abs(y1 - y0)
        sx, sy = (1 if x0 < x1 else -1), (1 if y0 < y1 else -1)
        err = dx + dy
        while True:
            for t in range(thick):
                self.px(x0, y0 + t, color)
            if x0 == x1 and y0 == y1:
                break
            e2 = 2 * err
            if e2 >= dy:
                err += dy
                x0 += sx
            if e2 <= dx:
                err += dx
                y0 += sy

    def dashed_hline(self, x0: int, x1: int, y: int, color, dash: int = 4) -> None:
        for x in range(x0, x1, dash * 2):
            self.rect(x, y, min(x + dash - 1, x1), y, color)

    def text(self, x: int, y: int, s: str, color, scale: int = 2) -> int:
        for ch in s:
            glyph = _FONT.get(ch) or _FONT.get(ch.upper()) or _FONT[" "]
            for r, bits in enumerate(glyph):
                for c in range(5):
                    if bits & (0x10 >> c):
                        self.rect(x + c * scale, y + r * scale, x + c * scale + scale - 1, y + r * scale + scale - 1, color)
            x += 6 * scale
        return x

    @staticmethod
    def text_width(s: str, scale: int = 2) -> int:
        return len(s) * 6 * scale

    def png(self) -> bytes:
        raw = bytearray()
        stride = self.w * 3
        for y in range(self.h):
            raw.append(0)
            raw += self.buf[y * stride : (y + 1) * stride]

        def chunk(tag: bytes, data: bytes) -> bytes:
            return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

        ihdr = struct.pack(">IIBBBBB", self.w, self.h, 8, 2, 0, 0, 0)
        return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(bytes(raw), 6)) + chunk(b"IEND", b"")


def _fmt_price(v: float, span: float) -> str:
    if span <= 0:
        span = abs(v) or 1
    import math

    decimals = max(0, min(8, 2 - int(math.floor(math.log10(span / 5)))))
    return f"{v:,.{decimals}f}"


def _nice_step(span: float, target: int = 8) -> float:
    import math

    raw = span / target
    mag = 10 ** math.floor(math.log10(raw)) if raw > 0 else 1
    for m in (1, 2, 2.5, 5, 10):
        if raw <= m * mag:
            return m * mag
    return 10 * mag


def render_candles(
    times: Sequence[str],
    opens: Sequence[float],
    highs: Sequence[float],
    lows: Sequence[float],
    closes: Sequence[float],
    volumes: Sequence[float],
    title: str = "",
    overlays: dict[str, Sequence[float | None]] | None = None,
    width: int = 1280,
    height: int = 720,
) -> bytes:
    n = len(closes)
    cv = Canvas(width, height)
    left, right, top, bottom = 12, 120, 44, 36
    plot_w = width - left - right
    usable_h = height - top - bottom
    price_h = int(usable_h * 0.76)
    vol_top = top + price_h + 10
    vol_h = usable_h - price_h - 10

    overlays = overlays or {}
    lo_vals = list(lows) + [v for s in overlays.values() for v in s if v is not None]
    hi_vals = list(highs) + [v for s in overlays.values() for v in s if v is not None]
    pmin, pmax = min(lo_vals), max(hi_vals)
    pad = (pmax - pmin) * 0.04 or abs(pmax) * 0.01 or 1
    pmin, pmax = pmin - pad, pmax + pad
    span = pmax - pmin

    def y_of(p: float) -> int:
        return top + int((pmax - p) / span * (price_h - 1))

    # grid + price labels
    step = _nice_step(span)
    import math

    g = math.ceil(pmin / step) * step
    while g <= pmax:
        y = y_of(g)
        cv.rect(left, y, left + plot_w, y, GRID)
        cv.text(left + plot_w + 8, y - 7, _fmt_price(g, span), AXIS_TEXT)
        g += step

    slot = plot_w / max(n, 1)
    body_w = max(1, int(slot * 0.7))

    def x_of(i: int) -> int:
        return left + int(slot * i + slot / 2)

    # vertical grid + time labels
    label_every = max(1, int(n / max(1, plot_w // 190)))
    last_right = -1
    for i in range(label_every // 2, n, label_every):
        x = x_of(i)
        cv.rect(x, top, x, top + price_h, GRID)
        cv.rect(x, vol_top, x, vol_top + vol_h, GRID)
        lab = times[i][5:] if len(times[i]) > 10 else times[i]
        tx = min(max(left, x - cv.text_width(lab) // 2), left + plot_w - cv.text_width(lab))
        if tx > last_right + 12:
            last_right = cv.text(tx, height - bottom + 12, lab, AXIS_TEXT)

    vmax = max(volumes) or 1
    for i in range(n):
        o, h, lo, c = opens[i], highs[i], lows[i], closes[i]
        col = UP if c >= o else DOWN
        x = x_of(i)
        cv.rect(x, y_of(h), x, y_of(lo), col)
        y0, y1 = y_of(max(o, c)), y_of(min(o, c))
        cv.rect(x - body_w // 2, y0, x - body_w // 2 + body_w - 1, max(y1, y0), col)
        vh = int(volumes[i] / vmax * (vol_h - 1))
        cv.rect(x - body_w // 2, vol_top + vol_h - vh, x - body_w // 2 + body_w - 1, vol_top + vol_h, UP_VOL if c >= o else DOWN_VOL)

    legend_x = left + 4
    for idx, (name, series) in enumerate(overlays.items()):
        color = LINE_COLORS[idx % len(LINE_COLORS)]
        prev = None
        for i, v in enumerate(series):
            if v is None:
                prev = None
                continue
            pt = (x_of(i), y_of(v))
            if prev:
                cv.line(prev[0], prev[1], pt[0], pt[1], color, thick=2)
            prev = pt
        cv.rect(legend_x, top + 8, legend_x + 14, top + 10, color)
        legend_x = cv.text(legend_x + 20, top + 3, name, color) + 16

    # last price marker
    last = closes[-1]
    y = y_of(last)
    col = UP if closes[-1] >= opens[-1] else DOWN
    cv.dashed_hline(left, left + plot_w, y, LAST_LINE)
    lab = _fmt_price(last, span / 100)
    cv.rect(left + plot_w + 2, y - 10, width - 2, y + 10, col)
    cv.text(left + plot_w + 8, y - 7, lab, (255, 255, 255))

    cv.text(left + 4, 12, title, TITLE)
    cv.rect(left, vol_top - 5, left + plot_w, vol_top - 5, GRID)
    cv.text(left + plot_w + 8, vol_top + 2, "VOL", AXIS_TEXT)
    return cv.png()
