# SOXLBUSDT: 5 strateji backtest'i (1000 $)

- Veri: Binance spot 1 dk mumlar 2026-07-07 16:30 -> 2026-12-08 05:01 (221072 mum), saatler UTC+3
- Dönem ayrımı: ilk kısım (IS) -> 2026-10-07 19:12 -> son kısım (OOS). Parametreler önceden sabitlendi, optimize edilmedi.
- Maliyet: taker %0.05 + kayma %0.02 her yön, TP limit %0.02. Funding dahil değil.
- Kıyas: al-tut %-80.61, hep short (1x) %80.61 (IS %10.63, OOS %63.25)

## Sonuçlar (1x: tüm anapara teminat, kaldıraçsız)

| Strateji | Son $ | Getiri % | Max DD % | İşlem | Kazanma % | PF | Long $ | Short $ | IS % | OOS % |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| EMA 21/55 trend (1s) | 906 | -9.42 | 55.58 | 51 | 35.3 | 0.86 | -677 | 462 | -34.52 | 38.33 |
| Donchian/Turtle kırılım (4s) | 730 | -27.04 | 55.25 | 41 | 39.0 | 0.83 | -176 | -76 | -44.39 | 31.2 |
| Supertrend ATR10 x3 (1s) | 801 | -19.93 | 59.74 | 117 | 39.3 | 0.91 | -380 | 104 | -47.43 | 52.29 |
| Bollinger ortalamaya dönüş + EMA200 filtresi (15dk) | 782 | -21.79 | 42.48 | 274 | 42.7 | 0.9 | -159 | -58 | -1.21 | -20.83 |
| Gitgel v2: aralık kırılımı + stop-loss (1dk) | 762 | -23.76 | 27.39 | 302 | 28.5 | 0.81 | -36 | -201 | -7.22 | -17.83 |

## Kullanıcı tarzı: anaparanın 1/4'ü teminat, 10x

| Strateji | Son $ | Getiri % | Max DD % | Likidasyon | IS % | OOS % |
|---|---:|---:|---:|---:|---:|---:|
| EMA 21/55 trend (1s) | 247 | -75.34 | 89.59 | 11 | -75.98 | 2.64 |
| Donchian/Turtle kırılım (4s) | 396 | -60.37 | 87.17 | 6 | -80.34 | 101.59 |
| Supertrend ATR10 x3 (1s) | 112 | -88.84 | 93.87 | 12 | -86.11 | -19.59 |
| Bollinger ortalamaya dönüş + EMA200 filtresi (15dk) | 450 | -54.95 | 78.2 | 0 | -10.71 | -49.55 |
| Gitgel v2: aralık kırılımı + stop-loss (1dk) | 487 | -51.35 | 56.89 | 0 | -19.26 | -39.75 |

## Sağlamlık: komşu parametreler (1x)

- **EMA 21/55 trend (1s)**: 1/4 ayar kârlı, medyan getiri %-12.79 — fast=10,slow=30: %-16.15; fast=21,slow=55: %-9.42; fast=34,slow=89: %-40.87; fast=50,slow=200: %38.79
- **Donchian/Turtle kırılım (4s)**: 1/4 ayar kârlı, medyan getiri %-25.01 — entry=10,exit=5: %-37.77; entry=20,exit=10: %-27.04; entry=30,exit=15: %3.8; entry=55,exit=20: %-22.98
- **Supertrend ATR10 x3 (1s)**: 1/4 ayar kârlı, medyan getiri %-37.87 — period=10,mult=2.0: %-55.81; period=10,mult=3.0: %-19.93; period=14,mult=3.0: %-60.34; period=20,mult=4.0: %74.99
- **Bollinger ortalamaya dönüş + EMA200 filtresi (15dk)**: 1/4 ayar kârlı, medyan getiri %-16.11 — k=2.0,atr_stop=1.0: %-51.72; k=2.0,atr_stop=1.5: %-21.79; k=2.5,atr_stop=1.5: %2.28; k=2.5,atr_stop=2.5: %-10.42
- **Gitgel v2: aralık kırılımı + stop-loss (1dk)**: 1/4 ayar kârlı, medyan getiri %-13.19 — window=30,rr=2.0: %-28.8; window=30,rr=3.0: %-23.76; window=60,rr=3.0: %-2.61; window=120,rr=4.0: %1.05

## İleriye dönük test (1x)

Her strateji için ızgaradaki en iyi ayar yalnız ilk kısma (IS) bakarak seçildi, sonra görmediği son kısımda (OOS) ölçüldü. Gerçekte yapılabilecek seçim budur.

| Strateji | Seçilen ayar | IS % | OOS % | Hep short OOS % |
|---|---|---:|---:|---:|
| EMA 21/55 trend (1s) | fast=10,slow=30 | 2.64 | -18.31 | 63.25 |
| Donchian/Turtle kırılım (4s) | entry=55,exit=20 | -9.83 | -14.59 | 63.25 |
| Supertrend ATR10 x3 (1s) | period=20,mult=4.0 | -8.92 | 92.13 | 63.25 |
| Bollinger ortalamaya dönüş + EMA200 filtresi (15dk) | k=2.5,atr_stop=2.5 | 9.16 | -17.94 | 63.25 |
| Gitgel v2: aralık kırılımı + stop-loss (1dk) | window=60,rr=3.0 | 5.97 | -8.1 | 63.25 |

## Aylık getiri (1x, %)

| Strateji | 2026-07 | 2026-08 | 2026-09 | 2026-10 | 2026-11 | 2026-12 |
|---|---:|---:|---:|---:|---:|---:|
| ema_trend | -35.3 | -23.5 | 19.2 | 43.6 | -8.2 | 16.5 |
| donchian | -8.5 | -35.0 | 6.4 | 49.2 | -3.5 | -19.9 |
| supertrend | 4.0 | -25.6 | -30.9 | 56.8 | 22.2 | -21.8 |
| bb_revert | 17.6 | -4.0 | -13.5 | 1.0 | -20.2 | -0.5 |
| gitgel_v2 | -2.3 | -5.1 | 4.9 | -9.5 | -11.6 | -2.0 |

## Strateji tanımları

- **EMA 21/55 trend (1s)** ({'fast': 21, 'slow': 55}): Hızlı EMA yavaş EMA'nın üstündeyse long, altındaysa short; kesişimde ters çevir.
- **Donchian/Turtle kırılım (4s)** ({'entry': 20, 'exit': 10, 'atr_mult': 2.0}): Kapanış önceki N mumun en yükseğini aşınca long, en düşüğünün altına inince short. Stop: giriş ± 2 ATR, sonra M mumluk karşı kanalla takip.
- **Supertrend ATR10 x3 (1s)** ({'period': 10, 'mult': 3.0}): ATR bantlı Supertrend yönü yukarıysa long, aşağıysa short; yön dönünce ters çevir.
- **Bollinger ortalamaya dönüş + EMA200 filtresi (15dk)** ({'bb': 20, 'k': 2.0, 'trend': 200, 'atr_stop': 1.5, 'max_bars': 24}): Fiyat EMA200 altındayken (düşüş trendi) üst Bollinger bandının üstünde kapanırsa short, üstündeyken alt bandın altında kapanırsa long. TP: orta bant, stop: 1.5 ATR, zaman stopu.
- **Gitgel v2: aralık kırılımı + stop-loss (1dk)** ({'window': 30, 'range_pct': 0.5, 'offset': 0.02, 'rr': 3.0, 'max_flat': 0.3, 'ttl': 60, 'touches': 2}): Kullanıcının stratejisi düzeltilmiş hali: 30 dk %0.5'lik aralık (ölü/sabit mumlar <%30), tepe+0.02 long / dip-0.02 short stop emri (OCO, 60 dk geçerli), stop = aralığın karşı kenarı, TP = 3 x risk.

Geçmiş veri analizidir, yatırım tavsiyesi değildir.
