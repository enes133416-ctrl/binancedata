# SOXLB 3 günlük backtest sonucu

Veri: `data/soxl3gun/SOXLBUSDT_1m.csv`, 2026-12-05 05:13 → 2026-12-08 05:12 (UTC+3), 4320 dakikalık mum.
Tahminler ve kod veriye bakılmadan commit `79d784a` ile kilitlendi, sonra parametre değiştirilmedi.

**Piyasa:** açılış 36.97, en yüksek 40.73 (6 Aralık akşamı), en düşük 31.61 (7 Aralık 17:xx), kapanış 34.66.
Önce +%10 yükseliş, sonra zirveden −%22 çöküş. **Al-tut: 1000 $ → ~936 $ (−%6.4).**

| # | Strateji | Tahmin | Gerçek | Getiri | Maks. düşüş | İşlem | Kazanma | Komisyon |
|---|----------|-------:|-------:|-------:|------------:|------:|--------:|---------:|
| 1 | Martingale DCA (spot) | 1 035 $ | **918.44 $** | −%8.2 | %13.5 | 25 | %96 | 9.5 $ |
| 2 | Kelly ortalamaya dönüş (≤3x) | 1 030 $ | **846.55 $** | −%15.4 | %22.9 | 112 | %33 | 130.2 $ |
| 3 | Kaldıraçlı trend (5x) | 1 080 $ | **873.58 $** | −%12.6 | %22.3 | 24 | %33 | 111.9 $ |
| 4 | Straddle kırılım (≤3x) | 1 060 $ | **585.81 $** | −%41.4 | %42.8 | 43 | %42 | 104.2 $ |
| 5 | Yüzdelik grid (spot) | 1 025 $ | **922.70 $** | −%7.7 | %16.5 | 384 | %100* | 27.9 $ |
|   | **Toplam** | 5 230 $ | **4 147.08 $** | −%17.1 | | | | |

*Grid'de her tamamlanan kademe kârlıdır; zarar elde kalan coinin değer kaybından gelir.

Özsermaye eğrisi: `backtest/sonuc/ozsermaye.png`, tüm işlemler: `backtest/sonuc/sonuclar.json`.
