"""Ortak artımlı (nedensel) özellikler ve piyasa rejimi sınıflandırıcısı.

Her strateji kendi `Ozellik` nesnesini tutar ve her kapanmış mumda `update(bar)` çağırır.
Hiçbir değer gelecekteki muma bakmaz.
"""
from __future__ import annotations

import math
from collections import deque

from ..v2.motor import Bar, Hesap
from ..v2.stratejiler import Vol, TSMom


def ols_ou(xs: list[float]):
    """AR(1) → (μ, denge σ, yarı ömür) ya da None."""
    X, Y = xs[:-1], xs[1:]
    n = len(X)
    mx, my = sum(X) / n, sum(Y) / n
    sxx = sum((a - mx) ** 2 for a in X)
    if sxx <= 0:
        return None
    b = sum((a - mx) * (c - my) for a, c in zip(X, Y)) / sxx
    if not 0 < b < 1:
        return None
    a = my - b * mx
    se = math.sqrt(sum((c - (a + b * x0)) ** 2 for x0, c in zip(X, Y)) / (n - 2))
    return a / (1 - b), se / math.sqrt(1 - b * b), -math.log(2) / math.log(b)


class Ozellik:
    def __init__(self) -> None:
        self.v = Vol(120)        # ana 1 dk σ
        self.vs = Vol(15)        # kısa σ
        self.vl = Vol(480)       # uzun σ
        self.mom = TSMom()
        self.c: deque = deque(maxlen=241)
        self.h: deque = deque(maxlen=240)
        self.l: deque = deque(maxlen=240)
        self.lv: deque = deque(maxlen=240)
        self.fq: deque = deque(maxlen=15)
        self.F: deque = deque(maxlen=240)
        self.vw: deque = deque(maxlen=60)
        self.dev: deque = deque(maxlen=60)
        self.logc: deque = deque(maxlen=120)
        self.ema30 = None
        self.n = 0
        self.ready = False
        self.prev_zF = 0.0

    def update(self, b: Bar) -> None:
        self.n += 1
        for v in (self.v, self.vs, self.vl):
            v.update(b.c)
        self.mom.update(b.c)
        self.c.append(b.c)
        self.h.append(b.h)
        self.l.append(b.l)
        self.logc.append(math.log(b.c))
        self.ema30 = b.c if self.ema30 is None else self.ema30 + (2 / 31) * (b.c - self.ema30)
        # hacim z-skoru (mevcut mum, önceki 240 muma göre)
        lv = math.log1p(b.qv)
        hist = list(self.lv)
        self.lv.append(lv)
        if len(hist) >= 60:
            m = sum(hist) / len(hist)
            sd = math.sqrt(sum((x - m) ** 2 for x in hist) / len(hist)) or 1e-9
            self.vz = (lv - m) / sd
        else:
            self.vz = 0.0
        # taker akış dengesizliği z-skoru
        self.fq.append((b.tbq, b.qv))
        tq = sum(x[1] for x in self.fq)
        F = (2 * sum(x[0] for x in self.fq) - tq) / tq if tq > 0 else 0.0
        fh = list(self.F)
        self.F.append(F)
        self.prev_zF = getattr(self, "zF", 0.0)
        if len(fh) >= 60:
            m = sum(fh) / len(fh)
            sd = math.sqrt(sum((x - m) ** 2 for x in fh) / len(fh)) or 1e-9
            self.zF = (F - m) / sd
        else:
            self.zF = 0.0
        # 60 dk hacim ağırlıklı ortalama fiyat (VWAP) ve sapma bandı
        tp = (b.h + b.l + b.c) / 3
        self.vw.append((tp * b.v, b.v))
        sv = sum(x[1] for x in self.vw)
        self.vwap = sum(x[0] for x in self.vw) / sv if sv > 0 else b.c
        self.dev.append(b.c - self.vwap)
        self.vwap_sd = math.sqrt(sum(x * x for x in self.dev) / len(self.dev)) or 1e-9

        self.ready = self.v.ready and self.vl.n >= 240 and len(self.c) > 240 and len(hist) >= 239
        if not self.ready:
            return
        self.sig = self.v.sigma
        self.sig_h = self.sig * math.sqrt(60)
        self.S = self.mom.score(self.sig) or 0.0
        c = list(self.c)
        path = sum(abs(c[i] - c[i - 1]) for i in range(len(c) - 60, len(c)))
        self.er60 = abs(c[-1] - c[-61]) / path if path > 0 else 0.0
        self.r15 = math.log(c[-1] / c[-16])
        self.vol_ratio = self.vs.sigma / self.vl.sigma if self.vl.sigma > 0 else 1.0
        # rejim
        if self.vol_ratio > 2.0 and self.vz > 2.0:
            self.regime = "SOK"
        elif abs(self.S) > 1.5 and self.er60 > 0.3:
            self.regime = "TREND"
        elif self.er60 < 0.25 and abs(self.S) < 1.0:
            self.regime = "ARALIK"
        else:
            self.regime = "NOTR"
        self.tdir = (self.S > 0) - (self.S < 0)

    def donchian(self, n: int) -> tuple[float, float]:
        h, l = list(self.h)[-n:], list(self.l)[-n:]
        return max(h), min(l)

    def er(self, n: int) -> float:
        c = list(self.c)
        path = sum(abs(c[i] - c[i - 1]) for i in range(len(c) - n, len(c)))
        return abs(c[-1] - c[-1 - n]) / path if path > 0 else 0.0


def risk_qty(equity: float, entry: float, stop: float, risk: float, max_lev: float) -> float:
    dist = abs(entry - stop)
    if dist <= 0 or equity <= 0:
        return 0.0
    return min(equity * risk / dist, equity * max_lev / entry)


class SeriTakip:
    """Art arda kayıp sayacı (tilt koruması): 3 kayıptan sonra büyüklük yarıya iner, ilk kazançta düzelir."""

    def __init__(self) -> None:
        self.prev_pos = 0.0
        self.eq0 = None
        self.losses = 0

    def update(self, h: Hesap) -> bool:
        """Pozisyon kapandıysa True döner."""
        closed = False
        if self.prev_pos == 0 and h.pos != 0:
            self.eq0 = self._eq_before
        if self.prev_pos != 0 and h.pos == 0:
            closed = True
            if self.eq0 is not None:
                self.losses = self.losses + 1 if h.equity < self.eq0 else 0
        self.prev_pos = h.pos
        self._eq_before = h.equity
        return closed

    _eq_before = 0.0

    @property
    def mult(self) -> float:
        return 0.5 if self.losses >= 3 else 1.0
