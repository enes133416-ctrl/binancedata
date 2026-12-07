"""SOXL futures coach: a short-term risk + discipline check for one leveraged symbol.

Made for scalping SOXLUSDT (USD-M perpetual on the 3x semiconductor ETF) with
10x-20x isolated leverage, but works for any symbol. One call answers:

* direction: the same flow / order book / momentum score as scan_watchlist,
* where price can go in the next 1, 2 and 5 minutes (empirical, from the
  last hours of 1m candles: typical and "bad" moves),
* volatility regime and recent spikes,
* short / long squeeze risk (funding, open interest, long/short ratios),
* the US stock-market session (SOXL's underlying only trades in US hours),
* for 3x..20x: liquidation distance, chance of being liquidated within 15/60
  minutes and the highest leverage that survives the recent shocks,
* discipline (mentor) rules: after 2 liquidations a day, stop,
* if a position is given: its liquidation price and what to do with it.

Then a single verdict: DUR (stop), BEKLE (wait), DİKKATLİ GİR (small) or UYGUN.
Analysis only, not financial advice.
"""

from __future__ import annotations

import math
import time
from datetime import datetime, timedelta, timezone
from typing import Any
from zoneinfo import ZoneInfo

from . import indicators as ind
from . import signals as sg
from .client import BinanceError, client
from .market import PATHS, TZ, TZ_LABEL, fmt_time, n

NY = ZoneInfo("America/New_York")
LEVERAGES = (3, 5, 10, 15, 20)
HORIZONS = (1, 2, 5, 15)
SHOCK_HORIZONS = (15, 60, 120)  # worst moves over the whole loaded day (~16 h of 1m candles)
SPIKE_MULT = 3.0  # a 1m candle this many times the median 1m range is a spike


# ----------------------------------------------------------------- helpers
def _pctl(values: list[float], q: float) -> float:
    if not values:
        return 0.0
    v = sorted(values)
    pos = (len(v) - 1) * q
    lo = math.floor(pos)
    hi = min(lo + 1, len(v) - 1)
    return v[lo] + (v[hi] - v[lo]) * (pos - lo)


def _median(values: list[float]) -> float:
    return _pctl(values, 0.5)


def excursions(k: list[dict], h: int) -> tuple[list[float], list[float]]:
    """For every window of h consecutive candles: max % rise and max % drop from the window's open."""
    ups, dns = [], []
    for i in range(len(k) - h + 1):
        w = k[i:i + h]
        o = w[0]["o"]
        if o <= 0:
            continue
        ups.append((max(x["h"] for x in w) / o - 1) * 100)
        dns.append((1 - min(x["l"] for x in w) / o) * 100)
    return ups, dns


def sigma_per_min(k: list[dict]) -> float:
    """Std-dev of 1m log returns, in %."""
    r = [math.log(b["c"] / a["c"]) for a, b in zip(k, k[1:]) if a["c"] > 0 and b["c"] > 0]
    if len(r) < 2:
        return 0.0
    m = sum(r) / len(r)
    return math.sqrt(sum((x - m) ** 2 for x in r) / (len(r) - 1)) * 100


def p_touch(dist_pct: float, sigma_pct: float, minutes: float) -> float:
    """Chance that a random walk touches a level dist_pct away within `minutes` (reflection principle).
    Real crypto moves have fat tails, so read it as a lower bound."""
    if dist_pct <= 0:
        return 1.0
    if sigma_pct <= 0 or minutes <= 0:
        return 0.0
    z = math.log(1 + dist_pct / 100) * 100 / (sigma_pct * math.sqrt(minutes))
    return min(1.0, 2 * (1 - 0.5 * (1 + math.erf(z / math.sqrt(2)))))


def liq_move_pct(lev: float, mmr_pct: float) -> float:
    """Approx. adverse move (%) that liquidates an isolated position opened at `lev`."""
    return max(0.0, (1 / lev - mmr_pct / 100) * 100)


def _hm(dt: datetime) -> str:
    return dt.astimezone(TZ).strftime("%H:%M")


# ----------------------------------------------------------------- session
_HOT = (  # (start ET, end ET, reason) on US weekdays
    ((8, 25), (8, 50), "ABD makro veri saati (08:30 ET: enflasyon, istihdam, GSYH...)"),
    ((9, 25), (10, 15), "ABD borsası açılışı: günün en sert dakikaları"),
    ((13, 55), (14, 45), "Fed/FOMC açıklama saati (14:00 ET, toplantı günlerinde çok sert)"),
    ((15, 45), (16, 5), "ABD kapanışı: pozisyon kapatmaları, ani mumlar"),
    ((16, 0), (16, 45), "Kapanış sonrası bilançolar (NVDA, AMD, AVGO, MU, TSM...)"),
)
_HOT_SUNDAY = (  # Sunday evening ET: the weekend token price meets real prices again
    ((17, 55), (18, 45), "ABD endeks vadelileri haftalık açılışı (18:00 ET): hafta sonu fiyatı gerçek piyasayla buluşur"),
    ((19, 55), (20, 45), "ABD gece seansı açılışı (20:00 ET): dayanak hisseler yeniden işlem görür, tokenize fiyat "
                         "sert düzeltebilir (6-7 Aralık 2026: 10 dk'da -%8)"),
)


def us_session(now: datetime | None = None) -> dict[str, Any]:
    """Where we are in the US stock-market week (SOXL's underlying), with local times."""
    now = now or datetime.now(timezone.utc)
    et = now.astimezone(NY)
    wd, mins = et.weekday(), et.hour * 60 + et.minute
    day = et.replace(hour=0, minute=0, second=0, microsecond=0)

    def at(h: int, m: int) -> datetime:
        return day + timedelta(hours=h, minutes=m)

    weekend = wd == 5 or wd == 6 or (wd == 4 and mins >= 20 * 60) or (wd == 0 and mins < 4 * 60)
    if weekend:
        phase = "hafta sonu: ABD borsası kapalı"
    elif mins < 4 * 60 or mins >= 20 * 60:
        phase = "gece: ABD borsası kapalı (sadece kripto akışı)"
    elif mins < 9 * 60 + 30:
        phase = "ABD açılış öncesi (pre-market)"
    elif mins < 16 * 60:
        phase = "ABD borsası açık (normal seans)"
    else:
        phase = "ABD kapanış sonrası (after-hours)"
    hot, upcoming = [], []
    windows = _HOT if not weekend and wd < 5 else _HOT_SUNDAY if wd == 6 else ()
    if windows:
        for (sh, sm), (eh, em), why in windows:
            s, e = at(sh, sm), at(eh, em)
            if s <= et < e:
                hot.append(f"{why} [{_hm(s)}-{_hm(e)} {TZ_LABEL}]")
            elif et < s and (s - et) <= timedelta(minutes=45):
                upcoming.append(f"{int((s - et).total_seconds() // 60)} dk sonra: {why} [{_hm(s)} {TZ_LABEL}]")
    open_l, close_l = _hm(at(9, 30)), _hm(at(16, 0))
    notes = [f"ABD seansı yerel saatle {open_l}-{close_l} ({TZ_LABEL}); yaz/kış saati değişince kayar."]
    if weekend or "gece" in phase:
        notes.append("Dayanak (SOXL ETF) işlem görmüyor: fiyat sadece kripto tarafında oluşuyor, likidite ince, "
                     "ani iğneler ve açılışta boşluk (gap) riski yüksek.")
    return {"et_time": et.strftime("%a %H:%M ET"), "phase": phase, "weekend": weekend,
            "us_regular_hours_local": f"{open_l}-{close_l}", "hot_window_now": hot, "hot_window_soon": upcoming,
            "notes": notes}


# ----------------------------------------------------------------- data
def _resolve(symbol: str) -> tuple[str, str, float, list[str]]:
    base = symbol.upper().strip().replace("/", "").replace("-", "")
    for q in ("USDT", "PERP"):
        base = base.removesuffix(q)
    notes: list[str] = []
    try:
        info = client.get("futures", "/fapi/v1/exchangeInfo", cache_ttl=3600)
        for cand in (f"{base}USDT", f"1000{base}USDT"):
            m = next((x for x in info["symbols"] if x["symbol"] == cand and x.get("contractType") == "PERPETUAL"
                      and x.get("status") == "TRADING"), None)
            if m:
                return m["symbol"], "futures", sg._tick(m), notes
        notes.append(f"{base}USDT vadeli kontratı bulunamadı, spot veri kullanıldı.")
    except BinanceError as exc:
        notes.append("Vadeli veriye ulaşılamadı (bu sunucu Binance'in engellediği bir ülkede olabilir, HTTP 451). "
                     f"Fonlama/OI/long-short oranı yok. Ayrıntı: {exc}")
    for cand in (f"{base}USDT", f"{base}BUSDT"):
        try:
            info = client.get("spot", "/api/v3/exchangeInfo", {"symbol": cand}, cache_ttl=3600)
            m = info["symbols"][0]
            if m.get("status") == "TRADING":
                if cand != f"{base}USDT":
                    notes.append(f"VEKİL VERİ: {cand} spot paritesi kullanılıyor ({base}'yi izleyen token varsayıldı). "
                                 "Yüzde hareketler ve volatilite için iyi bir vekildir ama fiyat seviyeleri vadeliyle "
                                 "birebir aynı olmayabilir; "
                                 "vadeli fiyatını ref_price olarak verirsen seviyeler ona göre ölçeklenir.")
                return m["symbol"], "spot", sg._tick(m), notes
        except (BinanceError, IndexError, KeyError):
            continue
    raise BinanceError(f"{base} için ne vadeli ne spot parite bulunamadı. " + " ".join(notes))


def _futures_extras(sym: str) -> dict[str, Any]:
    out: dict[str, Any] = {}

    def series(path: str, key: str, limit: int = 7) -> list[float] | None:
        try:
            d = client.get("futures", path, {"symbol": sym, "period": "5m", "limit": limit})
            return [float(x[key]) for x in d] or None
        except (BinanceError, KeyError, ValueError, TypeError):
            return None

    out["oi_usd"] = series("/futures/data/openInterestHist", "sumOpenInterestValue")
    out["ls_accounts"] = series("/futures/data/globalLongShortAccountRatio", "longShortRatio")
    out["ls_top_positions"] = series("/futures/data/topLongShortPositionRatio", "longShortRatio")
    out["taker_buy_sell"] = series("/futures/data/takerlongshortRatio", "buySellRatio", 3)
    try:
        prem = client.get("futures", "/fapi/v1/premiumIndex", {"symbol": sym})
        out["mark"] = float(prem["markPrice"])
        out["index"] = float(prem["indexPrice"])
        out["next_funding"] = fmt_time(prem["nextFundingTime"])
    except (BinanceError, KeyError, ValueError):
        pass
    return out


def load(symbol: str) -> dict[str, Any]:
    sym, m, tick, notes = _resolve(symbol)
    coin = sg._load(sym, m, tick)
    coin["k1_long"] = sg._k(client.get(m, PATHS[m]["klines"], {"symbol": sym, "interval": "1m", "limit": 1000}))
    coin["notes"] = notes
    if m == "futures":
        coin["fx"] = _futures_extras(sym)
    return coin


# ----------------------------------------------------------------- analysis
def squeeze_risk(pch15: float, atr5: float, funding: float | None, oi_chg30: float | None,
                 ls_acc: float | None, ls_top: float | None, taker: float | None) -> dict[str, Any]:
    """Points for a short squeeze (price ripped up against shorts) and a long squeeze (the mirror)."""
    sq: dict[str, list[str]] = {"short": [], "long": []}
    if funding is not None:
        if funding < 0:
            sq["short"].append(f"fonlama negatif (%{funding * 100:.4f}): kalabalık short")
        if funding < -0.0003:
            sq["short"].append("fonlama çok negatif")
        if funding > 0.0003:
            sq["long"].append(f"fonlama yüksek pozitif (%{funding * 100:.4f}): kalabalık long")
        if funding > 0.0008:
            sq["long"].append("fonlama aşırı pozitif")
    if ls_acc is not None:
        if ls_acc < 0.9:
            sq["short"].append(f"hesapların çoğu short (L/S {ls_acc:.2f})")
        if ls_acc > 2.0:
            sq["long"].append(f"hesapların çoğu long (L/S {ls_acc:.2f})")
    if ls_top is not None and ls_acc is not None:
        if ls_top > 1.1 and ls_acc < 1:
            sq["short"].append("büyük oyuncular long, kalabalık short (ters köşe kurulumu)")
        if ls_top < 0.9 and ls_acc > 1.3:
            sq["long"].append("büyük oyuncular short, kalabalık long")
    move = pch15 / atr5 if atr5 > 0 else 0.0
    if move > 1.0:
        sq["short"].append(f"son 15 dk fiyat sert yukarı (%{pch15:+.2f})")
    if move < -1.0:
        sq["long"].append(f"son 15 dk fiyat sert aşağı (%{pch15:+.2f})")
    if taker is not None:
        if taker > 1.25:
            sq["short"].append(f"agresif alıcılar baskın (taker al/sat {taker:.2f})")
        if taker < 0.8:
            sq["long"].append(f"agresif satıcılar baskın (taker al/sat {taker:.2f})")
    if oi_chg30 is not None and abs(oi_chg30) > 2:
        if pch15 > 0:
            sq["short"].append(f"yükselişte OI %{oi_chg30:+.1f} (30 dk): yakıt birikiyor")
        else:
            sq["long"].append(f"düşüşte OI %{oi_chg30:+.1f} (30 dk): yakıt birikiyor")

    def level(pts: int) -> str:
        return "yüksek" if pts >= 4 else "orta" if pts >= 2 else "düşük"

    return {"short_squeeze": {"level": level(len(sq["short"])), "points": len(sq["short"]), "why": sq["short"]},
            "long_squeeze": {"level": level(len(sq["long"])), "points": len(sq["long"]), "why": sq["long"]}}


def _side(side: str | None) -> str | None:
    if not side:
        return None
    s = side.strip().upper()
    if s in ("LONG", "L", "BUY", "AL", "UZUN"):
        return "LONG"
    if s in ("SHORT", "S", "SELL", "SAT", "KISA"):
        return "SHORT"
    raise ValueError(f"side 'LONG' veya 'SHORT' olmalı, '{side}' anlaşılamadı")


def analyze(coin: dict[str, Any], now_ms: float, side: str | None = None, leverage: float | None = None,
            entry_price: float | None = None, ref_price: float | None = None, liquidations_today: int = 0,
            losses_in_a_row: int = 0, trades_today: int = 0, mmr_pct: float = 1.0,
            session: dict[str, Any] | None = None) -> dict[str, Any]:
    side = _side(side)
    s = dict(sg.DEFAULTS)
    ev = sg.evaluate(coin, s, now_ms)
    if not ev.get("ready"):
        raise BinanceError(f"{coin['sym']}: analiz için yeterli veri yok ({ev.get('why')}).")
    last = coin["last"]
    scale = (ref_price / last) if ref_price and coin["market"] == "spot" else 1.0
    px = last * scale
    tick = coin.get("tick") or 0.0
    dec = max(0, min(10, -math.floor(math.log10(tick)))) if tick > 0 else None

    def P(x: float) -> float:
        return round(x * scale, dec) if dec is not None else n(x * scale, 8)

    # ---- volatility & ranges (closed 1m candles only)
    k = [c for c in coin["k1_long"] if c["t"] + 60000 <= now_ms] or coin["k1_long"][:-1]
    recent, base, day = k[-60:], k[-240:], k
    tr = [(c["h"] - c["l"]) / c["o"] * 100 for c in base if c["o"] > 0]
    med_tr = _median(tr)
    atr1 = ev["atr1_pct"]
    regime_ratio = atr1 / med_tr if med_tr > 0 else 1.0
    regime = ("ölü / çok sakin" if regime_ratio < 0.6 else "sakin" if regime_ratio < 0.9 else
              "normal" if regime_ratio < 1.4 else "hareketli" if regime_ratio < 2.2 else "çılgın (spike modu)")
    spikes = []
    for c in k[-30:]:
        r = (c["h"] - c["l"]) / c["o"] * 100 if c["o"] else 0
        if med_tr > 0 and r >= SPIKE_MULT * med_tr:
            spikes.append({"time": fmt_time(c["t"]), "range_pct": round(r, 3),
                           "dir": "yukarı" if c["c"] >= c["o"] else "aşağı", "x_normal": round(r / med_tr, 1),
                           "min_ago": round((now_ms - c["t"]) / 60000)})
    sig = max(sigma_per_min(recent), sigma_per_min(base))
    ranges, shock = {}, {}
    for h in HORIZONS:
        u_r, d_r = excursions(recent, h)
        u_b, d_b = excursions(base, h)
        up_t, dn_t = max(_median(u_r), _median(u_b)), max(_median(d_r), _median(d_b))
        up_b, dn_b = max(_pctl(u_r, 0.9), _pctl(u_b, 0.9)), max(_pctl(d_r, 0.9), _pctl(d_b, 0.9))
        ranges[f"{h}m"] = {
            "up_typical_pct": round(up_t, 3), "down_typical_pct": round(dn_t, 3),
            "up_bad_pct": round(up_b, 3), "down_bad_pct": round(dn_b, 3),
            "high_typical": P(last * (1 + up_t / 100)), "low_typical": P(last * (1 - dn_t / 100)),
            "high_bad": P(last * (1 + up_b / 100)), "low_bad": P(last * (1 - dn_b / 100)),
        }
    for h in SHOCK_HORIZONS:
        u_d, d_d = excursions(day, h)
        shock[h] = {"up": max(u_d, default=0.0), "down": max(d_d, default=0.0)}
    hours = round(len(day) / 60, 1)
    k15 = coin["k"]["15m"]
    pch15 = (last - k15[-1]["o"]) / k15[-1]["o"] * 100 if k15 and k15[-1]["o"] else 0.0
    big_up = max(k[-60:], key=lambda c: c["c"] / c["o"] if c["o"] else 0)
    big_dn = min(k[-60:], key=lambda c: c["c"] / c["o"] if c["o"] else 0)

    # ---- futures crowd / squeeze
    fx = coin.get("fx") or {}
    oi = fx.get("oi_usd")
    oi_chg30 = (oi[-1] - oi[0]) / oi[0] * 100 if oi and len(oi) >= 2 and oi[0] else None
    ls_acc = (fx.get("ls_accounts") or [None])[-1]
    ls_top = (fx.get("ls_top_positions") or [None])[-1]
    taker = (fx.get("taker_buy_sell") or [None])[-1]
    funding = coin.get("funding")
    sq = squeeze_risk(pch15, ev["atr5_pct"], funding, oi_chg30, ls_acc, ls_top, taker)
    crowd = None
    if coin["market"] == "futures":
        crowd = {"funding_pct": round(funding * 100, 5) if funding is not None else None,
                 "next_funding": fx.get("next_funding"),
                 "mark_vs_index_pct": round((fx["mark"] / fx["index"] - 1) * 100, 3) if fx.get("index") else None,
                 "oi_change_30m_pct": round(oi_chg30, 2) if oi_chg30 is not None else None,
                 "long_short_accounts": n(ls_acc, 4) if ls_acc is not None else None,
                 "top_traders_long_short_positions": n(ls_top, 4) if ls_top is not None else None,
                 "taker_buy_sell_5m": n(taker, 4) if taker is not None else None}

    # ---- leverage table
    session = session or us_session(datetime.fromtimestamp(now_ms / 1000, timezone.utc))
    adverse = {"LONG": "down", "SHORT": "up"}

    def worst(h: int) -> float:
        d = shock[h]
        return d[adverse[side]] if side else max(d["up"], d["down"])

    lev_rows, safe_levs = [], []
    for lev in LEVERAGES:
        lm = liq_move_pct(lev, mmr_pct)
        p15, p60 = p_touch(lm, sig, 15), p_touch(lm, sig, 60)
        surv15, surv60 = lm >= 1.5 * worst(15), lm > worst(60)
        safe = surv15 and surv60 and p60 < 0.03
        if safe:
            safe_levs.append(lev)
        lev_rows.append({"leverage": f"{lev}x", "liquidation_move_pct": round(lm, 2),
                         "liq_price_if_long_now": P(last * (1 - lm / 100)),
                         "liq_price_if_short_now": P(last * (1 + lm / 100)),
                         "p_liq_15m_pct": round(p15 * 100, 1), "p_liq_60m_pct": round(p60 * 100, 1),
                         "survives_worst_15m_today_x1.5": surv15, "survives_worst_60m_today": surv60,
                         "safe": safe})
    max_lev = max(safe_levs, default=0)
    caps: list[str] = []

    def cap(limit: int, why: str) -> None:
        nonlocal max_lev
        if max_lev > limit:
            max_lev = limit
            caps.append(why)

    if session["weekend"] or "gece" in session["phase"]:
        cap(5, "ABD borsası kapalı: ince likidite, iğne riski")
    if session["hot_window_now"]:
        cap(5, "şu an sıcak saat: " + session["hot_window_now"][0])
    if spikes and spikes[-1]["min_ago"] <= 10:
        cap(5, f"{spikes[-1]['min_ago']} dk önce spike mumu (x{spikes[-1]['x_normal']})")
    if regime_ratio >= 2.2:
        cap(5, "volatilite normalin 2 katından fazla")
    if liquidations_today == 1:
        cap(5, "bugün 1 kez likide oldun: kaldıraç ve miktar yarıya")

    # ---- mentor (discipline)
    mentor: list[str] = []
    stop_day = False
    if liquidations_today >= 2:
        stop_day = True
        mentor.append(f"Bugün {liquidations_today} kez likide oldun. Kural: 2. likidasyondan sonra o gün işlem "
                      "YOK. Uygulamayı kapat, kârını koru; piyasa yarın da burada.")
    elif liquidations_today == 1:
        mentor.append("1 likidasyon: en az 60 dk mola, sonra yarı miktar ve en fazla 5x. İntikam işlemi açma.")
    if losses_in_a_row >= 3:
        stop_day = stop_day or losses_in_a_row >= 5
        mentor.append(f"Üst üste {losses_in_a_row} zarar: 30 dk mola. Kafa yorgunken sinyal değil his alırsın.")
    if trades_today >= 20:
        mentor.append(f"Bugün {trades_today} işlem: aşırı işlem (overtrading). Komisyon ve yorgunluk kârı yer.")
    if leverage and leverage >= 15:
        mentor.append("20x'te ~%4 ters hareket pozisyonu bitirir. Stop koymazsan stopun likidasyon olur.")
    mentor.append("Kâr kuralın iyi: bakiye 3 katına çıkınca yarısını ana cüzdana at. Ana cüzdandaki para "
                  "vadeliye geri dönmez.")

    # ---- position check
    position = None
    if side and leverage and entry_price:
        d = 1 if side == "LONG" else -1
        lm = liq_move_pct(float(leverage), mmr_pct)
        liq = entry_price * (1 - d * lm / 100)
        dist = d * (px - liq) / px * 100
        pnl = d * (px - entry_price) / entry_price * 100 * float(leverage)
        p15, p60 = p_touch(dist, sig, 15), p_touch(dist, sig, 60)
        adv = shock[60][adverse[side]]
        advice = []
        if dist <= adv:
            advice.append(f"Likidasyona %{dist:.2f} var; bugünün en kötü 60 dk hareketi %{adv:.2f}. "
                          "Bir spike seni bitirebilir: küçült, marjin ekleme, stop koy.")
        if ev["side"] and ev["side"] != side and abs(ev["score"]) >= 45:
            advice.append(f"Akış ve momentum senin tersine ({ev['side']} skor {ev['score']}). Pozisyonu kısmen kapatmayı düşün.")
        sq_key = "short_squeeze" if side == "SHORT" else "long_squeeze"
        if sq[sq_key]["level"] != "düşük":
            advice.append(f"{'Short' if side == 'SHORT' else 'Long'} sıkışması riski {sq[sq_key]['level']}: "
                          + "; ".join(sq[sq_key]["why"]))
        stop_px = px * (1 - d * max(ranges["2m"][adverse[side] + "_bad_pct"], ev["stop_pct"]) / 100)
        if d * (stop_px - liq) <= 0:
            stop_px = liq * (1 + d * 0.003)
        if not advice:
            advice.append("Şimdilik pozisyonun lehine; stop seviyesini koru, hedefte kârın bir kısmını al.")
        position = {"side": side, "leverage": f"{leverage:g}x", "entry": entry_price, "now": n(px, 8),
                    "approx_liquidation": round(liq, dec) if dec is not None else n(liq, 8), "distance_to_liq_pct": round(dist, 2),
                    "margin_pnl_pct": round(pnl, 1), "p_liq_15m_pct": round(p15 * 100, 1),
                    "p_liq_60m_pct": round(p60 * 100, 1), "suggested_stop": round(stop_px, dec) if dec is not None else n(stop_px, 8), "advice": advice}

    # ---- verdict
    score = ev["score"]
    risk = 0
    why: list[str] = []
    if regime_ratio >= 1.4:
        risk += 20 if regime_ratio < 2.2 else 35
        why.append(f"volatilite {regime} (normalin x{regime_ratio:.1f})")
    if spikes:
        risk += 15
        why.append(f"son 30 dk'da {len(spikes)} spike mumu")
    if session["hot_window_now"]:
        risk += 20
        why.append("sıcak saat: " + session["hot_window_now"][0])
    elif session["hot_window_soon"]:
        risk += 10
        why.append(session["hot_window_soon"][0])
    if session["weekend"] or "gece" in session["phase"]:
        risk += 15
        why.append("ABD borsası kapalı: dayanaksız, ince piyasa")
    for key, lbl, opp in (("short_squeeze", "SHORT", "short"), ("long_squeeze", "LONG", "long")):
        if sq[key]["level"] == "yüksek":
            risk += 15
            why.append(f"{opp} sıkışması riski yüksek ({lbl} açmak tehlikeli)")
    if abs(score) < 45:
        risk += 10
    want = side or ev["side"]
    t15 = ev["comps"]["t15"]
    counter = bool(want) and abs(t15) > 0.3 and (t15 > 0) != (want == "LONG")
    if counter:
        risk += 15
        why.append(f"{want} 15 dk trendinin tersine (trend {'yukarı' if t15 > 0 else 'aşağı'}, güç {round(t15 * 100)}): "
                   "trende karşı kaldıraçlı işlem likidasyonların en sık sebebi")
    risk = min(100, risk)
    risk_level = "çok yüksek" if risk >= 60 else "yüksek" if risk >= 40 else "orta" if risk >= 20 else "düşük"

    strong = abs(score) >= s["threshold"] and ev["rr_ok"]
    opposite_sq = (want == "SHORT" and sq["short_squeeze"]["level"] == "yüksek") or \
                  (want == "LONG" and sq["long_squeeze"]["level"] == "yüksek")
    if stop_day:
        verdict, line = "DUR", "Bugünlük bitti. Disiplin kuralı: işlem yok."
    elif side and ev["side"] and ev["side"] != side and abs(score) >= 30:
        verdict, line = "BEKLE", f"{side} isteğin piyasaya ters: akış/momentum {ev['side']} (skor {score})."
    elif opposite_sq:
        verdict, line = "BEKLE", f"{want} açma: karşı taraf sıkıştırıyor, likidasyon avı riski."
    elif spikes and spikes[-1]["min_ago"] <= 5:
        verdict, line = "BEKLE", "Az önce spike oldu: 5-10 dk mum kapanışlarını bekle, ilk tepkiye atlama."
    elif abs(score) < 45:
        verdict, line = "BEKLE", f"Net yön yok (skor {score}). Beklemek de bir pozisyondur."
    elif strong and risk < 40 and max_lev >= 5 and not counter:
        verdict, line = "UYGUN", f"{want} kurulumu var (skor {score}), risk {risk_level}."
    else:
        verdict, line = "DİKKATLİ GİR", f"{want} eğilimi var (skor {score}) ama risk {risk_level}: küçük miktar, düşük kaldıraç."
    if max_lev == 0 and verdict in ("UYGUN", "DİKKATLİ GİR"):
        verdict, line = "BEKLE", "Son saatlerin şoklarına hiçbir kaldıraç güvenle dayanmıyor."

    trade_plan = sg.plan(ev, s, coin.get("tick", 0)) if verdict in ("UYGUN", "DİKKATLİ GİR") else None
    if trade_plan and scale != 1.0:
        for key in ("entry_limit", "target", "stop"):
            trade_plan[key] = P(trade_plan[key])
        for row in trade_plan["leverage"]:
            row["approx_liquidation"] = P(row["approx_liquidation"])

    return {
        "verdict": verdict, "verdict_line": line, "risk_level": risk_level, "risk_score": risk, "risk_reasons": why,
        "max_leverage_now": f"{max_lev}x" if max_lev else "işlem yok",
        "counter_trend": counter,
        "leverage_caps": caps,
        "you_asked": {"side": side, "leverage": leverage} if side or leverage else None,
        "leverage_ok": (None if not leverage else leverage <= max_lev),
        "direction": {"side": ev["side"], "score": score, "threshold": s["threshold"], "reasons": ev["reasons"],
                      "warnings": ev["warn"], "components": {k2: round(v * 100) for k2, v in ev["comps"].items()},
                      "rsi_1m": round(ev["rsi1"], 1) if ev["rsi1"] is not None else None,
                      "rsi_5m": round(ev["rsi5"], 1) if ev["rsi5"] is not None else None},
        "price": n(px, 8), "spread_pct": round(ev["spread_pct"], 4),
        "change_pct": {"1m": round(ev["ch60"], 3), "15m": round(pch15, 3),
                       **{tf: sg._chg(coin, tf) for tf in ("3m", "5m")}},
        "next_minutes_range": ranges,
        "volatility": {"regime": regime, "atr_1m_pct": round(atr1, 3), "normal_1m_range_pct": round(med_tr, 3),
                       "ratio_to_normal": round(regime_ratio, 2), "sigma_1m_pct": round(sig, 3),
                       "volume_ratio": round(ev["vol_ratio"], 2), "spikes_last_30m": spikes,
                       "biggest_1m_up_last_hour": {"time": fmt_time(big_up["t"]), "pct": round((big_up["c"] / big_up["o"] - 1) * 100, 2)},
                       "biggest_1m_down_last_hour": {"time": fmt_time(big_dn["t"]), "pct": round((big_dn["c"] / big_dn["o"] - 1) * 100, 2)},
                       f"worst_moves_last_{hours}h_pct": {f"{h}m": {"up": round(shock[h]["up"], 2),
                                                                    "down": round(shock[h]["down"], 2)}
                                                          for h in SHOCK_HORIZONS}},
        "squeeze": sq, "crowd": crowd, "session": session, "leverage_table": lev_rows,
        "plan": trade_plan, "position": position, "mentor": mentor,
    }


def soxl_coach(symbol: str = "SOXL", side: str | None = None, leverage: float | None = None,
               entry_price: float | None = None, ref_price: float | None = None, liquidations_today: int = 0,
               losses_in_a_row: int = 0, trades_today: int = 0, mmr_pct: float = 1.0) -> dict[str, Any]:
    coin = load(symbol)
    now = time.time() * 1000
    out = analyze(coin, now, side, leverage, entry_price, ref_price, int(liquidations_today), int(losses_in_a_row),
                  int(trades_today), float(mmr_pct))
    head = {"symbol": coin["sym"], "market": coin["market"], "time": fmt_time(now), "timezone": TZ_LABEL,
            "data_notes": coin["notes"] + ([f"Seviyeler ref_price={ref_price} ile ölçeklendi."] if ref_price and
                                           coin["market"] == "spot" else [])}
    if entry_price and coin["market"] == "spot" and not ref_price:
        head["data_notes"].append("Pozisyon vekil fiyatla karşılaştırıldı: likidasyon mesafesi/kâr için vadelinin "
                                  "anlık fiyatını ref_price olarak ver.")
    out = {**head, **out}
    out["how_to_read"] = (
        "verdict: DUR = bugün işlem yok, BEKLE = şimdi girme, DİKKATLİ GİR = küçük miktar + max_leverage_now, "
        "UYGUN = kurulum var. next_minutes_range: önümüzdeki 1/2/5/15 dk için tipik (medyan) ve kötü (%90) "
        "yukarı/aşağı hareket ve fiyat seviyeleri, son 1-4 saatin 1 dk mumlarından. leverage_table: "
        "likidasyon mesafesi, 15/60 dk içinde o mesafeye değme olasılığı (kalın kuyruklar nedeniyle alt sınır) "
        "ve bugünün en kötü 15/60 dk hareketine dayanıp dayanmadığı; safe = ikisine de dayanıyor. "
        "Anlık fotoğraftır, analizdir, yatırım tavsiyesi değildir.")
    return out
