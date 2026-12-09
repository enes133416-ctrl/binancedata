"""Candle-by-candle futures backtest engine (stdlib only).

Model
-----
* One position per symbol. A strategy returns, at a bar's close, a group of
  entry orders: the first one to fill cancels the others (OCO).
* Order type is inferred from where the level sits versus the last close:
  a buy above price is a stop (taker, slippage), a buy below price is a limit
  (maker, filled at the level); the same, mirrored, for sells.
* Inside a 1m candle the price path is assumed to be O->L->H->C for a green
  candle and O->H->L->C for a red one. If a position's stop-loss and
  take-profit could both be hit in the same candle, the stop wins
  (pessimistic, so results are not flattered by the missing tick data).
* Fees: maker on limit fills and limit take-profits, taker plus slippage on
  stop entries, stop-losses and forced exits. Funding is ignored (it has been
  0 on these contracts almost every 8h).
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Callable, Optional


@dataclass
class Order:
    side: str            # "long" | "short"
    price: float         # entry level
    tp: float            # take-profit price
    sl: float            # stop-loss price
    tag: str = ""
    max_bars: int = 0    # time stop after fill (0 = none)
    market: bool = False # fill at the next bar's open as a taker


@dataclass
class OrderGroup:
    orders: list[Order]
    margin: float        # USDT margin per order (only one fills)
    leverage: float
    expire_bars: int = 30


@dataclass
class Trade:
    symbol: str
    side: str
    tag: str
    entry_t: int
    exit_t: int
    entry: float
    exit: float
    qty: float
    pnl: float           # net, after fees
    fees: float
    reason: str
    equity_after: float = 0.0


@dataclass
class Config:
    maker_fee: float = 0.0002
    taker_fee: float = 0.0005
    slippage: float = 0.0002   # fraction of price on taker fills
    pessimistic: bool = True
    mmr: float = 0.025         # maintenance margin rate (liquidation check)


def _path(o: float, h: float, l: float, c: float) -> list[float]:
    return [o, l, h, c] if c >= o else [o, h, l, c]


def _first_cross(path: list[float], level: float, direction: str) -> Optional[int]:
    """Index of the segment in which price first reaches level.

    direction 'up' = price must rise to level, 'down' = fall to it.
    Returns -1 if the open is already beyond the level (gap fill at open).
    """
    if direction == "up" and path[0] >= level:
        return -1
    if direction == "down" and path[0] <= level:
        return -1
    for k in range(len(path) - 1):
        a, b = path[k], path[k + 1]
        if direction == "up" and a < level <= b:
            return k
        if direction == "down" and a > level >= b:
            return k
    return None


@dataclass
class _Pending:
    group: OrderGroup
    placed_close: float
    placed_i: int


@dataclass
class _Position:
    order: Order
    qty: float
    entry: float
    entry_i: int
    entry_t: int
    margin: float
    leverage: float
    fees: float


@dataclass
class Result:
    symbol: str
    start_equity: float
    equity: float
    trades: list[Trade] = field(default_factory=list)
    curve: list[tuple[int, float]] = field(default_factory=list)

    def stats(self) -> dict:
        tr = self.trades
        wins = [t for t in tr if t.pnl > 0]
        losses = [t for t in tr if t.pnl <= 0]
        peak, mdd = self.start_equity, 0.0
        eq = self.start_equity
        for t in tr:
            eq = t.equity_after
            peak = max(peak, eq)
            mdd = max(mdd, (peak - eq) / peak if peak else 0)
        gp = sum(t.pnl for t in wins)
        gl = -sum(t.pnl for t in losses)
        reasons: dict[str, int] = {}
        for t in tr:
            reasons[t.reason] = reasons.get(t.reason, 0) + 1
        return {
            "symbol": self.symbol,
            "trades": len(tr),
            "win_rate": round(100 * len(wins) / len(tr), 1) if tr else 0.0,
            "net_pnl": round(self.equity - self.start_equity, 2),
            "return_pct": round(100 * (self.equity / self.start_equity - 1), 2),
            "fees": round(sum(t.fees for t in tr), 2),
            "profit_factor": round(gp / gl, 2) if gl else (float("inf") if gp else 0.0),
            "max_drawdown_pct": round(100 * mdd, 2),
            "final_equity": round(self.equity, 2),
            "exits": reasons,
        }


Strategy = Callable[[int, list[dict], float], Optional[OrderGroup]]


def run(symbol: str, bars: list[dict], strategy: Strategy, equity: float = 100.0,
        cfg: Config | None = None, force_flat: Callable[[int], bool] | None = None,
        start: int = 0, end: int | None = None) -> Result:
    """Run strategy over bars[start:end]. strategy(i, bars, equity) is called at
    the close of bar i when flat with no pending orders; it may return an
    OrderGroup. Bars before start are history only (indicator warm-up).
    force_flat(t_ms) -> True closes positions / cancels orders at that bar's open."""
    cfg = cfg or Config()
    res = Result(symbol, equity, equity)
    pending: Optional[_Pending] = None
    pos: Optional[_Position] = None

    def close(i: int, price: float, reason: str, taker: bool) -> None:
        nonlocal pos, equity
        assert pos is not None
        if taker:
            price = price * (1 - cfg.slippage) if pos.order.side == "long" else price * (1 + cfg.slippage)
        fee = pos.qty * price * (cfg.taker_fee if taker else cfg.maker_fee)
        gross = (price - pos.entry) * pos.qty if pos.order.side == "long" else (pos.entry - price) * pos.qty
        fees = pos.fees + fee
        pnl = gross - fees
        equity += gross - fee  # entry fee already deducted at fill
        res.trades.append(Trade(symbol, pos.order.side, pos.order.tag, pos.entry_t, bars[i]["t"],
                                pos.entry, price, pos.qty, pnl, fees, reason, equity))
        pos = None

    def manage(i: int, path: list[float], start_seg: int, start_price: Optional[float]) -> None:
        """Check SL/TP/liquidation for the open position along path from start_seg."""
        assert pos is not None
        o = pos.order
        seg_path = path[start_seg:] if start_price is None else [start_price] + path[start_seg + 1:]
        if len(seg_path) < 2 and start_price is not None:
            return
        liq_move = 1 / pos.leverage - cfg.mmr
        liq = pos.entry * (1 - liq_move) if o.side == "long" else pos.entry * (1 + liq_move)
        sl_dir, tp_dir = ("down", "up") if o.side == "long" else ("up", "down")
        sl_k = _first_cross(seg_path, o.sl, sl_dir)
        tp_k = _first_cross(seg_path, o.tp, tp_dir)
        liq_k = _first_cross(seg_path, liq, sl_dir)
        if sl_k is not None and (tp_k is None or cfg.pessimistic or sl_k <= tp_k):
            if liq_k is not None and liq_k < sl_k:
                close(i, liq, "liquidation", True)
            else:
                fill = seg_path[0] if sl_k == -1 else o.sl
                close(i, fill, "stop_loss", True)
            return
        if tp_k is not None:
            fill = seg_path[0] if tp_k == -1 else o.tp
            close(i, fill, "take_profit", False)
            return

    end = len(bars) if end is None else end
    for i in range(start, end):
        b = bars[i]
        path = _path(b["o"], b["h"], b["l"], b["c"])

        if force_flat and force_flat(b["t"]):
            pending = None
            if pos is not None:
                close(i, b["o"], "session_close", True)

        # 1) pending entry orders
        if pending is not None and pos is None:
            g = pending.group
            best = None  # (segment, order, fill_price, taker)
            for od in g.orders:
                is_buy = od.side == "long"
                if od.market:
                    px = path[0] * (1 + cfg.slippage) if is_buy else path[0] * (1 - cfg.slippage)
                    best = (-1, od, px, True)
                    break
                above = od.price > pending.placed_close
                # buy above price = stop, buy below = limit; sell above = limit, sell below = stop
                taker = (is_buy and above) or (not is_buy and not above)
                k = _first_cross(path, od.price, "up" if above else "down")
                if k is None:
                    continue
                fill = path[0] if k == -1 else od.price
                if taker:
                    fill = fill * (1 + cfg.slippage) if is_buy else fill * (1 - cfg.slippage)
                if best is None or k < best[0]:
                    best = (k, od, fill, taker)
            if best is not None:
                k, od, fill, taker = best
                notional = g.margin * g.leverage
                qty = notional / fill
                fee = notional * (cfg.taker_fee if taker else cfg.maker_fee)
                equity -= fee
                pos = _Position(od, qty, fill, i, b["t"], g.margin, g.leverage, fee)
                pending = None
                # rest of this candle after the fill
                manage(i, path, max(k, 0), fill)
            elif i - pending.placed_i >= g.expire_bars:
                pending = None

        # 2) open position (bars after the entry bar)
        elif pos is not None:
            manage(i, path, 0, None)
            if pos is not None and pos.order.max_bars and i - pos.entry_i >= pos.order.max_bars:
                close(i, b["c"], "time_stop", True)

        # 3) new signal at this bar's close
        if pos is None and pending is None and equity > 1:
            g = strategy(i, bars, equity)
            if g is not None:
                pending = _Pending(g, b["c"], i)

        res.curve.append((b["t"], equity))

    if pos is not None:
        close(end - 1, bars[end - 1]["c"], "end_of_data", True)
    res.equity = equity
    return res
