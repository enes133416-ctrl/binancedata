"""Nedensel (geleceği göremeyen) 1 dakikalık backtest motoru.

Kopya çekmeyi yapısal olarak imkânsız kılar:
- Strateji fiyat dizisinin tamamını HİÇ görmez. Motor her dakika yalnızca o an kapanan mumu
  `on_bar(bar, hesap)` ile verir; strateji geçmişini kendisi biriktirir.
- Stratejinin döndürdüğü emirler yalnızca BİR SONRAKİ mumda işlenir ve o mumun sonunda düşer
  (strateji her dakika emirlerini yeniden verir).
- Mum içi fiyat yolu: yeşil mum A-D-Y-K, kırmızı mum A-Y-D-K. Limit emir fiyatı 1 tick
  GEÇİLMEDEN dolmaz; stop emri kaymayla ve boşluk varsa daha kötü fiyattan dolar.
Kaldıraçlı hesap: USDⓈ-M perp benzeri, çapraz marj, spot fiyat üzerinden simüle edilir.
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import NamedTuple

MAKER = 0.0002   # limit emir komisyonu
TAKER = 0.0005   # piyasa / stop emir komisyonu
SLIP = 0.0003    # piyasa / stop emir kayması
FUND_PER_BAR = 0.0001 / 480  # 8 saatte %0.01 fonlama (her iki yön için maliyet sayılır)
MMR = 0.005      # bakım marjı
TICK = 0.01


class Bar(NamedTuple):
    ms: int
    ts: str
    o: float
    h: float
    l: float
    c: float
    v: float
    qv: float
    n: int
    tbq: float = 0.0   # taker (agresif) alış hacmi, USDT


class Hesap(NamedTuple):
    """Stratejinin gördüğü salt okunur hesap özeti (mum kapanışında)."""
    pos: float      # işaretli coin miktarı (+ long, - short)
    avg: float      # ortalama giriş fiyatı
    equity: float   # kapanış fiyatıyla özsermaye


@dataclass
class Order:
    kind: str                 # 'market' | 'limit' | 'stop'
    qty: float                # işaretli miktar: + al, - sat
    price: float = 0.0
    tag: str = ""
    oco: str = ""             # aynı gruptaki biri dolunca diğerleri iptal
    reduce_only: bool = False
    grp: str = ""             # emir grubu (cancel için)
    cancel: str = ""          # bu emir dolunca bu gruptaki emirler iptal
    children: list = field(default_factory=list)  # bu emir dolunca aynı mumda devreye girer


class Strategy:
    name = ""
    max_lev = 3.0

    def on_bar(self, bar: Bar, hesap: Hesap) -> list[Order]:  # pragma: no cover
        raise NotImplementedError


@dataclass
class Fill:
    ms: int
    ts: str
    qty: float
    price: float
    fee: float
    tag: str


class Engine:
    def __init__(self, strategy: Strategy, capital: float = 1000.0) -> None:
        self.s = strategy
        self.cash = capital      # gerçekleşmiş kâr/zarar ve komisyon dahil nakit
        self.pos = 0.0
        self.avg = 0.0
        self.fees = 0.0
        self.funding = 0.0
        self.fills: list[Fill] = []
        self.trades: list[dict] = []
        self.curve: list[float] = []
        self.dead = False
        self._trade = None

    # ----------------------------------------------------------- muhasebe
    def equity(self, px: float) -> float:
        return self.cash + self.pos * (px - self.avg)

    def _fill(self, bar: Bar, o: Order, qty: float, px: float, maker: bool) -> None:
        if qty == 0:
            return
        fee = abs(qty) * px * (MAKER if maker else TAKER)
        self.cash -= fee
        self.fees += fee
        old = self.pos
        if self._trade is None and old == 0:
            self._trade = {"acilis": bar.ts, "yon": "LONG" if qty > 0 else "SHORT", "pnl": 0.0, "giris": px}
        if self._trade is not None:
            self._trade["pnl"] -= fee
        new = old + qty
        if old == 0 or (old > 0) == (qty > 0):  # pozisyon açma / büyütme
            self.avg = (self.avg * abs(old) + px * abs(qty)) / abs(new)
        else:  # azaltma / kapatma / ters çevirme
            closed = min(abs(qty), abs(old))
            pnl = closed * (px - self.avg) * (1 if old > 0 else -1)
            self.cash += pnl
            self._trade["pnl"] += pnl
            if abs(qty) > abs(old) + 1e-12:  # ters çevirme
                self._close_trade(bar, px)
                self._trade = {"acilis": bar.ts, "yon": "LONG" if new > 0 else "SHORT", "pnl": 0.0, "giris": px}
                self.avg = px
            elif abs(new) < 1e-12:
                new = 0.0
                self._close_trade(bar, px)
        self.pos = new
        self.fills.append(Fill(bar.ms, bar.ts, qty, px, fee, o.tag))

    def _close_trade(self, bar: Bar, px: float) -> None:
        t = self._trade
        t.update(kapanis=bar.ts, cikis=px, pnl=round(t["pnl"], 4))
        self.trades.append(t)
        self._trade = None

    def _clip(self, o: Order, px: float) -> float:
        q = o.qty
        if o.reduce_only:
            if self.pos == 0 or (self.pos > 0) == (q > 0):
                return 0.0
            return math.copysign(min(abs(q), abs(self.pos)), q)
        new = self.pos + q
        if abs(new) > abs(self.pos):  # risk artıran emirde kaldıraç sınırı
            cap = self.s.max_lev * max(self.equity(px), 0.0) / px
            if abs(new) > cap:
                new = math.copysign(cap, new) if abs(self.pos) < cap else self.pos
                q = new - self.pos
        return q

    def _liq_check(self, bar: Bar, px: float) -> bool:
        if self.pos and self.equity(px) <= MMR * abs(self.pos) * px:
            if self._trade is not None:
                self._trade["pnl"] -= self.cash  # hesaptaki tüm teminat kaybedilir
                self._trade["not"] = "LİKİDASYON"
            self.cash, self.pos, self.dead = 0.0, 0.0, True
            if self._trade is not None:
                self._close_trade(bar, px)
            return True
        return False

    # ----------------------------------------------------------- mum işleme
    def _process(self, bar: Bar, orders: list[Order]) -> None:
        active = [o for o in orders if o.kind != "market"]
        for o in [o for o in orders if o.kind == "market"]:
            px = bar.o * (1 + SLIP) if o.qty > 0 else bar.o * (1 - SLIP)
            self._fill(bar, o, self._clip(o, px), px, maker=False)
            active.extend(o.children)
        pts = [bar.o, bar.l, bar.h, bar.c] if bar.c >= bar.o else [bar.o, bar.h, bar.l, bar.c]
        for a, z in zip(pts, pts[1:]):
            cur = a
            while active and not self.dead:
                best = None
                for o in active:
                    lvl = self._trigger_level(o)
                    if lvl is None:
                        continue
                    gap = self._gapped(o, cur)
                    if gap:
                        hit, key = True, -math.inf  # zaten tetiklenmiş: hemen, mevcut fiyattan
                    elif z < cur:   # aşağı: yalnızca aşağıdan tetiklenen emirler (alış limit, satış stop)
                        hit = self._down_trigger(o) and z <= lvl <= cur
                        key = -lvl
                    elif z > cur:   # yukarı: satış limit, alış stop
                        hit = (not self._down_trigger(o)) and cur <= lvl <= z
                        key = lvl
                    else:
                        hit = False
                    if hit and (best is None or key < best[0]):
                        best = (key, o, lvl, gap)
                if best is None:
                    break
                _, o, lvl, gap = best
                at = cur if gap else lvl
                if o.kind == "limit":
                    px = (min(o.price, cur) if o.qty > 0 else max(o.price, cur)) if gap else o.price
                    maker = True
                else:
                    base = cur if gap else o.price
                    px = base * (1 + SLIP) if o.qty > 0 else base * (1 - SLIP)
                    maker = False
                active.remove(o)
                q = self._clip(o, px)
                if q:
                    self._fill(bar, o, q, px, maker)
                    active.extend(o.children)
                    if o.oco:
                        active = [x for x in active if x.oco != o.oco]
                    if o.cancel:
                        active = [x for x in active if x.grp != o.cancel]
                cur = at
                if self._liq_check(bar, cur):
                    return
            # segmentin olumsuz ucunda likidasyon kontrolü
            worst = min(a, z) if self.pos > 0 else max(a, z)
            if self._liq_check(bar, worst):
                return

    @staticmethod
    def _trigger_level(o: Order):
        if o.kind == "limit":
            return o.price - TICK if o.qty > 0 else o.price + TICK
        if o.kind == "stop":
            return o.price
        return None

    @staticmethod
    def _down_trigger(o: Order) -> bool:
        """Fiyat düşerken tetiklenen emir mi (alış limit / satış stop)?"""
        return (o.kind == "limit" and o.qty > 0) or (o.kind == "stop" and o.qty < 0)

    @staticmethod
    def _gapped(o: Order, cur: float) -> bool:
        """Fiyat zaten emrin tetik seviyesinin ötesindeyse (ör. açılış boşluğu)."""
        if o.kind == "limit":
            return cur <= o.price - TICK if o.qty > 0 else cur >= o.price + TICK
        if o.kind == "stop":
            return cur >= o.price if o.qty > 0 else cur <= o.price
        return False

    # ----------------------------------------------------------- ana döngü
    def run(self, bars, start: int) -> "Engine":
        """bars: Bar dizisi; start: işleme başlanan ilk mumun indeksi (öncesi sadece ısınma)."""
        pending: list[Order] = []
        for i, bar in enumerate(bars):
            if i >= start and not self.dead:
                if pending:
                    self._process(bar, pending)
                if self.pos:
                    f = abs(self.pos) * bar.c * FUND_PER_BAR
                    self.cash -= f
                    self.funding += f
                    if self._trade is not None:
                        self._trade["pnl"] -= f
            if i >= start:
                self.curve.append(max(self.equity(bar.c), 0.0))
            hesap = Hesap(self.pos, self.avg, self.equity(bar.c))
            orders = self.s.on_bar(bar, hesap)   # strateji yalnızca bu kapanmış mumu görür
            pending = list(orders or []) if (i + 1 >= start and not self.dead) else []
        if self.pos and not self.dead:  # dönem sonu: piyasa emriyle kapat
            last = bars[-1]
            px = last.c * (1 - SLIP) if self.pos > 0 else last.c * (1 + SLIP)
            self._fill(last, Order("market", -self.pos, tag="dönem sonu"), -self.pos, px, maker=False)
            self.curve[-1] = self.equity(last.c)
        return self
