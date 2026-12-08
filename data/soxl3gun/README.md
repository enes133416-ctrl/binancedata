# SOXLBUSDT: son 3 gün, dakikalık (1m) mumlar

- Kaynak: Binance spot (`data-api.binance.vision`), sembol `SOXLBUSDT`
- Aralık: 2026-12-05 05:13 → 2026-12-08 05:12 (UTC+3, son mumun açılışı), **4320 mum**, eksik dakika yok
- `SOXLBUSDT_1m.csv` / `.json`: açılış zamanı (ms + TR saati), open, high, low, close, volume, quote_volume, trades
- `SOXLBUSDT_1m_<gün>.png`: o günün tüm dakikalık mumları + hacim (05.12 ve 08.12 yarım gün)

Yenilemek için: `python3 -m scripts.fetch_minute_klines SOXLBUSDT --days 3 --out data/soxl3gun`
