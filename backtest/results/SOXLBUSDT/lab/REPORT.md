# SOXLBUSDT strateji laboratuvarı: son 2 gün testi

- Eğitim (seçim): 2026-11-08 05:12 -> 2026-12-06 05:12 (28 gün), 2736 kombinasyon
- Test (görülmemiş): 2026-12-06 05:12 -> 2026-12-08 05:11 (UTC+3); fiyat değişimi %-8.01
- Seçim kuralı: eğitimde en az 10 işlem (ORB 5) ve en fazla %35 düşüşle en yüksek son anapara.
- Denenen boyutlar: strateji parametreleri x yön (long+short / long / short) x saat (tümü / ABD seansı / seans dışı) x risk (sabit 1x, 3x, 5x, 1/4 x10, 10x, yarım Kelly, martingale 0.1x3, 0.1x10).
- Maliyet: taker %0.05 + kayma %0.02 her yön, TP %0.02. Funding yok. Spot fiyat kullanıldı.

## Seçilen 5 strateji ve test sonucu (1000 $)

| Aile | Seçilen kurulum | Eğitim getiri % | Eğitim max DD % | Test son $ | Test getiri % | Test işlem | Test max DD % |
|---|---|---:|---:|---:|---:|---:|---:|
| Trend takibi: Supertrend | tf=5,period=10,mult=3.0; yalnız short; tüm saatler; martingale 0.1x3 (x2, 4 adım) | 92.11 | 29.51 | 1062.96 | 6.3 | 9 | 11.27 |
| Ortalamaya dönüş: Bollinger + EMA200 | tf=5,k=2.0,atr_stop=1.5; yalnız long; ABD seansı; sabit 1x5 | 34.33 | 33.13 | 1000.00 | 0.0 | 0 | 0.0 |
| Kanal kırılımı: Donchian | tf=60,entry=20,exit=10; long+short; tüm saatler; martingale 0.1x3 (x2, 4 adım) | 86.31 | 25.15 | 1014.79 | 1.48 | 2 | 3.16 |
| Seans: ABD açılış aralığı kırılımı | orb_min=60,rr=1.0,stop=mid; yalnız long; tüm saatler; sabit 1x5 | 236.38 | 23.23 | 1000.00 | 0.0 | 0 | 0.0 |
| Dar aralık kırılımı: gitgel v2 | window=30,rr=4.0; yalnız long; tüm saatler; sabit 1x10 | 73.44 | 30.22 | 1041.74 | 4.17 | 3 | 21.47 |

## Geriye bakarak en iyisi (yalnız karşılaştırma, gerçekte seçilemez)

| Aile | Testte en iyi kurulum | Test getiri % |
|---|---|---:|
| Trend takibi: Supertrend | tf=15,period=20,mult=4.0; long+short; tüm saatler; sabit 1x10 | 140.3 |
| Ortalamaya dönüş: Bollinger + EMA200 | tf=5,k=2.0,atr_stop=2.5; yalnız short; tüm saatler; sabit 1x10 | 83.93 |
| Kanal kırılımı: Donchian | tf=5,entry=55,exit=20; yalnız short; tüm saatler; sabit 1x10 | 133.81 |
| Seans: ABD açılış aralığı kırılımı | orb_min=15,rr=1.0,stop=opp; long+short; tüm saatler; yarım Kelly (0x) | 0.0 |
| Dar aralık kırılımı: gitgel v2 | window=30,rr=2.0; long+short; tüm saatler; sabit 1x10 | 13.26 |

## Test işlemleri

### Trend takibi: Supertrend
- short 2026-12-06 05:15 @ 37.682462 -> 2026-12-06 06:10 @ 37.977594 (signal), PnL -2.6508 $, anapara 997.3492 $
- short 2026-12-06 09:05 @ 37.582482 -> 2026-12-06 13:55 @ 37.737546 (signal), PnL -3.0687 $, anapara 994.2805 $
- short 2026-12-06 16:40 @ 37.14257 -> 2026-12-06 17:10 @ 37.877574 (signal), PnL -24.8156 $, anapara 969.4649 $
- short 2026-12-06 23:30 @ 39.89202 -> 2026-12-07 02:50 @ 39.937986 (signal), PnL -5.009 $, anapara 964.4559 $
- short 2026-12-07 03:30 @ 39.182162 -> 2026-12-07 04:35 @ 37.95759 (signal), PnL 87.5791 $, anapara 1052.0351 $
- short 2026-12-07 07:20 @ 36.262746 -> 2026-12-07 10:10 @ 36.117222 (signal), PnL 0.9516 $, anapara 1052.9866 $
- short 2026-12-07 13:35 @ 35.59288 -> 2026-12-07 14:50 @ 36.427284 (signal), PnL -7.7251 $, anapara 1045.2615 $
- short 2026-12-07 15:15 @ 35.232952 -> 2026-12-07 18:40 @ 34.016802 (signal), PnL 21.0315 $, anapara 1066.293 $
- short 2026-12-08 02:35 @ 33.283342 -> 2026-12-08 03:15 @ 33.596718 (signal), PnL -3.3333 $, anapara 1062.9597 $

### Ortalamaya dönüş: Bollinger + EMA200
- işlem yok

### Kanal kırılımı: Donchian
- long 2026-12-06 18:00 @ 38.747748 -> 2026-12-07 04:00 @ 38.172364 (stop), PnL -4.7526 $, anapara 995.2474 $
- short 2026-12-07 09:00 @ 35.19296 -> 2026-12-08 05:00 @ 34.0068 (stop), PnL 19.5395 $, anapara 1014.7869 $

### Seans: ABD açılış aralığı kırılımı
- işlem yok

### Dar aralık kırılımı: gitgel v2
- long 2026-12-06 12:54 @ 37.5075 -> 2026-12-06 13:10 @ 37.272544 (stop), PnL -72.6111 $, anapara 927.3889 $
- long 2026-12-06 15:31 @ 37.817562 -> 2026-12-06 16:35 @ 37.59248 (stop), PnL -64.4425 $, anapara 862.9464 $
- long 2026-12-06 20:01 @ 38.847768 -> 2026-12-06 21:38 @ 39.68 (tp), PnL 178.7906 $, anapara 1041.737 $

## Aile tanımları

- **Trend takibi: Supertrend**: ATR bantlı Supertrend yönü yukarıysa long, aşağıysa short; yön dönünce ters çevir.
- **Ortalamaya dönüş: Bollinger + EMA200**: Fiyat EMA200 altındayken (düşüş trendi) üst Bollinger bandının üstünde kapanırsa short, üstündeyken alt bandın altında kapanırsa long. TP: orta bant, stop: 1.5 ATR, zaman stopu.
- **Kanal kırılımı: Donchian**: Kapanış önceki N mumun en yükseğini aşınca long, en düşüğünün altına inince short. Stop: giriş ± 2 ATR, sonra M mumluk karşı kanalla takip.
- **Seans: ABD açılış aralığı kırılımı**: ABD seansının ilk N dakikasının tepe/dibi = açılış aralığı. Tepeye long, dibe short stop emri (OCO); stop karşı kenar ya da orta, TP = rr x risk; seans kapanmadan 5 dk önce kapat.
- **Dar aralık kırılımı: gitgel v2**: Kullanıcının stratejisi düzeltilmiş hali: 30 dk %0.5'lik aralık (ölü/sabit mumlar <%30), tepe+0.02 long / dip-0.02 short stop emri (OCO, 60 dk geçerli), stop = aralığın karşı kenarı, TP = 3 x risk.

2 günlük test çok kısa bir örnektir; sonuçlar şansa çok açıktır. Yatırım tavsiyesi değildir.
