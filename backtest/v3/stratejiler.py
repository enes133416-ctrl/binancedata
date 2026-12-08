"""Tur 3: 5 agresif, rejim-anahtarlı strateji (hedef: 1000 $ → 10 000 $).

Hepsi yalnızca kapanmış mumları görür (v2 motoru). Büyüklük birikimli (her işlem güncel özsermayeyle).
Ortak kurallar: rejim (ARALIK / TREND / SOK / NOTR) her dakika yeniden ölçülür, kurallar rejime göre değişir;
3 art arda kayıptan sonra büyüklük yarıya iner (tilt koruması).
"""
from __future__ import annotations

import math

from ..v2.motor import TICK, Bar, Hesap, Order, Strategy
from ..v2.stratejiler import tick_down, tick_up
from .ozellikler import Ozellik, SeriTakip, ols_ou, risk_qty


def tp_px(p: float, d: int) -> float:
    """Kâr al limit fiyatı: long için yukarı, short için aşağı yuvarla (daha temkinli dolum)."""
    return tick_up(p) if d > 0 else tick_down(p)


# ============================================================ 1) Aralık avcısı + kırılım dönüşümü
class RangeHunter(Strategy):
    """
    ARALIK tespiti (son 45 dk): genişlik %0.4-%3, üst ve alt banda en az 2'şer temas, ER(45)<0.3.
    a) Aralık modu: alt bandın %12 üstüne alış, üst bandın %12 altına satış limiti (OCO).
       Stop bandın 0.2 genişlik dışı; TP1 aralık ortası (%50), TP2 karşı bant (kalan).
       TP1 dolunca stop başa baş. TREND rejiminde yalnızca trend yönündeki kenar işlenir.
    b) Kırılım modu: kapanış bandın 0.1 genişlik dışına çıkar ve hacim z>1 veya akış z>1 ise kırılım
       yönünde piyasa emri. Stop eski aralığın ortası, TP1 = 1× genişlik (%50), kalan 2σ iz süren stopla.
    c) Aralık işlemi stop olursa aynı yöndeki kırılım hemen değerlendirilir (stop-and-reverse etkisi).
    Risk: işlem başına özsermayenin %6'sı (aralık) / %8'i (kırılım), ≤15x. Zaman stopu 90 / 120 dk.
    """

    name = "1) Aralık avcısı + kırılım dönüşümü (≤15x)"
    max_lev = 15.0
    N = 45
    RISK_R, RISK_B = 0.06, 0.08
    FADE = True        # aralık içi al-sat
    MIN_TOUCH = 2

    def __init__(self) -> None:
        self.f = Ozellik()
        self.seri = SeriTakip()
        self.mode = None
        self.st: dict = {}
        self.rng = None
        self.pending = None

    def _detect(self, b: Bar):
        f = self.f
        hi, lo = f.donchian(self.N)
        w = hi - lo
        if not (0.004 <= w / b.c <= 0.03) or f.er(self.N) >= 0.3:
            return None
        hs, ls = list(f.h)[-self.N:], list(f.l)[-self.N:]
        top = sum(1 for x in hs if x >= hi - 0.15 * w)
        bot = sum(1 for x in ls if x <= lo + 0.15 * w)
        if top < self.MIN_TOUCH or bot < self.MIN_TOUCH:
            return None
        return {"hi": hi, "lo": lo, "w": w, "mid": (hi + lo) / 2, "age": 0}

    def on_bar(self, b: Bar, h: Hesap) -> list[Order]:
        f = self.f
        f.update(b)
        self.seri.update(h)
        if not f.ready:
            return []
        if h.pos == 0 and self.mode:
            self.mode, self.st = None, {}
        if h.pos != 0 and self.mode is None and self.pending:
            d = 1 if h.pos > 0 else -1
            self.mode, self.st = "range", dict(self.pending[d], q0=abs(h.pos), t=0, be=False)
        self.pending = None
        sig_h = f.sig_h

        if self.mode == "range":
            st = self.st
            d = st["d"]
            st["t"] += 1
            if not st["be"] and abs(h.pos) < 0.75 * st["q0"]:
                st["be"], st["stop"] = True, st["entry"]
            if (f.regime == "TREND" and f.tdir == -d) or st["t"] > 90:
                return [Order("market", -h.pos, tag="trend ters / zaman")]
            o = [Order("stop", -h.pos, st["stop"], tag="aralık stop", reduce_only=True),
                 Order("limit", -h.pos, st["tp2"], tag="TP2 karşı bant", reduce_only=True)]
            if not st["be"]:
                o.append(Order("limit", -d * 0.5 * st["q0"], st["tp1"], tag="TP1 orta", reduce_only=True))
            return o

        if self.mode == "break":
            st = self.st
            d = st["d"]
            st["t"] += 1
            st["ext"] = max(st["ext"], b.h) if d > 0 else min(st["ext"], b.l)
            if not st["tp1_done"] and abs(h.pos) < 0.75 * st["q0"]:
                st["tp1_done"] = True
                st["stop"] = max(st["stop"], st["entry"]) if d > 0 else min(st["stop"], st["entry"])
            if st["tp1_done"]:
                trail = st["ext"] * (1 - d * 2 * sig_h)
                st["stop"] = max(st["stop"], trail) if d > 0 else min(st["stop"], trail)
            if st["t"] > 120:
                return [Order("market", -h.pos, tag="kırılım zaman stopu")]
            o = [Order("stop", -h.pos, st["stop"], tag="kırılım stop", reduce_only=True)]
            if not st["tp1_done"]:
                o.append(Order("limit", -d * 0.5 * st["q0"], st["tp1"], tag="TP1 1×genişlik", reduce_only=True))
            return o

        # ---- düz: önce kırılım, sonra aralık
        if self.rng:
            r = self.rng
            r["age"] += 1
            for d in (1, -1):
                edge = r["hi"] + 0.1 * r["w"] if d > 0 else r["lo"] - 0.1 * r["w"]
                if d * (b.c - edge) > 0 and (f.vz > 1 or d * f.zF > 1) and not (f.regime == "TREND" and f.tdir == -d):
                    stop = r["mid"]
                    q = risk_qty(h.equity, b.c, stop, self.RISK_B * self.seri.mult, self.max_lev)
                    tp1 = tp_px(b.c + d * r["w"], d)
                    self.mode = "break"
                    self.st = {"d": d, "entry": b.c, "stop": stop, "tp1": tp1, "q0": q, "ext": b.c,
                               "t": 0, "tp1_done": False}
                    self.rng = None
                    return [Order("market", d * q, tag="kırılım girişi",
                                  children=[Order("stop", -d * q, stop, tag="kırılım stop", reduce_only=True)])]
            if r["age"] > 60 or not (r["lo"] - 0.1 * r["w"] <= b.c <= r["hi"] + 0.1 * r["w"]):
                self.rng = None
        new = self._detect(b)
        if new:
            self.rng = new
        r = self.rng
        if not r or f.regime == "SOK" or not self.FADE:
            return []
        orders = []
        pend = {}
        for d in (1, -1):
            if f.regime == "TREND" and f.tdir == -d:
                continue
            entry = tick_down(r["lo"] + 0.12 * r["w"]) if d > 0 else tick_up(r["hi"] - 0.12 * r["w"])
            if d * (b.c - entry) <= TICK:  # fiyat zaten giriş seviyesinde/ötesinde
                continue
            stop = r["lo"] - 0.2 * r["w"] if d > 0 else r["hi"] + 0.2 * r["w"]
            tp1 = tp_px(r["mid"], d)
            tp2 = tick_down(r["hi"] - 0.12 * r["w"]) if d > 0 else tick_up(r["lo"] + 0.12 * r["w"])
            q = risk_qty(h.equity, entry, stop, self.RISK_R * self.seri.mult, self.max_lev)
            if q <= 0:
                continue
            pend[d] = {"d": d, "entry": entry, "stop": stop, "tp1": tp1, "tp2": tp2}
            kids = [Order("stop", -d * q, stop, tag="aralık stop", reduce_only=True),
                    Order("limit", -d * 0.5 * q, tp1, tag="TP1 orta", reduce_only=True)]
            orders.append(Order("limit", d * q, entry, tag="aralık girişi", oco="giris", children=kids))
        self.pending = pend or None
        return orders


# ============================================================ 2) Trend turbo (piramit)
class TrendTurbo(Strategy):
    """
    Yalnızca TREND rejiminde (|S|>1.5, ER60>0.3). Giriş tetikleri: (a) EMA30'a geri çekilme
    (fiyat EMA'ya 0.5σ_saat yakın, trend tarafında) veya (b) 60 dk Donchian kırılımı.
    Başlangıç 6x; her +0.8σ_saat ilerlemede +4x ekleme (en fazla 3 ekleme, ≤20x) - yalnızca rejim TREND ise.
    Stop: başlangıç 1.5σ_saat; chandelier 2σ_saat, 2+ eklemeden sonra 1.3σ_saat (kârı kilitle).
    Kısmi kâr: ortalama maliyetten 3σ_saat ötede pozisyonun 1/3'ü. Çıkış: S ters yönde < -0.5 ya da ER60<0.15.
    Stop sonrası 10 dk soğuma. Başlangıç riski özsermayenin en fazla %15'i.
    """

    name = "2) Trend turbo: piramit + rejim çıkışı (≤20x)"
    max_lev = 20.0

    def __init__(self) -> None:
        self.f = Ozellik()
        self.seri = SeriTakip()
        self.st = None
        self.cool = 0

    def on_bar(self, b: Bar, h: Hesap) -> list[Order]:
        f = self.f
        f.update(b)
        closed = self.seri.update(h)
        if not f.ready:
            return []
        if closed or (self.st and h.pos == 0):
            self.st = None
            self.cool = 10
        if self.cool:
            self.cool -= 1
        sh = f.sig_h
        if self.st:
            st = self.st
            d = st["d"]
            st["ext"] = max(st["ext"], b.h) if d > 0 else min(st["ext"], b.l)
            if abs(h.pos) < st["qprev"] * 0.9:   # pozisyon küçüldü = kısmi kâr doldu
                st["tp_done"] = True
            st["qprev"] = abs(h.pos)
            if d * f.S < -0.5 or f.er60 < 0.15:
                self.st = None
                return [Order("market", -h.pos, tag="rejim bitti")]
            orders = []
            if st["adds"] < 3 and f.regime == "TREND" and f.tdir == d and d * (b.c - st["last"]) >= 0.8 * sh * b.c:
                q = h.equity * 4 * self.seri.mult / b.c
                st["adds"] += 1
                st["last"] = b.c
                orders.append(Order("market", d * q, tag=f"piramit {st['adds']}"))
            k = 2.0 if st["adds"] < 2 else 1.3
            trail = st["ext"] * (1 - d * k * sh)
            st["stop"] = max(st["stop"], trail) if d > 0 else min(st["stop"], trail)
            qall = h.pos + sum(o.qty for o in orders)
            orders.append(Order("stop", -qall, st["stop"], tag="chandelier", reduce_only=True))
            if not st["tp_done"]:
                orders.append(Order("limit", -h.pos / 3, tp_px(h.avg * (1 + d * 3 * sh), d), tag="kısmi kâr 1/3",
                                    reduce_only=True))
            return orders
        if self.cool or f.regime != "TREND":
            return []
        d = f.tdir
        hi, lo = f.donchian(61)
        prev_hi, prev_lo = max(list(f.h)[-61:-1]), min(list(f.l)[-61:-1])
        pull = abs(b.c - f.ema30) <= 0.5 * sh * b.c and d * (b.c - f.ema30) >= -0.2 * sh * b.c
        brk = (d > 0 and b.c > prev_hi) or (d < 0 and b.c < prev_lo)
        if not (pull or brk):
            return []
        stop = b.c * (1 - d * 1.5 * sh)
        q = min(h.equity * 6 * self.seri.mult / b.c, risk_qty(h.equity, b.c, stop, 0.15, self.max_lev))
        self.st = {"d": d, "ext": b.c, "stop": stop, "adds": 0, "last": b.c, "tp_done": False, "qprev": q}
        return [Order("market", d * q, tag="geri çekilme girişi" if pull else "Donchian girişi",
                      children=[Order("stop", -d * q, stop, tag="ilk stop", reduce_only=True)])]


# ============================================================ 3) Şok avcısı (dönüş ya da devam)
class ShockHunter(Strategy):
    """
    Şok: hacim z≥2 ve |15 dk hareket| ≥2σ√15 (ya da mum boyu ≥4σ ve hacim z≥2).
    a) Rejim TREND ve şok trend yönündeyse (hacimli devam): hemen devam yönünde 10x giriş;
       stop şok mumunun ortası, TP 1× şok boyu uzatma, 45 dk zaman stopu.
    b) Aksi halde (tükenme): 5 dk içinde onay mumu (şok mumunun ortasını geri alan kapanış) beklenir,
       ters yönde giriş. Stop uç noktanın %0.1 ötesi; TP1 %38.2 geri alım (%40), TP2 %61.8 (kalan);
       TP1 sonrası stop başa baş. 60 dk zaman stopu.
    c) Dönüş işlemi stop olursa (yeni uç = panik sürüyor): devam yönünde 10x "çevirme" işlemi,
       stop onay mumunun ucu, TP 1× şok boyu.
    Risk %8 (dönüş) / %6 (devam), ≤15x.
    """

    name = "3) Şok avcısı: tükenme dönüşü / devam / çevirme (≤15x)"
    max_lev = 15.0
    RISK_MULT = 1.0

    def __init__(self) -> None:
        self.f = Ozellik()
        self.seri = SeriTakip()
        self.ev = None
        self.st = None
        self.flip = None

    def _cont(self, h: Hesap, b: Bar, d: int, stop: float, size: float, tag: str):
        tp = tp_px(b.c + d * size, d)
        q = risk_qty(h.equity, b.c, stop, 0.06 * self.RISK_MULT * self.seri.mult, self.max_lev)
        q = min(q, h.equity * 10 / b.c)
        self.st = {"kind": "devam", "d": d, "stop": stop, "tp1": tp, "tp2": tp, "t": 0, "tmax": 45, "q0": q,
                   "be": True, "entry": b.c}
        return [Order("market", d * q, tag=tag, children=[Order("stop", -d * q, stop, tag="stop", reduce_only=True)])]

    def on_bar(self, b: Bar, h: Hesap) -> list[Order]:
        f = self.f
        f.update(b)
        self.seri.update(h)
        if not f.ready:
            return []
        sig = f.sig
        if self.st and h.pos == 0:
            st = self.st
            self.st = None
            # dönüş işlemi stop olduysa çevirme fırsatı
            hit = b.l <= st["stop"] if st["d"] > 0 else b.h >= st["stop"]
            if st["kind"] == "donus" and not st["be"] and hit:
                self.flip = {"d": -st["d"], "stop": st["conf_ext"], "size": st["size"], "ttl": 3}
        if self.st:
            st = self.st
            st["t"] += 1
            d = st["d"]
            if not st["be"] and abs(h.pos) < 0.75 * st["q0"]:
                st["be"], st["stop"] = True, st["entry"]
            if st["t"] >= st["tmax"]:
                self.st = None
                return [Order("market", -h.pos, tag="zaman stopu")]
            o = [Order("stop", -h.pos, st["stop"], tag="stop", reduce_only=True),
                 Order("limit", -h.pos, st["tp2"], tag="TP2", reduce_only=True)]
            if not st["be"]:
                o.append(Order("limit", -d * 0.4 * st["q0"], st["tp1"], tag="TP1 %38.2", reduce_only=True))
            return o
        if self.flip:
            fl = self.flip
            fl["ttl"] -= 1
            if fl["ttl"] < 0:
                self.flip = None
            elif fl["d"] * (b.c - fl["stop"]) > 0:
                self.flip = None
                return self._cont(h, b, fl["d"], fl["stop"], fl["size"], "çevirme (panik sürüyor)")
        k = abs(f.r15) / (sig * math.sqrt(15))
        big_bar = (b.h - b.l) / b.c >= 4 * sig
        if f.vz >= 2 and (k >= 2 or big_bar):
            mv = 1 if f.r15 > 0 else -1
            c15 = list(f.c)[-16]
            size = abs(b.c - c15)
            if f.regime == "TREND" and f.tdir == mv:
                return self._cont(h, b, mv, (b.h + b.l) / 2, size, "hacimli devam")
            ext = min(list(f.l)[-15:]) if mv < 0 else max(list(f.h)[-15:])
            self.ev = {"d": -mv, "ext": ext, "start": c15, "mid": (b.h + b.l) / 2, "ttl": 5}
            return []
        if self.ev:
            ev = self.ev
            ev["ttl"] -= 1
            d = ev["d"]
            ev["ext"] = min(ev["ext"], b.l) if d > 0 else max(ev["ext"], b.h)
            if d * (b.c - ev["mid"]) > 0 and d * (b.c - b.o) > 0:
                self.ev = None
                move = abs(ev["start"] - ev["ext"])
                stop = ev["ext"] * (1 - d * 0.001)
                tp1 = tp_px(ev["ext"] + d * 0.382 * move, d)
                tp2 = tp_px(ev["ext"] + d * 0.618 * move, d)
                if d * (tp1 - b.c) <= 2 * TICK:
                    return []
                q = risk_qty(h.equity, b.c, stop, 0.08 * self.RISK_MULT * self.seri.mult, self.max_lev)
                self.st = {"kind": "donus", "d": d, "stop": stop, "tp1": tp1, "tp2": tp2, "t": 0, "tmax": 60,
                           "q0": q, "be": False, "entry": b.c, "conf_ext": b.l if d > 0 else b.h, "size": move}
                return [Order("market", d * q, tag="tükenme dönüşü",
                              children=[Order("stop", -d * q, stop, tag="stop", reduce_only=True)])]
            if ev["ttl"] <= 0:
                self.ev = None
        return []


# ============================================================ 4) OU katmanlı ızgara
class OULayered(Strategy):
    """
    120 dk Ornstein-Uhlenbeck modeli. Rejim kapısı: VR(10)<1.0, yarı ömür 2-60 dk, rejim TREND/ŞOK değil.
    Katmanlı limit girişler (ızgara + küçük martingale): z=±1.5'te 4x, ±2.25'te +5x, ±3.0'te +6x (toplam ≤15x).
    Çıkış: yarısı z=±0.5'te, kalanı z=∓0.3'te (ortalamayı biraz geçince). Stop z=±4 (sabit fiyat),
    zaman stopu 2×yarı ömür (≤60 dk). Rejim trende döner ve trend pozisyon aleyhine olursa anında çıkış.
    """

    name = "4) OU katmanlı ızgara (≤15x)"
    max_lev = 15.0
    LAYERS = ((1.5, 4.0), (2.25, 5.0), (3.0, 6.0))
    VR_MAX = 1.0

    def __init__(self) -> None:
        self.f = Ozellik()
        self.seri = SeriTakip()
        self.r: list[float] = []
        self.st = None
        self._stops: dict = {}

    def _vr(self, k: int = 10):
        r = self.r[-240:]
        if len(r) < 240:
            return None
        m = sum(r) / len(r)
        v1 = sum((x - m) ** 2 for x in r) / len(r)
        sums = [sum(r[i:i + k]) for i in range(len(r) - k + 1)]
        mk = sum(sums) / len(sums)
        vk = sum((x - mk) ** 2 for x in sums) / len(sums)
        return vk / (k * v1) if v1 > 0 else None

    def on_bar(self, b: Bar, h: Hesap) -> list[Order]:
        f = self.f
        if f.logc:
            self.r.append(math.log(b.c) - f.logc[-1])
            if len(self.r) > 400:
                self.r = self.r[-240:]
        f.update(b)
        self.seri.update(h)
        if not f.ready or len(f.logc) < 120:
            return []
        ou = ols_ou(list(f.logc))
        vr = self._vr()
        if h.pos != 0 and not (self.st and self.st.get("filled")):
            d = 1 if h.pos > 0 else -1
            self.st = {"d": d, "t": 0, "filled": True, "stop": self._stops.get(d, 0.0), "tp1_done": False,
                       "qprev": abs(h.pos)}
        elif h.pos == 0 and self.st and self.st.get("filled"):
            self.st = None
        if ou is None or vr is None:
            return [Order("market", -h.pos, tag="model bozuldu")] if h.pos else []
        mu, seq, hl = ou
        x = math.log(b.c)
        z = (x - mu) / seq
        gate = vr < self.VR_MAX and 2 <= hl <= 60 and f.regime not in ("TREND", "SOK")
        unit = h.equity * self.seri.mult / b.c
        if self.st and self.st.get("filled"):
            st = self.st
            d = st["d"]
            st["t"] += 1
            if st["t"] > min(2 * hl, 60) or (f.regime == "TREND" and f.tdir == -d):
                self.st = None
                return [Order("market", -h.pos, tag="zaman / trend çıkışı")]
            if abs(h.pos) < 0.9 * st["qprev"]:
                st["tp1_done"] = True
            st["qprev"] = max(abs(h.pos), st["qprev"]) if not st["tp1_done"] else abs(h.pos)
            o = [Order("stop", -h.pos, st["stop"], tag="stop z=4", reduce_only=True)]
            tp1 = math.exp(mu - d * 0.5 * seq)
            tp2 = math.exp(mu + d * 0.3 * seq)
            if d * (tp2 - b.c) <= 0:
                self.st = None
                return [Order("market", -h.pos, tag="hedef geçildi")]
            if d * (tp1 - b.c) > 0 and not st["tp1_done"]:
                o.append(Order("limit", -h.pos / 2, tp_px(tp1, d), tag="TP1 z=0.5", reduce_only=True))
            o.append(Order("limit", -h.pos, tp_px(tp2, d), tag="TP2 z=-0.3", reduce_only=True))
            # henüz dolmamış katmanlar (yalnızca kapı açıkken)
            if gate and not st["tp1_done"]:
                held = abs(h.pos) * b.c / h.equity
                cum = 0.0
                for zl, lev in self.LAYERS:
                    cum += lev
                    if held < cum - 0.5:
                        px = math.exp(mu - d * zl * seq)
                        if d * (b.c - px) > TICK:
                            o.append(Order("limit", d * lev * unit, tick_down(px) if d > 0 else tick_up(px),
                                           tag=f"katman z={zl}"))
            return o
        if not gate:
            return []
        # düz: iki yöne de katmanları as; bir yön dolunca karşı yönün emirleri iptal olur
        o = []
        self._stops = {}
        for d in (1, -1):
            stop = math.exp(mu - d * 4.0 * seq)
            self._stops[d] = stop
            me, other = ("L", "S") if d > 0 else ("S", "L")
            for zl, lev in self.LAYERS:
                px = math.exp(mu - d * zl * seq)
                if d * (b.c - px) <= TICK:
                    continue
                kids = [Order("stop", -d * 15 * unit, stop, tag="stop z=4", reduce_only=True)]
                o.append(Order("limit", d * lev * unit, tick_down(px) if d > 0 else tick_up(px),
                               tag=f"katman z={zl}", grp=me, cancel=other, children=kids))
        return o


# ============================================================ 5) VWAP + emir akışı scalper
class VwapFlow(Strategy):
    """
    60 dk VWAP ve sapma bandı (σ_v). İki mod:
    a) Sönümlenme (fade): fiyat VWAP'tan ≥2σ_v uzakta ve taker akışı zayıflıyor (zF geriliyor, |zF|<1) ve
       rejim o yönde TREND değil → VWAP'a doğru giriş. TP1 VWAP±0.5σ_v (%50), TP2 VWAP; stop 3σ_v.
    b) Sürüş (ride): fiyat VWAP'ı akış z>2 ile keser ve rejim TREND aynı yön → devam; TP1 +1.5σ_v (%50),
       kalan +3σ_v; stop VWAP∓1σ_v; TP1 sonrası stop başa baş. ŞOK rejiminde işlem yok.
    Risk %7, ≤12x, zaman stopu 45 dk.
    """

    name = "5) VWAP + emir akışı scalper (≤12x)"
    max_lev = 12.0
    FADE, RIDE = True, True
    RIDE_Z = 2.0

    def __init__(self) -> None:
        self.f = Ozellik()
        self.seri = SeriTakip()
        self.st = None
        self.prev_side = 0

    def on_bar(self, b: Bar, h: Hesap) -> list[Order]:
        f = self.f
        f.update(b)
        self.seri.update(h)
        if not f.ready:
            return []
        vw, sd = f.vwap, f.vwap_sd
        side = 1 if b.c > vw else -1
        crossed = side != self.prev_side and self.prev_side != 0
        self.prev_side = side
        if self.st and h.pos == 0:
            self.st = None
        if self.st:
            st = self.st
            d = st["d"]
            st["t"] += 1
            if not st["be"] and abs(h.pos) < 0.75 * st["q0"]:
                st["be"], st["stop"] = True, st["entry"]
            if st["t"] > 45:
                self.st = None
                return [Order("market", -h.pos, tag="zaman stopu")]
            o = [Order("stop", -h.pos, st["stop"], tag="stop", reduce_only=True),
                 Order("limit", -h.pos, st["tp2"], tag="TP2", reduce_only=True)]
            if not st["be"]:
                o.append(Order("limit", -d * 0.5 * st["q0"], st["tp1"], tag="TP1", reduce_only=True))
            return o
        if f.regime == "SOK" or sd <= 0:
            return []
        dev = (b.c - vw) / sd
        # a) sönümlenme
        if self.FADE and abs(dev) >= 2 and abs(f.zF) < 1 and abs(f.zF) < abs(f.prev_zF):
            d = -1 if dev > 0 else 1
            if not (f.regime == "TREND" and f.tdir == -d):
                stop = vw - d * 3 * sd
                tp1, tp2 = tp_px(vw - d * 0.5 * sd, d), tp_px(vw, d)
                if d * (tp1 - b.c) > 2 * TICK and d * (b.c - stop) > 0:
                    return self._enter(h, b, d, stop, tp1, tp2, "VWAP sönümlenme")
        # b) sürüş
        if self.RIDE and crossed and f.regime == "TREND" and f.tdir == side and side * f.zF > self.RIDE_Z:
            d = side
            stop = vw - d * 1 * sd
            tp1, tp2 = tp_px(b.c + d * 1.5 * sd, d), tp_px(b.c + d * 3 * sd, d)
            return self._enter(h, b, d, stop, tp1, tp2, "VWAP sürüş")
        return []

    def _enter(self, h, b, d, stop, tp1, tp2, tag):
        q = risk_qty(h.equity, b.c, stop, 0.07 * self.seri.mult, self.max_lev)
        if q <= 0:
            return []
        self.st = {"d": d, "stop": stop, "tp1": tp1, "tp2": tp2, "q0": q, "t": 0, "be": False, "entry": b.c}
        return [Order("market", d * q, tag=tag, children=[Order("stop", -d * q, stop, tag="stop", reduce_only=True)])]


ALL = [RangeHunter, TrendTurbo, ShockHunter, OULayered, VwapFlow]


# =====================================================================================
# TUR 3b: eğitim olay çalışmasına (20.11 → 05.12) göre yeniden kurulan momentum-devam ailesi.
# Bulgu: dönüş (fade) sinyallerinin kenarı yok; sert hareket / akış / şok sonrası 60-120 dk DEVAM kenarı var.
# =====================================================================================
class MomBase(Strategy):
    """Ortak yönetim: tetik → risk tabanlı büyüklük (rejime göre çarpan) → stop KS·w, yarı pozisyon
    KTP·w'de kâr al, sonra stop başa baş + KTR·w iz süren stop; zaman stopu H (kâr alındıysa 2H).
    Ters tetik gelirse pozisyon çevrilir. w = σ_1dk·√H (H dakikalık beklenen oynaklık)."""

    max_lev = 10.0
    H = 60
    KS, KTP, KTR = 1.5, 2.0, 1.5
    RISK = 0.08
    COOL = 10
    ADDS = 0           # piramit ekleme sayısı
    ADD_STEP = 0.75    # ekleme adımı (w cinsinden)
    ADD_LEV = 4.0

    def __init__(self) -> None:
        self.f = Ozellik()
        self.seri = SeriTakip()
        self.st = None
        self.cool = 0

    def trigger(self, f: Ozellik, b: Bar) -> int:  # pragma: no cover
        raise NotImplementedError

    def size_mult(self, f: Ozellik, d: int) -> float:
        if f.regime == "TREND":
            return 1.25 if f.tdir == d else 0.5
        if f.regime == "ARALIK":
            return 0.5
        return 1.0

    def _enter(self, h: Hesap, b: Bar, d: int, w: float, tag: str, flip_from: float = 0.0) -> list[Order]:
        f = self.f
        stop = b.c * (1 - d * self.KS * w)
        q = risk_qty(h.equity, b.c, stop, self.RISK * self.seri.mult * self.size_mult(f, d), self.max_lev)
        if q <= 0:
            return []
        self.st = {"d": d, "entry": b.c, "stop": stop, "tp": tp_px(b.c * (1 + d * self.KTP * w), d),
                   "w": w, "ext": b.c, "t": 0, "tp_done": False, "qprev": q, "adds": 0, "last": b.c}
        return [Order("market", d * q - flip_from, tag=tag,
                      children=[Order("stop", -d * q, stop, tag="stop", reduce_only=True)])]

    def on_bar(self, b: Bar, h: Hesap) -> list[Order]:
        f = self.f
        f.update(b)
        self.seri.update(h)
        if not f.ready:
            return []
        if self.st and h.pos == 0:
            self.st = None
            self.cool = self.COOL
        if self.cool:
            self.cool -= 1
        d_sig = self.trigger(f, b)
        if self.st:
            st = self.st
            d, w = st["d"], st["w"]
            st["t"] += 1
            st["ext"] = max(st["ext"], b.h) if d > 0 else min(st["ext"], b.l)
            if abs(h.pos) < 0.9 * st["qprev"] and not st["tp_done"]:
                st["tp_done"] = True
                st["stop"] = max(st["stop"], st["entry"]) if d > 0 else min(st["stop"], st["entry"])
            st["qprev"] = abs(h.pos)
            if d_sig == -d:  # ters tetik: çevir
                self.st = None
                return self._enter(h, b, -d, self.f.sig * math.sqrt(self.H), "çevirme", flip_from=h.pos) or \
                    [Order("market", -h.pos, tag="ters tetik")]
            if st["t"] >= (2 * self.H if st["tp_done"] else self.H):
                self.st = None
                return [Order("market", -h.pos, tag="zaman stopu")]
            orders = []
            if st["adds"] < self.ADDS and d * (b.c - st["last"]) >= self.ADD_STEP * w * b.c and d_sig == d:
                st["adds"] += 1
                st["last"] = b.c
                q = h.equity * self.ADD_LEV * self.seri.mult / b.c
                orders.append(Order("market", d * q, tag=f"piramit {st['adds']}"))
                st["qprev"] += q
            if st["tp_done"] or st["adds"]:
                trail = st["ext"] * (1 - d * self.KTR * w)
                st["stop"] = max(st["stop"], trail) if d > 0 else min(st["stop"], trail)
            qall = h.pos + sum(o.qty for o in orders)
            orders.append(Order("stop", -qall, st["stop"], tag="stop/iz", reduce_only=True))
            if not st["tp_done"]:
                orders.append(Order("limit", -h.pos / 2, st["tp"], tag="yarı kâr", reduce_only=True))
            return orders
        if self.cool or not d_sig:
            return []
        return self._enter(h, b, d_sig, f.sig * math.sqrt(self.H), "giriş")


def _sgn(x: float) -> int:
    return (x > 0) - (x < 0)


class ImpulseCont(MomBase):
    """15 dk hareket > 2σ√15 → hareket yönünde. Aşırı uç (>4σ) tükenme riski: büyüklük yarıya iner."""
    name = "1) İvme patlaması devamı (≤10x)"
    K = 2.0

    def trigger(self, f, b):
        k = f.r15 / (f.sig * math.sqrt(15))
        return _sgn(k) if abs(k) > self.K else 0

    def size_mult(self, f, d):
        k = abs(f.r15 / (f.sig * math.sqrt(15)))
        return super().size_mult(f, d) * (0.5 if k > 4 else 1.0)


class TrendTurbo2(MomBase):
    """Güçlü çok ufuklu momentum |S|>2.5 ve ER60>0.3 → yönünde; 0.75w adımlarla 2 piramit (+4x), ≤20x, H=120."""
    name = "2) Güçlü trend turbo + piramit (≤20x)"
    max_lev = 20.0
    H = 120
    ADDS = 2

    def trigger(self, f, b):
        return f.tdir if abs(f.S) > 2.5 and f.er60 > 0.3 else 0


class ShockCont(MomBase):
    """ŞOK rejimi (kısa/uzun σ > 2 ve hacim z > 2) ve 15 dk hareket > 1σ√15 → şok yönünde, H=120,
    geniş stop (2w), ≤15x. Şokta likidite inceldiği için büyüklük çarpanı 1."""
    name = "3) Şok devamı (≤15x)"
    max_lev = 15.0
    H = 120
    KS = 2.0

    def trigger(self, f, b):
        k = f.r15 / (f.sig * math.sqrt(15))
        return _sgn(k) if f.regime == "SOK" and abs(k) > 1 else 0

    def size_mult(self, f, d):
        return 1.0


class FlowMomentum(MomBase):
    """Taker akışı |zF|>2 → akış yönünde (fiyat henüz ters yöndeyse girmez), H=60, ≤10x."""
    name = "4) Emir akışı momentumu (≤10x)"

    def trigger(self, f, b):
        if abs(f.zF) > 2 and _sgn(f.r15) != -_sgn(f.zF):
            return _sgn(f.zF)
        return 0


class BreakoutFlow(MomBase):
    """60 dk Donchian kırılımı + aynı yönde akış z>1 → kırılım yönünde, H=60, ≤10x.
    Stop kırılan seviyenin 1w gerisi (KS=1)."""
    name = "5) Akış onaylı Donchian kırılımı (≤10x)"
    KS = 1.0

    def trigger(self, f, b):
        hs, ls = list(f.h), list(f.l)
        hi, lo = max(hs[-61:-1]), min(ls[-61:-1])
        brk = 1 if b.c > hi else -1 if b.c < lo else 0
        return brk if brk and brk * f.zF > 1 else 0


# ------------------------------------------------------------- KİLİTLİ SON SEÇİM
# H ve risk çarpanı yalnızca eğitim pencerelerinde (23.11 → 05.12), 4 pencerenin geometrik ortalamasına göre seçildi.
class S1(ImpulseCont):
    name = "1) İvme patlaması devamı (≤10x, risk %8)"


class S2(TrendTurbo2):
    name = "2) Güçlü trend turbo + piramit (≤25x, risk %24)"
    H = 60
    RISK = 0.24
    max_lev = 25.0


class S3(ShockHunter):
    name = "3) Şok avcısı: tükenme dönüşü / devam / çevirme (≤15x, risk %12-16)"
    RISK_MULT = 2.0
    max_lev = 15.0


class S4(FlowMomentum):
    name = "4) Emir akışı momentumu (≤15x, risk %12)"
    H = 120
    RISK = 0.12
    max_lev = 15.0


class S5(BreakoutFlow):
    name = "5) Akış onaylı Donchian kırılımı (≤20x, risk %16)"
    RISK = 0.16
    max_lev = 20.0


ALL = [S1, S2, S3, S4, S5]
ELENEN = [RangeHunter, TrendTurbo, OULayered, VwapFlow, ShockCont]  # eğitimde zarar ettiği / yerine daha iyisi seçildiği için
