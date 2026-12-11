"""Minimal Binance public REST client (no API key needed, stdlib only).

Spot requests try several base URLs in order. Binance blocks some countries
(HTTP 451, e.g. US cloud servers); in that case the client automatically falls
back to the public market-data mirror ``data-api.binance.vision``.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

USER_AGENT = "binance-mcp/1.0 (+https://github.com)"
TIMEOUT = float(os.environ.get("BINANCE_TIMEOUT", "10"))

SPOT_BASES_DEFAULT = [
    "https://api.binance.com",
    "https://api-gcp.binance.com",
    "https://api1.binance.com",
    "https://api2.binance.com",
    "https://api3.binance.com",
    "https://api4.binance.com",
    "https://data-api.binance.vision",
]
FUTURES_BASES_DEFAULT = ["https://fapi.binance.com"]

# HTTP codes that mean "this host will not serve us" -> try the next host.
_FALLBACK_CODES = {403, 451}


class BinanceError(RuntimeError):
    """Readable error raised for any failed Binance request."""


def _env_list(name: str, default: list[str]) -> list[str]:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return list(default)
    return [u.strip().rstrip("/") for u in raw.split(",") if u.strip()]


class BinanceClient:
    def __init__(self) -> None:
        self.bases = {
            "spot": _env_list("BINANCE_SPOT_BASE_URL", SPOT_BASES_DEFAULT),
            "futures": _env_list("BINANCE_FUTURES_BASE_URL", FUTURES_BASES_DEFAULT),
        }
        self._preferred: dict[str, int] = {"spot": 0, "futures": 0}
        self._cache: dict[str, tuple[float, Any]] = {}
        self._lock = threading.Lock()

    # ------------------------------------------------------------------ core
    def _fetch(self, url: str) -> Any:
        req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
        with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def get(self, market: str, path: str, params: dict[str, Any] | None = None, cache_ttl: float = 0) -> Any:
        if market not in self.bases:
            raise BinanceError(f"Bilinmeyen piyasa '{market}'. 'spot' veya 'futures' kullanın.")
        clean = {k: v for k, v in (params or {}).items() if v is not None}
        query = urllib.parse.urlencode(clean)
        key = f"{market}{path}?{query}"
        if cache_ttl:
            with self._lock:
                hit = self._cache.get(key)
            if hit and time.time() - hit[0] < cache_ttl:
                return hit[1]

        bases = self.bases[market]
        start = self._preferred[market]
        order = bases[start:] + bases[:start]
        errors: list[str] = []
        for base in order:
            url = f"{base}{path}" + (f"?{query}" if query else "")
            try:
                data = self._fetch(url)
            except urllib.error.HTTPError as exc:
                body = exc.read().decode("utf-8", "replace")[:300]
                if exc.code in _FALLBACK_CODES:
                    errors.append(f"{base}: HTTP {exc.code}")
                    continue
                msg = body
                try:
                    msg = json.loads(body).get("msg", body)
                except ValueError:
                    pass
                raise BinanceError(f"Binance hata döndürdü (HTTP {exc.code}): {msg}") from None
            except (urllib.error.URLError, TimeoutError, OSError) as exc:
                errors.append(f"{base}: {getattr(exc, 'reason', exc)}")
                continue
            self._preferred[market] = bases.index(base)
            if cache_ttl:
                with self._lock:
                    self._cache[key] = (time.time(), data)
            return data

        hint = ""
        if any("451" in e or "403" in e for e in errors):
            hint = (
                " Binance bu sunucunun bulunduğu ülkeden erişimi engelliyor (HTTP 451)."
                + (
                    " Vadeli işlem (futures) API'sinin engelsiz bir aynası yok; sunucuyu Türkiye/AB gibi"
                    " desteklenen bir bölgede çalıştırın."
                    if market == "futures"
                    else ""
                )
            )
        raise BinanceError(f"Binance'e ulaşılamadı ({market}). Denenen adresler: {'; '.join(errors)}.{hint}")

    # ------------------------------------------------------------ signed
    def signed_get(self, market: str, path: str, params: dict[str, Any] | None = None) -> Any:
        """GET a USER_DATA endpoint signed with BINANCE_API_KEY / BINANCE_API_SECRET.

        Only used for read-only account data (e.g. leverage brackets). A key with just
        "Enable Reading" permission is enough; the key never leaves this machine except
        in the request header to Binance.
        """
        key = os.environ.get("BINANCE_API_KEY", "").strip()
        secret = os.environ.get("BINANCE_API_SECRET", "").strip()
        if not key or not secret:
            raise BinanceError(
                "Bu komut Binance API anahtarı istiyor. Binance > API Yönetimi'nden sadece 'Okumayı etkinleştir'"
                " izinli bir anahtar oluşturup BINANCE_API_KEY ve BINANCE_API_SECRET ortam değişkenlerine yazın."
            )
        clean = {k: v for k, v in (params or {}).items() if v is not None}
        clean.setdefault("recvWindow", 10000)
        clean["timestamp"] = int(time.time() * 1000)
        query = urllib.parse.urlencode(clean)
        sig = hmac.new(secret.encode(), query.encode(), hashlib.sha256).hexdigest()
        base = self.bases[market][self._preferred[market]]
        url = f"{base}{path}?{query}&signature={sig}"
        req = urllib.request.Request(
            url, headers={"User-Agent": USER_AGENT, "Accept": "application/json", "X-MBX-APIKEY": key}
        )
        try:
            with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            body = exc.read().decode("utf-8", "replace")[:300]
            try:
                body = json.loads(body).get("msg", body)
            except ValueError:
                pass
            if exc.code == 451:
                body = "Binance bu ülkeden vadeli işlem erişimini engelliyor; komutu Türkiye'den çalıştırın."
            raise BinanceError(f"Binance hata döndürdü (HTTP {exc.code}): {body}") from None
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            raise BinanceError(f"Binance'e ulaşılamadı ({base}): {getattr(exc, 'reason', exc)}") from None

    # ------------------------------------------------------------ helpers
    def exchange_info(self, market: str) -> dict[str, Any]:
        path = "/api/v3/exchangeInfo" if market == "spot" else "/fapi/v1/exchangeInfo"
        return self.get(market, path, cache_ttl=3600)

    def active_base(self, market: str) -> str:
        return self.bases[market][self._preferred[market]]


client = BinanceClient()
