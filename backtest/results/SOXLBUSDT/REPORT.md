# SOXLBUSDT gitgel (aralık kırılımı) backtest

- Veri: Binance spot SOXLBUSDT 1 dakikalık mumlar, 2026-07-07 16:30 -> 2026-12-08 04:23 (221034 mum)
- Al-tut (aynı dönem): %-81.06
- Kurallar: aralık genişliği <= %0.5; tepe+offset LONG, dip-offset SHORT stop emri; her biri anaparanın 1/4'ü, 10x; teminata göre %25 kârda TP; stop-loss yok (ters giden pozisyon likide olabilir); her döngü yeni anaparayla.
- `oco`: bir emir dolunca karşı emir iptal. `both`: iki emir de bekler; biri TP olunca karşı emir iptal, dolmuşsa karşı pozisyon piyasadan kapatılır.
- Ücretler: giriş/piyasa kapanış %0.05 taker, TP %0.02 maker. Funding dahil değil. Mum içi sıra: yeşil mum O-L-H-C, kırmızı mum O-H-L-C.

## Ana sonuçlar

| Varyant | Son anapara | Getiri % | Max DD % | TP | Likidasyon | Zorla kapanan | Kazanma % | İflas |
|---|---:|---:|---:|---:|---:|---:|---:|:-:|
| oco w30 off0.02$ | 162.19 | -83.78 | 92.05 | 82 | 23 | 0 | 78.1 | - |
| both w30 off0.02$ | 777.24 | -22.28 | 35.07 | 162 | 0 | 128 | 55.86 | - |

### oco w30 off0.02$

- Döngü: 105 (TP 82, likidasyonla biten 23)
- Brüt kâr 3504.82 $, brüt zarar -4342.63 $, ödenen ücret 122.51 $
- TP'ye kadar medyan süre 584.5 dk, en uzun 4902.0 dk
- Kazanan işlemlerde en kötü ters hareket %-9.397
- Dönem sonu açık pozisyon: yok; gerçekleşmemiş dahil anapara 162.19 $

### both w30 off0.02$

- Döngü: 162 (TP 162, likidasyonla biten 0)
- Brüt kâr 8514.24 $, brüt zarar -8737.0 $, ödenen ücret 524.69 $
- TP'ye kadar medyan süre 315.0 dk, en uzun 3729.0 dk
- Kazanan işlemlerde en kötü ters hareket %-2.924
- Dönem sonu açık pozisyon: yok; gerçekleşmemiş dahil anapara 777.24 $

## Duyarlılık (pencere, offset, mod)

Pencere = aralığı oluşturan 1 dk mum sayısı. Offset: `$` fiyat birimi, `%` yüzde.

| Varyant | Son anapara | Getiri % | Max DD % | TP | Likidasyon | Zorla kapanan | Kazanma % | İflas |
|---|---:|---:|---:|---:|---:|---:|---:|:-:|
| both w15 off%2 | 1200.22 | 20.02 | 60.76 | 164 | 0 | 52 | 75.93 | - |
| both w120 off%2 | 1084.48 | 8.45 | 39.30 | 29 | 0 | 9 | 76.32 | - |
| both w30 off%0.02 | 922.88 | -7.71 | 32.34 | 161 | 0 | 125 | 56.29 | - |
| both w60 off%0.02 | 891.66 | -10.83 | 26.04 | 83 | 0 | 66 | 55.7 | - |
| both w120 off0.02$ | 864.15 | -13.59 | 26.89 | 36 | 0 | 30 | 54.55 | - |
| both w120 off%0.02 | 855.33 | -14.47 | 27.56 | 36 | 0 | 30 | 54.55 | - |
| both w60 off0.02$ | 830.08 | -16.99 | 26.11 | 83 | 0 | 67 | 55.33 | - |
| both w30 off0.02$ | 777.24 | -22.28 | 35.07 | 162 | 0 | 128 | 55.86 | - |
| both w15 off0.02$ | 690.55 | -30.95 | 53.60 | 310 | 0 | 246 | 55.76 | - |
| both w15 off%0.02 | 645.68 | -35.43 | 54.69 | 310 | 0 | 247 | 55.66 | - |
| oco w60 off%0.02 | 467.96 | -53.20 | 77.19 | 46 | 12 | 0 | 79.31 | - |
| oco w120 off%2 | 455.24 | -54.48 | 78.97 | 21 | 7 | 0 | 75.0 | - |
| oco w60 off0.02$ | 441.17 | -55.88 | 77.19 | 45 | 12 | 0 | 78.95 | - |
| both w60 off%2 | 192.80 | -80.72 | 80.72 | 56 | 0 | 27 | 67.47 | - |
| both w30 off%2 | 176.77 | -82.32 | 85.60 | 95 | 0 | 40 | 70.37 | - |
| oco w120 off0.02$ | 169.83 | -83.02 | 88.76 | 19 | 10 | 0 | 65.52 | - |
| oco w120 off%0.02 | 169.83 | -83.02 | 88.76 | 19 | 10 | 0 | 65.52 | - |
| oco w30 off0.02$ | 162.19 | -83.78 | 92.05 | 82 | 23 | 0 | 78.1 | - |
| oco w30 off%0.02 | 107.92 | -89.21 | 92.90 | 80 | 24 | 0 | 76.92 | - |
| oco w15 off%2 | 88.63 | -91.14 | 94.47 | 111 | 31 | 0 | 78.17 | - |
| oco w15 off0.02$ | 42.32 | -95.77 | 97.36 | 123 | 36 | 0 | 77.36 | - |
| oco w30 off%2 | 24.98 | -97.50 | 98.14 | 65 | 26 | 0 | 71.43 | - |
| oco w15 off%0.02 | 22.37 | -97.76 | 98.14 | 122 | 38 | 0 | 76.25 | - |
| oco w60 off%2 | 8.01 | -99.20 | 99.20 | 31 | 23 | 0 | 57.41 | - |

Bu bir geçmiş veri analizidir, yatırım tavsiyesi değildir.
