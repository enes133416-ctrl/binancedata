# Doğrulama raporu (gerçek geçmiş veri, örneklem dışı)

Veri: Binance USDⓈ-M resmi toplu veri (data.binance.vision): aggTrades (tüm işlemler), bookDepth (~30 sn'de bir ±%0,2 / ±%1 kümülatif derinlik), metrics (5 dk OI ve long/short oranları).
Coinler: BTCUSDT, ETHUSDT, HYPEUSDT, SOLUSDT, TRXUSDT · Günler: 2026-12-16, 2026-12-17, 2026-12-18, 2026-12-19, 2026-12-20 (UTC) · Tahmin aralığı: 5 sn, örtüşmeyi azaltmak için her 3. an alındı.

Canlı eklentiden farkı: tam emir defteri olmadığı için duvar takibi / iptal oranı / spoofing şüphesi bu testte yok; mark fiyat, funding akışı ve likidasyon akışı yok.

Sinyal kuralı: kalibre P(yön) − P(ters yön) ≥ 0.1 ve P(yön) ≥ 0.33. Maliyet varsayımı: gidiş-dönüş %0.08.

**Ölçütler.** Yön isabeti: yatay (eşik içinde) kapanan ufuklar hariç, |skor| > 0,1 iken yönün doğru olma oranı (yazı-tura = %50). Brier: 3 sınıflı olasılık hatası (düşük = iyi); taban oran = her zaman geçmiş sınıf frekansını söylemek.

## 30 SN

Kayıt: 143985 · Gerçekleşen sınıflar UP/DOWN/YATAY: 25.1% / 24.8% / 50.1%

| Test | n | Yön isabeti (öğrenilmiş) | İlk sürüm ağırlıkları | 30 sn momentum | Brier / taban | Sinyal oranı | Sinyal isabeti | Ters sinyal | Ort. yönlü getiri | Maliyet sonrası |
|---|---|---|---|---|---|---|---|---|---|---|
| Zaman: 2026-12-20 (öncekilerle öğrenildi) | 28790 | 53.3% | 48.1% | 48.9% | 0.6218 / 0.6230 | 0.0% | — | — | — | — |
| Coin dışarıda: BTCUSDT | 28797 | 53.4% | 47.0% | 48.8% | 0.6468 / 0.6484 | 0.0% | — | — | — | — |
| Coin dışarıda: ETHUSDT | 28797 | 54.1% | 47.3% | 48.9% | 0.6362 / 0.6377 | 0.0% | — | — | — | — |
| Coin dışarıda: HYPEUSDT | 28797 | 51.4% | 48.9% | 49.3% | 0.6423 / 0.6422 | 0.1% | 34.9% | 23.3% | -0.0012% | -0.0811% |
| Coin dışarıda: SOLUSDT | 28797 | 52.7% | 48.5% | 47.7% | 0.6347 / 0.6357 | 0.0% | — | — | — | — |
| Coin dışarıda: TRXUSDT | 28797 | 51.9% | 49.3% | 47.5% | 0.5756 / 0.5750 | 0.0% | — | — | — | — |

Öğrenilen ağırlıklar (tüm veri, işaretli; negatif = geçmişte ters çalıştı): orderBook +0.037, aggressive +0.041, cvd -0.208, volumeMomentum -0.217, priceStructure -0.298, supportResistance -0.071, openInterest -0.009, volatility -0.023, liquidity -0.020, regime +0.075

## 1 DK

Kayıt: 143975 · Gerçekleşen sınıflar UP/DOWN/YATAY: 26.5% / 26.1% / 47.5%

| Test | n | Yön isabeti (öğrenilmiş) | İlk sürüm ağırlıkları | 30 sn momentum | Brier / taban | Sinyal oranı | Sinyal isabeti | Ters sinyal | Ort. yönlü getiri | Maliyet sonrası |
|---|---|---|---|---|---|---|---|---|---|---|
| Zaman: 2026-12-20 (öncekilerle öğrenildi) | 28780 | 53.5% | 47.8% | 48.5% | 0.6358 / 0.6375 | 0.4% | 33.9% | 33.0% | 0.0032% | -0.0768% |
| Coin dışarıda: BTCUSDT | 28795 | 53.7% | 47.3% | 49.3% | 0.6416 / 0.6438 | 0.0% | 0.0% | 71.4% | -0.0817% | -0.1617% |
| Coin dışarıda: ETHUSDT | 28795 | 55.1% | 46.4% | 49.2% | 0.6353 / 0.6374 | 0.0% | — | — | — | — |
| Coin dışarıda: HYPEUSDT | 28795 | 51.6% | 48.3% | 49.2% | 0.6449 / 0.6445 | 0.9% | 29.9% | 29.2% | -0.0139% | -0.0939% |
| Coin dışarıda: SOLUSDT | 28795 | 52.7% | 48.0% | 47.8% | 0.6371 / 0.6384 | 0.1% | 32.4% | 20.6% | 0.0092% | -0.0708% |
| Coin dışarıda: TRXUSDT | 28795 | 52.0% | 48.8% | 47.8% | 0.6205 / 0.6213 | 0.4% | 36.4% | 24.0% | -0.0034% | -0.0834% |

Öğrenilen ağırlıklar (tüm veri, işaretli; negatif = geçmişte ters çalıştı): orderBook +0.055, aggressive +0.016, cvd -0.184, volumeMomentum -0.203, priceStructure -0.300, supportResistance -0.048, openInterest -0.013, volatility -0.045, liquidity +0.028, regime +0.109

## 3 DK

Kayıt: 143935 · Gerçekleşen sınıflar UP/DOWN/YATAY: 27.3% / 26.5% / 46.2%

| Test | n | Yön isabeti (öğrenilmiş) | İlk sürüm ağırlıkları | 30 sn momentum | Brier / taban | Sinyal oranı | Sinyal isabeti | Ters sinyal | Ort. yönlü getiri | Maliyet sonrası |
|---|---|---|---|---|---|---|---|---|---|---|
| Zaman: 2026-12-20 (öncekilerle öğrenildi) | 28740 | 53.5% | 47.1% | 48.9% | 0.6396 / 0.6411 | 0.0% | — | — | — | — |
| Coin dışarıda: BTCUSDT | 28787 | 54.5% | 46.3% | 48.7% | 0.6383 / 0.6405 | 0.0% | 0.0% | 60.0% | -0.2239% | -0.3039% |
| Coin dışarıda: ETHUSDT | 28787 | 56.5% | 44.7% | 48.8% | 0.6329 / 0.6354 | 0.0% | — | — | — | — |
| Coin dışarıda: HYPEUSDT | 28787 | 51.9% | 48.1% | 49.5% | 0.6451 / 0.6441 | 1.1% | 32.2% | 28.6% | 0.0058% | -0.0742% |
| Coin dışarıda: SOLUSDT | 28787 | 53.4% | 47.3% | 48.3% | 0.6341 / 0.6356 | 0.2% | 20.4% | 22.2% | -0.0319% | -0.1119% |
| Coin dışarıda: TRXUSDT | 28787 | 52.6% | 47.9% | 47.5% | 0.6548 / 0.6555 | 0.0% | — | — | — | — |

Öğrenilen ağırlıklar (tüm veri, işaretli; negatif = geçmişte ters çalıştı): orderBook +0.059, aggressive -0.026, cvd -0.184, volumeMomentum -0.150, priceStructure -0.310, supportResistance -0.077, openInterest -0.008, volatility -0.034, liquidity +0.021, regime +0.130

## 5 DK

Kayıt: 143895 · Gerçekleşen sınıflar UP/DOWN/YATAY: 27.2% / 26.1% / 46.6%

| Test | n | Yön isabeti (öğrenilmiş) | İlk sürüm ağırlıkları | 30 sn momentum | Brier / taban | Sinyal oranı | Sinyal isabeti | Ters sinyal | Ort. yönlü getiri | Maliyet sonrası |
|---|---|---|---|---|---|---|---|---|---|---|
| Zaman: 2026-12-20 (öncekilerle öğrenildi) | 28700 | 53.8% | 47.0% | 48.7% | 0.6390 / 0.6404 | 0.0% | 0.0% | 33.3% | -0.1418% | -0.2218% |
| Coin dışarıda: BTCUSDT | 28779 | 54.2% | 46.5% | 48.6% | 0.6327 / 0.6349 | 0.5% | 27.4% | 31.1% | -0.0282% | -0.1082% |
| Coin dışarıda: ETHUSDT | 28779 | 57.3% | 44.4% | 48.8% | 0.6274 / 0.6303 | 0.0% | — | — | — | — |
| Coin dışarıda: HYPEUSDT | 28779 | 53.1% | 47.4% | 49.5% | 0.6488 / 0.6479 | 0.8% | 32.6% | 24.7% | 0.0289% | -0.0511% |
| Coin dışarıda: SOLUSDT | 28779 | 52.9% | 47.8% | 48.1% | 0.6291 / 0.6298 | 0.3% | 31.3% | 21.9% | -0.0006% | -0.0806% |
| Coin dışarıda: TRXUSDT | 28779 | 52.2% | 48.5% | 47.9% | 0.6611 / 0.6616 | 0.0% | — | — | — | — |

Öğrenilen ağırlıklar (tüm veri, işaretli; negatif = geçmişte ters çalıştı): orderBook +0.073, aggressive -0.011, cvd -0.150, volumeMomentum -0.144, priceStructure -0.303, supportResistance -0.113, openInterest -0.003, volatility -0.024, liquidity -0.003, regime +0.177


## Tehlike etiketleri ve kırılım riski ne kadar işe yarıyor? (ilk sürüm motoru, 5 coin × 5 gün)

Sert düşüş = ufuk içinde fiyatın yatay eşiğinin 3 katından fazla aşağı inmesi; sert yükseliş simetrik.

### 30s

| Kırılım riski | n | P(DOWN) | P(UP) | Sert düşüş olasılığı |
|---|---|---|---|---|
| 0-20 | 91596 | 25.2% | 24.8% | 6.1% |
| 20-35 | 42678 | 24.0% | 25.2% | 6.7% |
| 35-50 | 9188 | 23.3% | 27.3% | 9.1% |
| 50-65 | 522 | 24.9% | 35.8% | 13.6% |
| 65-101 | 1 | 100.0% | 0.0% | 100.0% |
| tümü | 143985 | 24.8% | 25.1% | 6.5% |

| Etiket | n | P(DOWN) | P(UP) | Sert düşüş | Sert yükseliş |
|---|---|---|---|---|---|
| SUPPORT_HOLDING | 53529 | 25.7% | 24.9% | 6.0% | 7.6% |
| SUPPORT_WEAKENING | 49985 | 24.3% | 25.6% | 6.2% | 5.9% |
| BREAKOUT_UP | 18231 | 28.2% | 25.5% | 7.6% | 9.1% |
| SUPPORT_BREAKDOWN | 16976 | 24.6% | 27.2% | 7.8% | 6.4% |
| FALSE_BREAKOUT | 4461 | 27.0% | 27.2% | 7.0% | 8.1% |
| BUYER_ABSORPTION | 2287 | 24.4% | 25.0% | 7.0% | 7.0% |
| SELLER_ABSORPTION | 2226 | 25.0% | 24.4% | 6.7% | 7.8% |
| LIQUIDITY_TRAP | 1701 | 28.3% | 30.2% | 8.4% | 10.9% |
| LONG_SQUEEZE | 115 | 20.9% | 28.7% | 14.8% | 7.0% |
| POSSIBLE_FREE_FALL | 25 | 28.0% | 36.0% | 16.0% | 16.0% |
| MOMENTUM_REVERSAL | 7 | 14.3% | 28.6% | 0.0% | 0.0% |
| (taban) | 143985 | 24.8% | 25.1% | 6.5% | 6.8% |

Kategori yön isabeti (yatay hariç): orderBook 51.4%, aggressive 49.1%, cvd 47.8%, volumeMomentum 47.5%, priceStructure 48.1%, supportResistance 48.9%, openInterest 47.8%, volatility 46.9%, liquidity 49.8%, regime 50.2%, S_default 48.2%

### 1m

| Kırılım riski | n | P(DOWN) | P(UP) | Sert düşüş olasılığı |
|---|---|---|---|---|
| 0-20 | 91589 | 26.6% | 26.0% | 7.1% |
| 20-35 | 42675 | 25.3% | 26.7% | 7.8% |
| 35-50 | 9188 | 24.5% | 29.1% | 9.8% |
| 50-65 | 522 | 23.6% | 35.2% | 14.2% |
| 65-101 | 1 | 100.0% | 0.0% | 100.0% |
| tümü | 143975 | 26.1% | 26.5% | 7.5% |

| Etiket | n | P(DOWN) | P(UP) | Sert düşüş | Sert yükseliş |
|---|---|---|---|---|---|
| SUPPORT_HOLDING | 53527 | 26.9% | 26.2% | 6.8% | 9.0% |
| SUPPORT_WEAKENING | 49979 | 25.4% | 26.8% | 7.2% | 7.1% |
| BREAKOUT_UP | 18227 | 29.2% | 25.6% | 8.1% | 9.9% |
| SUPPORT_BREAKDOWN | 16976 | 24.7% | 27.6% | 8.3% | 7.4% |
| FALSE_BREAKOUT | 4461 | 28.3% | 27.7% | 7.5% | 8.7% |
| BUYER_ABSORPTION | 2287 | 25.7% | 27.3% | 7.7% | 8.9% |
| SELLER_ABSORPTION | 2226 | 25.9% | 25.1% | 7.1% | 8.9% |
| LIQUIDITY_TRAP | 1701 | 29.2% | 29.4% | 8.9% | 11.8% |
| LONG_SQUEEZE | 115 | 24.3% | 27.0% | 10.4% | 9.6% |
| POSSIBLE_FREE_FALL | 25 | 28.0% | 40.0% | 24.0% | 16.0% |
| MOMENTUM_REVERSAL | 7 | 14.3% | 42.9% | 0.0% | 0.0% |
| (taban) | 143975 | 26.1% | 26.5% | 7.5% | 8.1% |

Kategori yön isabeti (yatay hariç): orderBook 52.8%, aggressive 49.0%, cvd 47.6%, volumeMomentum 47.1%, priceStructure 47.9%, supportResistance 49.0%, openInterest 46.9%, volatility 45.9%, liquidity 50.8%, regime 50.4%, S_default 47.8%

### 5m

| Kırılım riski | n | P(DOWN) | P(UP) | Sert düşüş olasılığı |
|---|---|---|---|---|
| 0-20 | 91528 | 26.9% | 26.7% | 9.5% |
| 20-35 | 42656 | 25.1% | 27.8% | 10.3% |
| 35-50 | 9188 | 23.9% | 30.0% | 11.4% |
| 50-65 | 522 | 24.9% | 32.4% | 14.0% |
| 65-101 | 1 | 0.0% | 0.0% | 100.0% |
| tümü | 143895 | 26.1% | 27.2% | 9.9% |

| Etiket | n | P(DOWN) | P(UP) | Sert düşüş | Sert yükseliş |
|---|---|---|---|---|---|
| SUPPORT_HOLDING | 53488 | 26.8% | 27.0% | 8.8% | 12.1% |
| SUPPORT_WEAKENING | 49954 | 24.9% | 27.7% | 9.1% | 10.6% |
| BREAKOUT_UP | 18195 | 28.7% | 23.9% | 8.6% | 10.7% |
| SUPPORT_BREAKDOWN | 16976 | 23.3% | 27.8% | 9.7% | 8.6% |
| FALSE_BREAKOUT | 4461 | 26.4% | 26.4% | 7.4% | 9.9% |
| BUYER_ABSORPTION | 2285 | 24.8% | 28.6% | 9.8% | 12.8% |
| SELLER_ABSORPTION | 2225 | 26.1% | 29.1% | 10.6% | 13.5% |
| LIQUIDITY_TRAP | 1701 | 27.7% | 27.0% | 8.1% | 12.5% |
| LONG_SQUEEZE | 115 | 24.3% | 20.0% | 11.3% | 7.8% |
| POSSIBLE_FREE_FALL | 25 | 40.0% | 16.0% | 28.0% | 8.0% |
| MOMENTUM_REVERSAL | 7 | 28.6% | 14.3% | 28.6% | 14.3% |
| (taban) | 143895 | 26.1% | 27.2% | 9.9% | 11.2% |

Kategori yön isabeti (yatay hariç): orderBook 55.0%, aggressive 48.8%, cvd 47.2%, volumeMomentum 47.4%, priceStructure 47.3%, supportResistance 48.5%, openInterest 48.8%, volatility 46.2%, liquidity 50.5%, regime 51.1%, S_default 47.0%
