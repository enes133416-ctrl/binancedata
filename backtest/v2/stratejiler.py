"""5 ana strateji. Hepsi yalnızca kendilerine verilen kapanmış mumları görür (geçmiş + şimdi).

Parametreler genel kabul görmüş değerlerden seçildi ve test penceresi üzerinde optimize EDİLMEDİ.
Kullanıcının saydığı teknikler (martingale, Kelly, kaldıraç, kırılım, yüzdelik hedef) burada ana
strateji değil, yalnızca küçük bileşenler olarak yer alır.
"""
from __future__ import annotations

import math
from collections import deque

from .motor import TICK, Bar, Hesap, Order, Strategy

LN2 = math.log(2)


# ================================================================ ortak artımlı ölçüler
class Vol:
    """1 dk log-getirinin EWMA standart sapması."""

    def __init__(self, halflife: float) -> None:
        self.a = 1 - math.exp(-LN2 / halflife)
        self.var = None
        self.prev = None
        self.n = 0

    def update(self, c: float) -> None:
        if self.prev is not None:
            r = math.log(c / self.prev)
            self.var = r * r if self.var is None else self.var + self.a * (r * r - self.var)
            self.n += 1
        self.prev = c

    @property
    def sigma(self) -> float:
        return math.sqrt(self.var) if self.var else 0.0

    @property
    def ready(self) -> bool:
        return self.n >= 60 and self.sigma > 0


class TSMom:
    """Çok ufuklu zaman serisi momentumu: z_H = ln(C/C_-H) / (σ√H), S = ortalama(z_H)."""

    H = (15, 30, 60, 120, 240)

    def __init__(self) -> None:
        self.closes: deque = deque(maxlen=max(self.H) + 1)

    def update(self, c: float) -> None:
        self.closes.append(c)

    def score(self, sigma: float) -> float | None:
        if len(self.closes) <= max(self.H) or sigma <= 0:
            return None
        c = self.closes[-1]
        return sum(math.log(c / self.closes[-1 - h]) / (sigma * math.sqrt(h)) for h in self.H) / len(self.H)


def is_close_of(bar: Bar, minutes: int) -> bool:
    """Bu 1 dk mum, `minutes` dakikalık mumun son dakikası mı?"""
    return (bar.ms + 60_000) % (minutes * 60_000) == 0


def tick_down(p: float) -> float:
    return math.floor(p / TICK) * TICK


def tick_up(p: float) -> float:
    return math.ceil(p / TICK) * TICK


# ================================================================ 1) TSMOM + vol hedefleme + piramit
class TrendVolTarget(Strategy):
    """Çok ufuklu momentum (15-240 dk) yön verir; pozisyon büyüklüğü volatilite hedeflemeyle
    belirlenir (saatlik %3 özsermaye oynaklığı); kâr eden pozisyona ATR adımlarıyla piramit eklenir
    (anti-martingale); chandelier iz süren stop. Kaldıraç ≤5x. Kararlar 5 dk kapanışlarında."""

    name = "1) Momentum + volatilite hedefleme + piramit (≤5x)"
    max_lev = 5.0
    TARGET_H = 0.03

    def __init__(self) -> None:
        self.vol = Vol(120)
        self.mom = TSMom()
        self.dir = 0
        self.units = 0
        self.unit_qty = 0.0
        self.last_add = 0.0
        self.ext = 0.0
        self.cool = 0

    def on_bar(self, b: Bar, h: Hesap) -> list[Order]:
        self.vol.update(b.c)
        self.mom.update(b.c)
        if not self.vol.ready:
            return []
        sig_h = self.vol.sigma * math.sqrt(60)
        S = self.mom.score(self.vol.sigma)
        if S is None:
            return []
        # pozisyon dışarıda kapandıysa (stop) durumu sıfırla
        if self.dir and h.pos == 0:
            self.dir, self.units, self.cool = 0, 0, 15
        if self.cool:
            self.cool -= 1
        orders: list[Order] = []
        if self.dir:
            self.ext = max(self.ext, b.h) if self.dir > 0 else min(self.ext, b.l)
        if is_close_of(b, 5):
            if self.dir and ((self.dir > 0 and S < 0) or (self.dir < 0 and S > 0)):
                self.dir, self.units = 0, 0
                return [Order("market", -h.pos, tag="momentum söndü")]
            if not self.dir and not self.cool and abs(S) > 1.5:
                self.dir = 1 if S > 0 else -1
                full = h.equity * min(self.max_lev, self.TARGET_H / sig_h) / b.c
                self.unit_qty = full / 4
                self.units = 2
                self.last_add = b.c
                self.ext = b.c
                orders.append(Order("market", self.dir * 2 * self.unit_qty, tag="giriş"))
            elif self.dir and self.units < 4 and self.dir * S > 1.0 and \
                    self.dir * (b.c - self.last_add) >= sig_h * b.c:
                self.units += 1
                self.last_add = b.c
                orders.append(Order("market", self.dir * self.unit_qty, tag="piramit"))
        if self.dir:
            stop = self.ext * (1 - self.dir * 2.5 * sig_h)
            qty_after = h.pos + sum(o.qty for o in orders)
            orders.append(Order("stop", -qty_after, stop, tag="chandelier", reduce_only=True))
        return orders


# ================================================================ 2) Ornstein-Uhlenbeck + rejim kapısı
class OUMeanRevert(Strategy):
    """Son 120 dk log fiyata AR(1)/OU modeli: μ, yarı ömür, denge σ. Yalnızca piyasa ortalamaya dönüş
    rejimindeyken (varyans oranı VR(10)<0.9, yarı ömür 3-60 dk, güçlü trend yok) |z|>2'de ters
    yönde limit emirle girer; hedef μ, stop z=4.5. Küçük bir martingale bileşeni: z=3'te tek ek alım."""

    name = "2) Ornstein-Uhlenbeck istatistiksel dönüş (≤2x)"
    max_lev = 2.0
    W = 120

    def __init__(self) -> None:
        self.x: deque = deque(maxlen=self.W)
        self.r: deque = deque(maxlen=240)
        self.vol = Vol(120)
        self.mom = TSMom()
        self.state = None  # {"dir","adds","stop","t"}

    def _ou(self):
        xs = list(self.x)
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
        res = [c - (a + b * x0) for x0, c in zip(X, Y)]
        se = math.sqrt(sum(e * e for e in res) / (n - 2))
        mu = a / (1 - b)
        seq = se / math.sqrt(1 - b * b)
        hl = -LN2 / math.log(b)
        return mu, seq, hl

    def _vr(self, k: int = 10) -> float | None:
        r = list(self.r)
        if len(r) < 240:
            return None
        m = sum(r) / len(r)
        v1 = sum((x - m) ** 2 for x in r) / len(r)
        sums = [sum(r[i:i + k]) for i in range(len(r) - k + 1)]
        mk = sum(sums) / len(sums)
        vk = sum((x - mk) ** 2 for x in sums) / len(sums)
        return vk / (k * v1) if v1 > 0 else None

    def on_bar(self, b: Bar, h: Hesap) -> list[Order]:
        if self.x:
            self.r.append(math.log(b.c) - self.x[-1])
        self.x.append(math.log(b.c))
        self.vol.update(b.c)
        self.mom.update(b.c)
        if len(self.x) < self.W or not self.vol.ready:
            return []
        ou = self._ou()
        S = self.mom.score(self.vol.sigma)
        vr = self._vr()
        if self.state and h.pos == 0:     # stop / hedef dolmuş
            self.state = None
        if ou is None or S is None or vr is None:
            if self.state:
                return [Order("market", -h.pos, tag="model bozuldu")]
            return []
        mu, seq, hl = ou
        z = (self.x[-1] - mu) / seq
        unit = h.equity * 1.0 / b.c
        regime = vr < 0.9 and 3 <= hl <= 60 and abs(S) < 2
        if self.state:
            st = self.state
            st["t"] += 1
            d = st["dir"]
            if st["t"] > min(3 * hl, 90) or d * S < -3:
                self.state = None
                return [Order("market", -h.pos, tag="zaman/trend stopu")]
            orders = [Order("stop", -h.pos, st["stop"], tag="stop z=4.5", oco="x", reduce_only=True)]
            tp = math.exp(mu)
            if d * (tp - b.c) > 0:
                tpx = tick_up(tp) if d > 0 else tick_down(tp)
                orders.append(Order("limit", -h.pos, tpx, tag="hedef μ", oco="x", reduce_only=True))
            else:
                self.state = None
                return [Order("market", -h.pos, tag="hedef aşıldı")]
            if st["adds"] == 0 and d * z <= -3 and regime:
                st["adds"] = 1
                orders.append(Order("limit", d * unit, tick_down(b.c) if d > 0 else tick_up(b.c), tag="ek giriş z=3"))
            return orders
        if regime and abs(z) >= 2:
            d = -1 if z > 0 else 1
            stop = math.exp(mu - d * 4.5 * seq)
            px = tick_down(b.c) if d > 0 else tick_up(b.c)
            self.state = {"dir": d, "adds": 0, "stop": stop, "t": 0}
            child_stop = Order("stop", -d * unit, stop, tag="stop z=4.5", oco="x", reduce_only=True)
            child_tp = Order("limit", -d * unit, tick_up(math.exp(mu)) if d > 0 else tick_down(math.exp(mu)),
                             tag="hedef μ", oco="x", reduce_only=True)
            return [Order("limit", d * unit, px, tag="giriş z=2", children=[child_stop, child_tp])]
        return []


# ================================================================ 3) Hacim patlaması / kapitülasyon dönüşü
class Capitulation(Strategy):
    """Olay güdümlü: hacim z-skoru ≥2.5 ve 15 dk getiri ≤ -2.5σ (panik satışı) ya da ≥ +2.5σ (coşku tepesi).
    Onay mumu (iklim mumunun ortasının üstünde/altında kapanış) gelirse tersine girer.
    Hedef hareketin %50 geri alımı, stop uç noktanın %0.15 ötesi, 60 dk zaman stopu.
    Büyüklük: özsermayenin %2'si riske, ≤4x."""

    name = "3) Hacim patlaması / kapitülasyon dönüşü (≤4x)"
    max_lev = 4.0
    # İlk tasarım 3 / 4 idi; eğitim penceresinde (02-05.12) sıfır olay üretti -> 2.5 / 2.5
    VZ = 2.5
    K = 2.5

    def __init__(self) -> None:
        self.lv: deque = deque(maxlen=240)
        self.c: deque = deque(maxlen=16)
        self.lows: deque = deque(maxlen=15)
        self.highs: deque = deque(maxlen=15)
        self.vol = Vol(120)
        self.event = None
        self.state = None

    def on_bar(self, b: Bar, h: Hesap) -> list[Order]:
        self.vol.update(b.c)
        self.c.append(b.c)
        self.lows.append(b.l)
        self.highs.append(b.h)
        lv = math.log1p(b.qv)
        hist = list(self.lv)
        self.lv.append(lv)
        if len(hist) < 240 or len(self.c) < 16 or not self.vol.ready:
            return []
        m = sum(hist) / len(hist)
        sd = math.sqrt(sum((x - m) ** 2 for x in hist) / len(hist))
        vz = (lv - m) / sd if sd > 0 else 0.0
        sig = self.vol.sigma
        r15 = math.log(self.c[-1] / self.c[0])
        if self.state and h.pos == 0:
            self.state = None
        if self.state:
            st = self.state
            st["t"] += 1
            if st["t"] >= 60:
                self.state = None
                return [Order("market", -h.pos, tag="zaman stopu")]
            return [Order("stop", -h.pos, st["stop"], tag="stop", oco="x", reduce_only=True),
                    Order("limit", -h.pos, st["tp"], tag="hedef %50 geri alım", oco="x", reduce_only=True)]
        if vz >= self.VZ and abs(r15) >= self.K * sig * math.sqrt(15):
            d = 1 if r15 < 0 else -1  # panik satışında long, coşkuda short
            ext = min(self.lows) if d > 0 else max(self.highs)
            self.event = {"dir": d, "ext": ext, "start": self.c[0], "mid": (b.h + b.l) / 2, "ttl": 5}
            return []
        if self.event:
            ev = self.event
            ev["ttl"] -= 1
            d = ev["dir"]
            if d > 0:
                ev["ext"] = min(ev["ext"], b.l)
            else:
                ev["ext"] = max(ev["ext"], b.h)
            if d * (b.c - ev["mid"]) > 0 and d * (b.c - b.o) > 0:  # onay
                self.event = None
                stop = ev["ext"] * (1 - d * 0.0015)
                tp = ev["ext"] + 0.5 * (ev["start"] - ev["ext"])
                if d * (tp - b.c) <= 2 * TICK:
                    return []
                dist = abs(b.c - stop) / b.c
                qty = min(h.equity * 0.02 / dist, h.equity * self.max_lev) / b.c
                self.state = {"stop": stop, "tp": tick_down(tp) if d > 0 else tick_up(tp), "t": 0}
                return [Order("market", d * qty, tag="kapitülasyon girişi",
                              children=[Order("stop", -d * qty, stop, tag="stop", oco="x", reduce_only=True)])]
            if ev["ttl"] <= 0:
                self.event = None
        return []


# ================================================================ 4) Avellaneda-Stoikov piyasa yapıcı
class MarketMaker(Strategy):
    """ELENDİ: eğitim penceresinde (02-05.12) denenen 24 varyantın hepsi zarar etti (ters seçim);
    test penceresinde kullanılmıyor, kayıt için duruyor.
    Envanter riskini yöneten piyasa yapıcılığı (Avellaneda-Stoikov sezgisi): orta fiyat etrafında
    volatiliteye göre açılan alış/satış kotasyonu; rezervasyon fiyatı envantere göre kaydırılır.
    Güçlü trendde trendin tersine envanter biriktirmez; envanter zararı özsermayenin %1.5'ini
    aşarsa pozisyonu kapatır ve 30 dk bekler. Lot = özsermayenin %25'i, envanter ≤1x (maker %0.02)."""

    name = "4) Avellaneda-Stoikov piyasa yapıcı (≤1x)"
    max_lev = 1.2

    def __init__(self) -> None:
        self.vol = Vol(30)
        self.mom = TSMom()
        self.cool = 0

    def on_bar(self, b: Bar, h: Hesap) -> list[Order]:
        self.vol.update(b.c)
        self.mom.update(b.c)
        if not self.vol.ready:
            return []
        S = self.mom.score(self.vol.sigma)
        if S is None:
            return []
        if self.cool:
            self.cool -= 1
            return [Order("market", -h.pos, tag="soğuma kapanışı")] if h.pos else []
        if h.pos and h.pos * (b.c - h.avg) < -0.015 * h.equity:
            self.cool = 30
            return [Order("market", -h.pos, tag="envanter stopu")]
        sig = self.vol.sigma
        if sig > 0.006:  # aşırı oynaklık: sadece envanteri azalt
            return [Order("limit", -h.pos, tick_up(b.c) if h.pos > 0 else tick_down(b.c), tag="azalt",
                          reduce_only=True)] if h.pos else []
        lot = 0.25 * h.equity / b.c
        q = h.pos / lot if lot else 0.0
        delta = max(1.2 * sig, 0.0008)
        r = b.c * (1 - 0.5 * q * delta)
        orders = []
        bid, ask = tick_down(r * (1 - delta)), tick_up(r * (1 + delta))
        bid, ask = min(bid, tick_down(b.c) - TICK), max(ask, tick_up(b.c) + TICK)
        if q < 4 and not (S < -2 and q >= 0):
            orders.append(Order("limit", lot, bid, tag="alış kotası"))
        if q > -4 and not (S > 2 and q <= 0):
            orders.append(Order("limit", -lot, ask, tag="satış kotası"))
        return orders


# ================================================================ 4) Emir akışı dengesizliği
class OrderFlow(Strategy):
    """Piyasa mikro yapısı: son 15 dk'nın agresif (taker) alış-satış dengesizliği
    F = (2·taker_alış − toplam)/toplam, son 240 dk dağılımına göre z-skoru. Akış güçlü (|zF|>2) ama
    fiyat henüz o yöne gitmemişse (15 dk fiyat z < 1) akış yönünde girer. Akış dönünce ya da 30 dk
    sonra çıkar; stop 2σ√30, yüzdelik hedef 3σ√30. Risk %1.5/işlem, ≤3x."""

    name = "4) Emir akışı dengesizliği (≤3x)"
    max_lev = 3.0
    ZIN, PZ, HOLD = 2.0, 1.0, 30

    def __init__(self) -> None:
        self.q: deque = deque(maxlen=15)
        self.F: deque = deque(maxlen=240)
        self.c: deque = deque(maxlen=16)
        self.vol = Vol(120)
        self.st = None

    def on_bar(self, b: Bar, h: Hesap) -> list[Order]:
        self.vol.update(b.c)
        self.c.append(b.c)
        self.q.append((b.tbq, b.qv))
        tq = sum(x[1] for x in self.q)
        F = (2 * sum(x[0] for x in self.q) - tq) / tq if tq > 0 else 0.0
        hist = list(self.F)
        self.F.append(F)
        if len(hist) < 240 or not self.vol.ready or len(self.c) < 16:
            return []
        m = sum(hist) / len(hist)
        sd = math.sqrt(sum((x - m) ** 2 for x in hist) / len(hist)) or 1e-9
        zF = (F - m) / sd
        sig = self.vol.sigma
        pz = math.log(self.c[-1] / self.c[0]) / (sig * math.sqrt(15))
        if self.st and h.pos == 0:
            self.st = None
        if self.st:
            self.st["t"] += 1
            d = self.st["d"]
            if self.st["t"] >= self.HOLD or d * zF < 0:
                self.st = None
                return [Order("market", -h.pos, tag="akış döndü / süre")]
            return [Order("stop", -h.pos, self.st["stop"], tag="stop", oco="x", reduce_only=True),
                    Order("limit", -h.pos, self.st["tp"], tag="hedef", oco="x", reduce_only=True)]
        d = 1 if (zF > self.ZIN and pz < self.PZ) else -1 if (zF < -self.ZIN and pz > -self.PZ) else 0
        if d:
            w = sig * math.sqrt(30)
            stop, tp = b.c * (1 - d * 2 * w), b.c * (1 + d * 3 * w)
            qty = min(h.equity * 0.015 / (2 * w), h.equity * self.max_lev) / b.c
            self.st = {"d": d, "stop": stop, "tp": tp, "t": 0}
            return [Order("market", d * qty, tag="akış girişi",
                          children=[Order("stop", -d * qty, stop, tag="stop", oco="x", reduce_only=True)])]
        return []


# ================================================================ 5) Çevrimiçi öğrenen uzman topluluğu
class HedgeEnsemble(Strategy):
    """Çevrimiçi öğrenme (Hedge / üstel ağırlıklar): 6 basit uzman (30 dk ve 2 sa momentum, 15 dk
    dönüş, EMA kesişimi, Bollinger dönüşü, nakit) her 5 dk'da kendi performanslarına göre yeniden
    ağırlıklanır (bozunma 0.97). Toplam pozisyon = ağırlıklı oy × kaldıraç; kaldıraç topluluğun
    kendi getiri serisinden çeyrek-Kelly (μ/σ²)/4 ile 0.5x-2x arası. Uzman ödülünden pozisyon değişim
    maliyeti düşülür. Hedef pozisyon mevcuttan özsermayenin %50'si kadar farklıysa yeniden dengeler.
    (İlk tasarım η=1, ≤3x, yarım Kelly, %20 eşikti; eğitim penceresinde 167 $ komisyonla eridi.)"""

    name = "5) Hedge çevrimiçi öğrenen topluluk (≤2x)"
    max_lev = 2.0
    ETA = 0.5
    DECAY = 0.97
    COST = 0.0016   # bir pozisyon birimi değişiminin gidiş-dönüş maliyeti (σ ile normalize edilir)
    KELLY = 0.25
    THR = 0.5

    def __init__(self) -> None:
        self.c5: deque = deque(maxlen=30)
        self.e6 = self.e24 = None
        self.scores = [0.0] * 6
        self.pos_prev = [0.0] * 6
        self.p_prev = 0.0
        self.L = 1.0
        self.m = 0.0
        self.v = None
        self.vol5 = None
        self.n = 0
        self.pos_prev2 = [0.0] * 6

    def _experts(self) -> list[float]:
        c = list(self.c5)
        sgn = lambda x: (x > 0) - (x < 0)
        e1 = sgn(c[-1] - c[-7])
        e2 = sgn(c[-1] - c[-25])
        e3 = -sgn(c[-1] - c[-4])
        e4 = 1.0 if self.e6 > self.e24 else -1.0
        w = c[-24:]
        mu = sum(w) / 24
        sd = math.sqrt(sum((x - mu) ** 2 for x in w) / 24)
        z = (c[-1] - mu) / sd if sd > 0 else 0.0
        e5 = -max(-1.0, min(1.0, z / 2))
        return [float(e1), float(e2), float(e3), e4, e5, 0.0]

    def on_bar(self, b: Bar, h: Hesap) -> list[Order]:
        if not is_close_of(b, 5):
            return []
        a6, a24 = 2 / 7, 2 / 25
        self.e6 = b.c if self.e6 is None else self.e6 + a6 * (b.c - self.e6)
        self.e24 = b.c if self.e24 is None else self.e24 + a24 * (b.c - self.e24)
        if self.c5:
            r = math.log(b.c / self.c5[-1])
            self.vol5 = r * r if self.vol5 is None else self.vol5 + 0.05 * (r * r - self.vol5)
            sig = math.sqrt(self.vol5) or 1e-9
            # uzmanları bir önceki pozisyonlarının bu 5 dk getirisiyle ödüllendir
            new_scores = []
            for k in range(6):
                rew = self.pos_prev[k] * r - self.COST * abs(self.pos_prev[k] - self.pos_prev2[k])
                new_scores.append(self.DECAY * self.scores[k] + rew / sig)
            self.scores = new_scores
            # topluluğun kendi getirisi -> yarım Kelly kaldıraç
            pr = self.p_prev * r
            self.m += 0.02 * (pr - self.m)
            self.v = pr * pr if self.v is None else self.v + 0.02 * (pr * pr - self.v)
            self.n += 1
        self.c5.append(b.c)
        if len(self.c5) < 26:
            return []
        ex = self._experts()
        mx = max(self.scores)
        w = [math.exp(self.ETA * (s - mx)) for s in self.scores]
        tw = sum(w)
        p = sum(wi * e for wi, e in zip(w, ex)) / tw
        if self.n > 72 and self.v:
            self.L = max(0.5, min(self.max_lev, self.KELLY * self.m / self.v)) if self.m > 0 else 0.5
        self.pos_prev2 = self.pos_prev
        self.pos_prev = ex
        self.p_prev = p
        target = h.equity * p * self.L / b.c
        if abs(target - h.pos) * b.c > self.THR * h.equity:
            return [Order("market", target - h.pos, tag="yeniden dengeleme")]
        return []


ALL = [TrendVolTarget, OUMeanRevert, Capitulation, OrderFlow, HedgeEnsemble]
