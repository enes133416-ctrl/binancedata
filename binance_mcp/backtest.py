"""Range-breakout backtest ("gitgel" stratejisi) on Binance 1m candles.

Kural (kullanıcının tarifi):
  * Fiyat `window` mum boyunca en fazla `range_pct` % (binde 5) genişliğinde bir aralıkta
    gidip geliyorsa (üst ve alt kenara en az `min_touches` kez dokunmuşsa) aralık bulunur.
  * Aralığın tepesinin `offset` üstüne LONG, dibinin `offset` altına SHORT stop-giriş emri
    konur. Her biri anaparanın `alloc` (1/4) kadarı teminatla, `leverage` (10x) kaldıraçla.
  * Pozisyon teminata göre `tp_roi` % (25 %) kâra ulaşınca take-profit ile kapanır.
  * mode="oco":  bir emir dolunca karşı yönlü emir hemen iptal edilir.
    mode="both": iki emir de açık kalır (ikisi de dolabilir); biri TP olunca döngü biter,
                 karşı emir iptal edilir, dolmuşsa karşı pozisyon piyasa fiyatından kapatılır.
  * Stop-loss yoktur: ters giden pozisyon ya TP'ye döner ya da likide olur (teminat gider).
  * Döngü bitince yeni anaparayla (bileşik) yeni aralık aranır.

Mum içi sıra bilinmediği için standart OHLC yolu varsayılır: yeşil mum O->L->H->C,
kırmızı mum O->H->L->C. Önceki kapanıştan açılışa boşluk (gap) varsa stop emirleri açılıştan
dolar. Funding ücreti hesaba katılmaz (spot fiyat vadeli fiyatın yerine kullanılır).

Çalıştırma:
    python3 -m binance_mcp.backtest soxlb                 # veri indir + varsayılan + karşılaştırma
    python3 -m binance_mcp.backtest soxlb --mode both --window 60 --offset 0.02 --offset-mode pct
"""

from __future__ import annotations

import argparse
import csv
import gzip
import json
import os
import statistics
import sys
import time
from dataclasses import asdict, dataclass, field, replace
from typing import Any, Iterable

Candle = tuple[int, float, float, float, float]  # open_time ms, open, high, low, close
MINUTE = 60_000


# ----------------------------------------------------------------------------- params
@dataclass
class Params:
    capital: float = 1000.0
    range_pct: float = 0.5      # aralık genişliği <= %0.5 (binde 5)
    window: int = 30            # aralığı oluşturan mum sayısı (1m mumda 30 dk)
    min_touches: int = 2        # üst ve alt kenara en az kaç mum dokunmalı ("gitgel")
    touch_band: float = 0.15    # kenara "dokunma" sayılan bant, aralık genişliğinin oranı
    offset: float = 0.02        # emir, kenarın bu kadar dışına konur
    offset_mode: str = "abs"    # abs: fiyat birimi (0.02 $) | pct: yüzde (0.02 -> %0.02)
    alloc: float = 0.25         # her emir için anaparanın oranı (1/4)
    leverage: float = 10.0
    tp_roi: float = 25.0        # teminata göre % kâr hedefi
    mode: str = "oco"           # oco | both
    taker_fee: float = 0.05     # % (stop giriş, piyasa kapanış)
    maker_fee: float = 0.02     # % (TP limit emri)
    mmr: float = 0.5            # bakım teminatı oranı %, likidasyon fiyatı için
    order_ttl: int = 0          # dolmayan emirler kaç mum sonra iptal (0 = hiç)
    min_capital: float = 5.0    # bunun altında sistem durur (iflas)

    def label(self) -> str:
        off = f"{self.offset:g}$" if self.offset_mode == "abs" else f"%{self.offset:g}"
        return f"{self.mode} w{self.window} off{off}"


@dataclass
class Order:
    side: str          # long | short
    trigger: float
    margin: float


@dataclass
class Position:
    side: str
    entry: float
    qty: float
    margin: float
    tp: float
    liq: float
    open_t: int
    fee_in: float
    worst: float       # en kötü (ters yöndeki) fiyat


@dataclass
class Cycle:
    id: int
    top: float
    bot: float
    placed_i: int
    placed_t: int
    orders: list[Order] = field(default_factory=list)
    positions: list[Position] = field(default_factory=list)
    done: bool = False


# ----------------------------------------------------------------------------- engine
class Backtest:
    def __init__(self, candles: list[Candle], p: Params) -> None:
        self.c = candles
        self.p = p
        self.capital = p.capital
        self.trades: list[dict[str, Any]] = []
        self.cycles: list[dict[str, Any]] = []
        self.equity: list[tuple[int, float]] = [(candles[0][0], p.capital)] if candles else []
        self.bust = False

    # -- helpers
    def _offset(self, price: float) -> float:
        return self.p.offset if self.p.offset_mode == "abs" else price * self.p.offset / 100

    def _find_range(self, i: int, after: int) -> tuple[float, float] | None:
        w = self.p.window
        s = i - w + 1
        if s <= after or s < 0:
            return None
        win = self.c[s : i + 1]
        top = max(x[2] for x in win)
        bot = min(x[3] for x in win)
        if bot <= 0 or (top - bot) / bot * 100 > self.p.range_pct:
            return None
        band = (top - bot) * self.p.touch_band
        hi_touch = sum(1 for x in win if x[2] >= top - band)
        lo_touch = sum(1 for x in win if x[3] <= bot + band)
        if hi_touch < self.p.min_touches or lo_touch < self.p.min_touches:
            return None
        return top, bot

    def _open(self, cy: Cycle, order: Order, price: float, t: int) -> None:
        p = self.p
        qty = order.margin * p.leverage / price
        move = p.tp_roi / 100 / p.leverage
        if order.side == "long":
            tp, liq = price * (1 + move), price * (1 - 1 / p.leverage + p.mmr / 100)
        else:
            tp, liq = price * (1 - move), price * (1 + 1 / p.leverage - p.mmr / 100)
        fee = qty * price * p.taker_fee / 100
        cy.positions.append(Position(order.side, price, qty, order.margin, tp, liq, t, fee, price))
        cy.orders.remove(order)
        if p.mode == "oco":
            cy.orders.clear()

    def _close(self, cy: Cycle, pos: Position, price: float, t: int, reason: str) -> None:
        p = self.p
        sign = 1 if pos.side == "long" else -1
        if reason == "liq":
            gross, fee_out = -pos.margin, 0.0
            pos.worst = pos.liq
        else:
            gross = sign * (price - pos.entry) * pos.qty
            fee_out = pos.qty * price * (p.maker_fee if reason == "tp" else p.taker_fee) / 100
        pnl = gross - pos.fee_in - fee_out
        self.capital += pnl
        mae = sign * (pos.worst - pos.entry) / pos.entry * 100
        self.trades.append({
            "cycle": cy.id, "side": pos.side,
            "range_top": cy.top, "range_bot": cy.bot,
            "range_width_pct": round((cy.top - cy.bot) / cy.bot * 100, 4),
            "placed_time": cy.placed_t, "entry_time": pos.open_t, "entry": round(pos.entry, 6),
            "exit_time": t, "exit": round(price, 6), "exit_reason": reason,
            "margin": round(pos.margin, 4), "notional": round(pos.qty * pos.entry, 4),
            "pnl": round(pnl, 4), "fees": round(pos.fee_in + fee_out, 4),
            "roi_pct": round(pnl / pos.margin * 100, 3),
            "capital_after": round(self.capital, 4),
            "hold_min": round((t - pos.open_t) / MINUTE, 1),
            "mae_pct": round(mae, 3),
        })
        cy.positions.remove(pos)

    def _end_cycle(self, cy: Cycle, t: int, result: str) -> None:
        cy.done = True
        cy.orders.clear()
        self.cycles.append({"cycle": cy.id, "placed_time": cy.placed_t, "end_time": t, "result": result,
                            "capital": round(self.capital, 4)})
        self.equity.append((t, self.capital))
        if self.capital < self.p.min_capital:
            self.bust = True

    def _move(self, cy: Cycle, a: float, b: float, t: int, gap: bool) -> None:
        """Walk price from a to b, firing every order/TP/liquidation level crossed, nearest first."""
        if a == b:
            return
        up = b > a
        cur = a
        while not cy.done:
            events: list[tuple[float, str, Any]] = []
            for o in cy.orders:
                if (o.side == "long") == up:
                    events.append((o.trigger, "fill", o))
            for ps in cy.positions:
                if up:
                    events.append((ps.tp if ps.side == "long" else ps.liq, "tp" if ps.side == "long" else "liq", ps))
                else:
                    events.append((ps.tp if ps.side == "short" else ps.liq, "tp" if ps.side == "short" else "liq", ps))
            hits = [e for e in events if (cur < e[0] <= b if up else b <= e[0] < cur)]
            if not hits:
                break
            lvl = min(hits, key=lambda e: abs(e[0] - cur))[0]
            # same level: liquidations first (pessimistic), then fills, then take-profits
            order = {"liq": 0, "fill": 1, "tp": 2}
            for lv, kind, obj in sorted((e for e in hits if e[0] == lvl), key=lambda e: order[e[1]]):
                if cy.done:
                    break
                if kind == "fill" and obj in cy.orders:
                    self._open(cy, obj, b if gap else lv, t)
                elif kind == "liq" and obj in cy.positions:
                    self._close(cy, obj, lv, t, "liq")
                elif kind == "tp" and obj in cy.positions:
                    self._close(cy, obj, lv, t, "tp")
                    for other in list(cy.positions):   # mode=both: karşı pozisyon piyasadan kapanır
                        self._close(cy, other, lv, t, "closed_by_tp")
                    self._end_cycle(cy, t, "tp")
            if not cy.done and not cy.orders and not cy.positions:
                self._end_cycle(cy, t, "liq")
            cur = lvl
        if not cy.done:
            for ps in cy.positions:
                ps.worst = min(ps.worst, b) if ps.side == "long" else max(ps.worst, b)

    # -- main loop
    def run(self) -> "Backtest":
        c, p = self.c, self.p
        cy: Cycle | None = None
        after = -1          # yeni aralık bu mumdan sonraki mumlardan oluşmalı
        n_cycle = 0
        for i, (t, o, h, lo, cl) in enumerate(c):
            if self.bust:
                break
            if cy is None:
                rng = self._find_range(i, after)
                if rng:
                    top, bot = rng
                    margin = self.capital * p.alloc
                    n_cycle += 1
                    cy = Cycle(n_cycle, top, bot, i, t + MINUTE)
                    cy.orders = [Order("long", top + self._offset(top), margin),
                                 Order("short", bot - self._offset(bot), margin)]
                continue
            prev_close = c[i - 1][4]
            path = [o, lo, h, cl] if cl >= o else [o, h, lo, cl]
            self._move(cy, prev_close, o, t, gap=True)
            for a, b in zip(path, path[1:]):
                if cy.done:
                    break
                self._move(cy, a, b, t, gap=False)
            if not cy.done and p.order_ttl and not cy.positions and i - cy.placed_i >= p.order_ttl:
                self._end_cycle(cy, t, "expired")
            if cy.done:
                cy, after = None, i
        self.open_cycle = cy
        return self

    # -- results
    def summary(self, buy_hold: bool = True) -> dict[str, Any]:
        p, tr = self.p, self.trades
        wins = [x for x in tr if x["exit_reason"] == "tp"]
        liqs = [x for x in tr if x["exit_reason"] == "liq"]
        forced = [x for x in tr if x["exit_reason"] == "closed_by_tp"]
        eq = [e[1] for e in self.equity]
        peak, mdd = eq[0] if eq else p.capital, 0.0
        for v in eq:
            peak = max(peak, v)
            mdd = max(mdd, (peak - v) / peak * 100 if peak else 0)
        unreal = 0.0
        open_pos = []
        last = self.c[-1][4] if self.c else 0
        if self.open_cycle:
            for ps in self.open_cycle.positions:
                sign = 1 if ps.side == "long" else -1
                u = sign * (last - ps.entry) * ps.qty
                unreal += u
                open_pos.append({"side": ps.side, "entry": ps.entry, "entry_time": ps.open_t,
                                 "unrealized_pnl": round(u, 2), "liq": round(ps.liq, 4), "tp": round(ps.tp, 4)})
        holds = [x["hold_min"] for x in wins]
        out = {
            "params": asdict(p),
            "label": p.label(),
            "data_from": self.c[0][0] if self.c else None,
            "data_to": self.c[-1][0] if self.c else None,
            "candles": len(self.c),
            "start_capital": p.capital,
            "final_capital": round(self.capital, 2),
            "return_pct": round((self.capital / p.capital - 1) * 100, 2),
            "max_drawdown_pct": round(mdd, 2),
            "cycles": len(self.cycles),
            "cycles_tp": sum(1 for x in self.cycles if x["result"] == "tp"),
            "cycles_liq": sum(1 for x in self.cycles if x["result"] == "liq"),
            "cycles_expired": sum(1 for x in self.cycles if x["result"] == "expired"),
            "trades": len(tr),
            "tp_trades": len(wins),
            "liquidations": len(liqs),
            "closed_by_tp": len(forced),
            "win_rate_pct": round(len(wins) / len(tr) * 100, 2) if tr else None,
            "gross_profit": round(sum(x["pnl"] for x in tr if x["pnl"] > 0), 2),
            "gross_loss": round(sum(x["pnl"] for x in tr if x["pnl"] < 0), 2),
            "fees_paid": round(sum(x["fees"] for x in tr), 2),
            "median_hold_min_tp": round(statistics.median(holds), 1) if holds else None,
            "max_hold_min_tp": max(holds) if holds else None,
            "worst_mae_pct_of_winners": min((x["mae_pct"] for x in wins), default=None),
            "bust": self.bust,
            "open_positions_at_end": open_pos,
            "pending_cycle_at_end": bool(self.open_cycle and not self.open_cycle.positions),
            "equity_incl_unrealized": round(self.capital + unreal, 2),
        }
        if buy_hold and self.c:
            out["buy_hold_pct"] = round((self.c[-1][4] / self.c[0][1] - 1) * 100, 2)
        return out


def run_backtest(candles: list[Candle], params: Params | None = None) -> Backtest:
    return Backtest(candles, params or Params()).run()


# ----------------------------------------------------------------------------- data
def download_candles(symbol: str, interval: str = "1m", market: str = "spot",
                     cache: str | None = None, start_ms: int = 0) -> list[Candle]:
    """Download the full kline history (and append new candles to a gzip CSV cache)."""
    from . import market as md
    from .client import client

    rows: list[Candle] = []
    if cache and os.path.exists(cache):
        with gzip.open(cache, "rt") as fh:
            for r in csv.reader(fh):
                rows.append((int(r[0]), float(r[1]), float(r[2]), float(r[3]), float(r[4])))
        start_ms = rows[-1][0] + 1 if rows else start_ms
    path = md.PATHS[market]["klines"]
    per_req = 1000 if market == "spot" else 1500
    now = int(time.time() * 1000)
    cursor = start_ms
    new: list[Candle] = []
    while True:
        batch = client.get(market, path, {"symbol": symbol, "interval": interval,
                                          "startTime": cursor, "limit": per_req})
        if not batch:
            break
        for k in batch:
            if k[6] < now:  # yalnız kapanmış mumlar
                new.append((int(k[0]), float(k[1]), float(k[2]), float(k[3]), float(k[4])))
        cursor = batch[-1][6] + 1
        if len(batch) < per_req:
            break
    rows.extend(new)
    if cache and new:
        os.makedirs(os.path.dirname(cache) or ".", exist_ok=True)
        with gzip.open(cache, "wt", newline="") as fh:
            w = csv.writer(fh)
            for r in rows:
                w.writerow(r)
    return rows


# ----------------------------------------------------------------------------- output
def _fmt(ms: int | None) -> str:
    from .market import fmt_time
    return fmt_time(ms) if ms else "-"


def write_trades_csv(bt: Backtest, path: str) -> None:
    cols = ["cycle", "side", "range_top", "range_bot", "range_width_pct", "placed_time", "entry_time",
            "entry", "exit_time", "exit", "exit_reason", "margin", "notional", "pnl", "fees", "roi_pct",
            "capital_after", "hold_min", "mae_pct"]
    with open(path, "w", newline="") as fh:
        w = csv.writer(fh)
        w.writerow(cols)
        for x in bt.trades:
            w.writerow([_fmt(x[k]) if k.endswith("_time") else x[k] for k in cols])


def render_equity(bt: Backtest, title: str, width: int = 1280, height: int = 720) -> bytes:
    """Two panels: price (1m close, downsampled) with entries, and the realized equity curve."""
    from .chart import AXIS_TEXT, DOWN, GRID, LINE_COLORS, TITLE, UP, Canvas, _fmt_price, _nice_step

    cv = Canvas(width, height)
    left, right, top, bottom, gapy = 12, 120, 44, 36, 26
    plot_w = width - left - right
    usable = height - top - bottom - gapy
    ph = int(usable * 0.55)
    eh = usable - ph
    c = bt.c
    t0, t1 = c[0][0], c[-1][0]
    span_t = max(1, t1 - t0)

    def x_of(t: int) -> int:
        return left + int((t - t0) / span_t * (plot_w - 1))

    def panel(y0: int, h: int, series: list[tuple[int, float]], color, label: str, step_line: bool):
        lo_v = min(v for _, v in series)
        hi_v = max(v for _, v in series)
        if hi_v == lo_v:
            hi_v, lo_v = hi_v * 1.01 + 1e-9, lo_v * 0.99
        pad = (hi_v - lo_v) * 0.05
        lo_v, hi_v = lo_v - pad, hi_v + pad

        def y_of(v: float) -> int:
            return y0 + int((hi_v - v) / (hi_v - lo_v) * (h - 1))

        stp = _nice_step(hi_v - lo_v, 6)
        g = (int(lo_v / stp) + 1) * stp
        while g < hi_v:
            y = y_of(g)
            cv.dashed_hline(left, left + plot_w, y, GRID)
            cv.text(left + plot_w + 8, y - 6, _fmt_price(g, hi_v - lo_v), AXIS_TEXT, 2)
            g += stp
        prev = None
        for t, v in series:
            pt = (x_of(t), y_of(v))
            if prev:
                if step_line:
                    cv.line(prev[0], prev[1], pt[0], prev[1], color, 2)
                    cv.line(pt[0], prev[1], pt[0], pt[1], color, 2)
                else:
                    cv.line(prev[0], prev[1], pt[0], pt[1], color, 1)
            prev = pt
        if step_line and prev:
            cv.line(prev[0], prev[1], left + plot_w, prev[1], color, 2)
        cv.text(left + 6, y0 + 4, label, TITLE, 2)
        return y_of

    stride = max(1, len(c) // plot_w)
    price = [(x[0], x[4]) for x in c[::stride]]
    y_price = panel(top, ph, price, LINE_COLORS[1], "FIYAT", False)
    for tr in bt.trades:
        col = UP if tr["exit_reason"] == "tp" else DOWN
        x, y = x_of(tr["entry_time"]), y_price(tr["entry"])
        cv.rect(x - 2, y - 2, x + 2, y + 2, col)
    eq = bt.equity + [(t1, bt.capital)]
    panel(top + ph + gapy, eh, eq, LINE_COLORS[0], "ANAPARA (USD)", True)
    cv.text(left, 12, title, TITLE, 2)
    for k in range(5):
        t = t0 + span_t * k // 4
        s = _fmt(t)[:10]
        x = min(max(left, x_of(t) - Canvas.text_width(s) // 2), width - right - Canvas.text_width(s))
        cv.text(x, height - bottom + 12, s, AXIS_TEXT, 2)
    return cv.png()


def _table(rows: Iterable[dict[str, Any]]) -> str:
    head = ("| Varyant | Son anapara | Getiri % | Max DD % | TP | Likidasyon | Zorla kapanan | Kazanma % "
            "| İflas |\n|---|---:|---:|---:|---:|---:|---:|---:|:-:|\n")
    body = ""
    for s in rows:
        body += (f"| {s['label']} | {s['final_capital']:.2f} | {s['return_pct']:.2f} | {s['max_drawdown_pct']:.2f} "
                 f"| {s['tp_trades']} | {s['liquidations']} | {s['closed_by_tp']} | "
                 f"{s['win_rate_pct'] if s['win_rate_pct'] is not None else '-'} | {'evet' if s['bust'] else '-'} |\n")
    return head + body


def write_report(symbol: str, outdir: str, main: list[tuple[Backtest, dict]], grid: list[dict]) -> str:
    first = main[0][1]
    lines = [
        f"# {symbol} gitgel (aralık kırılımı) backtest",
        "",
        f"- Veri: Binance spot {symbol} 1 dakikalık mumlar, {_fmt(first['data_from'])} -> "
        f"{_fmt(first['data_to'])} ({first['candles']} mum)",
        f"- Al-tut (aynı dönem): %{first.get('buy_hold_pct')}",
        "- Kurallar: aralık genişliği <= %0.5; tepe+offset LONG, dip-offset SHORT stop emri; her biri anaparanın "
        "1/4'ü, 10x; teminata göre %25 kârda TP; stop-loss yok (ters giden pozisyon likide olabilir); "
        "her döngü yeni anaparayla.",
        "- `oco`: bir emir dolunca karşı emir iptal. `both`: iki emir de bekler; biri TP olunca karşı emir iptal, "
        "dolmuşsa karşı pozisyon piyasadan kapatılır.",
        "- Ücretler: giriş/piyasa kapanış %0.05 taker, TP %0.02 maker. Funding dahil değil. "
        "Mum içi sıra: yeşil mum O-L-H-C, kırmızı mum O-H-L-C.",
        "",
        "## Ana sonuçlar",
        "",
        _table(s for _, s in main),
    ]
    for bt, s in main:
        lines += [f"### {s['label']}", "",
                  f"- Döngü: {s['cycles']} (TP {s['cycles_tp']}, likidasyonla biten {s['cycles_liq']})",
                  f"- Brüt kâr {s['gross_profit']} $, brüt zarar {s['gross_loss']} $, ödenen ücret {s['fees_paid']} $",
                  f"- TP'ye kadar medyan süre {s['median_hold_min_tp']} dk, en uzun {s['max_hold_min_tp']} dk",
                  f"- Kazanan işlemlerde en kötü ters hareket %{s['worst_mae_pct_of_winners']}",
                  f"- Dönem sonu açık pozisyon: {s['open_positions_at_end'] or 'yok'}; "
                  f"gerçekleşmemiş dahil anapara {s['equity_incl_unrealized']} $",
                  ""]
    lines += ["## Duyarlılık (pencere, offset, mod)", "",
              "Pencere = aralığı oluşturan 1 dk mum sayısı. Offset: `$` fiyat birimi, `%` yüzde.", "",
              _table(sorted(grid, key=lambda s: -s["final_capital"])),
              "Bu bir geçmiş veri analizidir, yatırım tavsiyesi değildir."]
    text = "\n".join(lines) + "\n"
    with open(os.path.join(outdir, "REPORT.md"), "w") as fh:
        fh.write(text)
    return text


# ----------------------------------------------------------------------------- cli
def main(argv: list[str] | None = None) -> int:
    from .market import normalize_symbol

    ap = argparse.ArgumentParser(prog="backtest", description="Gitgel aralık kırılımı backtest'i")
    ap.add_argument("symbol", nargs="?", default="SOXLB")
    ap.add_argument("--market", default="spot")
    ap.add_argument("--capital", type=float, default=1000)
    ap.add_argument("--range-pct", type=float, default=0.5)
    ap.add_argument("--window", type=int, default=30)
    ap.add_argument("--min-touches", type=int, default=2)
    ap.add_argument("--offset", type=float, default=0.02)
    ap.add_argument("--offset-mode", choices=["abs", "pct"], default="abs")
    ap.add_argument("--alloc", type=float, default=0.25)
    ap.add_argument("--leverage", type=float, default=10)
    ap.add_argument("--tp-roi", type=float, default=25)
    ap.add_argument("--mode", choices=["oco", "both", "all"], default="all")
    ap.add_argument("--order-ttl", type=int, default=0)
    ap.add_argument("--no-grid", action="store_true", help="duyarlılık tablosunu atla")
    ap.add_argument("--data-dir", default="backtest/data")
    ap.add_argument("--out", default="backtest/results")
    a = ap.parse_args(argv)

    sym = normalize_symbol(a.symbol)
    cache = os.path.join(a.data_dir, f"{sym}_1m_{a.market}.csv.gz")
    candles = download_candles(sym, "1m", a.market, cache)
    if not candles:
        print("veri yok", file=sys.stderr)
        return 1
    base = Params(capital=a.capital, range_pct=a.range_pct, window=a.window, min_touches=a.min_touches,
                  offset=a.offset, offset_mode=a.offset_mode, alloc=a.alloc, leverage=a.leverage,
                  tp_roi=a.tp_roi, order_ttl=a.order_ttl)
    outdir = os.path.join(a.out, sym)
    os.makedirs(outdir, exist_ok=True)

    modes = ["oco", "both"] if a.mode == "all" else [a.mode]
    main_runs = []
    for m in modes:
        p = replace(base, mode=m)
        bt = run_backtest(candles, p)
        s = bt.summary()
        tag = f"{m}_w{p.window}_{p.offset_mode}{p.offset:g}"
        write_trades_csv(bt, os.path.join(outdir, f"trades_{tag}.csv"))
        with open(os.path.join(outdir, f"summary_{tag}.json"), "w") as fh:
            json.dump(s, fh, ensure_ascii=False, indent=1)
        with open(os.path.join(outdir, f"equity_{tag}.png"), "wb") as fh:
            fh.write(render_equity(bt, f"{sym} {p.label()}  BASLANGIC {p.capital:g}  SON {s['final_capital']:g} USD"))
        main_runs.append((bt, s))

    grid = []
    if not a.no_grid:
        for m in ("oco", "both"):
            for w in (15, 30, 60, 120):
                for off, om in ((0.02, "abs"), (0.02, "pct"), (2.0, "pct")):
                    s = run_backtest(candles, replace(base, mode=m, window=w, offset=off, offset_mode=om)).summary()
                    s.pop("open_positions_at_end", None)
                    grid.append(s)
        with open(os.path.join(outdir, "grid.json"), "w") as fh:
            json.dump(grid, fh, ensure_ascii=False, indent=1)
    write_report(sym, outdir, main_runs, grid)
    print(json.dumps([s for _, s in main_runs], ensure_ascii=False, indent=1))
    print(f"\nKaydedildi: {outdir}/", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
