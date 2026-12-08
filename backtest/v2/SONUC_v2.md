# Tur 2 sonucu: SOXLB 05.12 05:13 → 08.12 05:12 (UTC+3), 5 strateji × 1000 $

Stratejiler commit `8e52a07` ile kilitlendikten sonra çalıştırıldı. `test_nedensellik.py` geçti:
veri herhangi bir dakikada kesilince o ana kadarki işlemler birebir aynı (strateji geleceği görmüyor).

Piyasa: 36.97 → zirve 40.73 → dip 31.61 → kapanış 34.66. Al-tut: **936.02 $**.

| # | Strateji | Tahmin | Gerçek | Getiri | Maks. düşüş | İşlem | Kazanma | Komisyon |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| 1 | Momentum + vol hedefleme + piramit (≤5x) | 1 080 $ | **926.79 $** | −%7.3 | %9.4 | 11 | %0 | 13.65 $ |
| 2 | Ornstein-Uhlenbeck istatistiksel dönüş (≤2x) | 980 $ | **1 049.12 $** | +%4.9 | %2.2 | 10 | %70 | 5.28 $ |
| 3 | Hacim patlaması / kapitülasyon dönüşü (≤4x) | 1 010 $ | **1 039.67 $** | +%4.0 | %0.0 | 1 | %100 | 1.06 $ |
| 4 | Emir akışı dengesizliği (≤3x) | 995 $ | **910.06 $** | −%9.0 | %9.6 | 43 | %26 | 28.74 $ |
| 5 | Hedge çevrimiçi öğrenen topluluk (≤2x) | 980 $ | **853.56 $** | −%14.6 | %22.2 | 31 | %23 | 40.57 $ |
| | **Toplam** | 5 045 $ | **4 779.20 $** | −%4.4 | | | | |

Al-tut toplamı 5 × 936.02 = 4 680.09 $; portföy al-tut'u ~99 $ geçti. Tur 1'de toplam 4 147.08 $ idi.

## Sağlamlık: aynı kilitli kod, 5 ayrı 3 günlük pencere
| Pencere | Al-tut | 1 | 2 | 3 | 4 | 5 | Toplam |
|---|---:|---:|---:|---:|---:|---:|---:|
| 23.11 → 26.11 | 963.86 | 968.20 | 979.26 | 963.85 | 964.23 | 827.91 | 4 703.45 |
| 26.11 → 29.11 | 1 086.86 | 1 025.87 | 981.33 | 1 000.00 | 956.87 | 1 021.86 | 4 985.93 |
| 29.11 → 02.12 | 1 175.65 | 904.10 | 995.32 | 983.00 | 959.96 | 786.97 | 4 629.35 |
| 02.12 → 05.12 (eğitim) | 858.99 | 1 046.18 | 971.77 | 1 007.83 | 1 003.41 | 950.58 | 4 979.77 |
| **05.12 → 08.12 (test)** | 936.02 | 926.79 | 1 049.12 | 1 039.67 | 910.06 | 853.56 | 4 779.20 |
| Ortalama | 1 004.28 | 974.23 | 995.36 | 998.87 | 958.91 | 888.18 | |

Yorum: OU dönüşü ve kapitülasyon stratejisi düşük riskli ve ortalamada ~başa baş; testteki +%4-5 kârları
pencereye özgü. Momentum, emir akışı ve özellikle Hedge topluluğu maliyetler sonrası tutarlı biçimde zarar ediyor.
Dakikalık SOXLB verisinde, işlem maliyetinden sonra sağlam bir kenar bulunamadı.

Dosyalar: `sonuc/ana_sonuclar.json` (tüm işlemler), `sonuc/ana_ozsermaye.png`, `sonuc/saglamlik.json`.
Yeniden üretmek: `python3 -m backtest.v2.calistir`, `python3 -m backtest.v2.saglamlik`,
`python3 -m unittest backtest.v2.test_nedensellik -v`.
