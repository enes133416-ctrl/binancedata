# Tur 3 (agresif): kilit ve test öncesi tahminler

Hedef: her 1000 $'ı 3 günde 10 000 $'a çıkarmak. Bu dosya ve `backtest/v3/` kodu, stratejiler test
penceresinde (05.12 05:13 → 08.12 05:12) **çalıştırılmadan** commit'lendi.

## Yöntem (kopyasız)
- Motor: v2 nedensel motoru (strateji yalnızca kapanmış mumu görür, emir bir sonraki mumda işler).
  Motora tek ek: `grp/cancel` (bir yön dolunca karşı yönün emirlerini iptal).
- Her şey yalnızca **eğitim verisinde** (20.11 → 05.12) yapıldı:
  1. İlk agresif set (aralık avcısı, trend turbo, şok avcısı, OU katmanlı ızgara, VWAP scalper) 4 eğitim penceresinde
     test edildi: aralık ve OU ızgarası 1000 $ → ~280 $ (eridi). Aralık girişlerinin %77'si stop oldu.
  2. Olay çalışması: dönüş (fade) sinyallerinin kenarı yok; 15 dk sert hareket sonrası 60 dk DEVAM +71 bp (t=2.5),
     güçlü momentum +131 bp, şok sonrası 120 dk +238 bp, akış onaylı kırılım +31 bp.
  3. Stratejiler momentum-devam ailesine göre yeniden kuruldu; H (tutma süresi) ve risk çarpanı 4 eğitim penceresinin
     geometrik ortalamasını en yükseğe çıkaracak şekilde seçildi (risk artırınca büyüme düşüyorsa artırılmadı).
- Maliyet: taker %0.05 + %0.03 kayma, maker %0.02, fonlama 8 saatte %0.01, likidasyon bakım marjı %0.5.

## 5 strateji (ortak: rejim ölçümü ARALIK/TREND/ŞOK/NÖTR, 3 kayıptan sonra büyüklük yarıya, kısmi kâr,
## kâr sonrası başa baş + iz süren stop, zaman stopu, ters sinyalde çevirme)
| # | Strateji | Tetik | Kaldıraç / risk | Eğitim geo-ort. |
|---|---|---|---|---:|
| 1 | İvme patlaması devamı | 15 dk hareket > 2σ√15 (>4σ'da yarım büyüklük) | ≤10x, %8 | 1 009 $ |
| 2 | Güçlü trend turbo + piramit | |S|>2.5 ve ER60>0.3, 2 piramit (+4x) | ≤25x, %24 | 1 184 $ |
| 3 | Şok avcısı | hacim+hareket şoku: trendde devam, değilse onaylı dönüş, dönüş stop olursa çevirme | ≤15x, %12-16 | 1 047 $ |
| 4 | Emir akışı momentumu | taker akışı |z|>2, H=120 | ≤15x, %12 | 1 023 $ |
| 5 | Akış onaylı Donchian kırılımı | 60 dk kırılım + akış z>1 | ≤20x, %16 | 1 154 $ |

Rejim çarpanları: trend yönünde ×1.25, trend tersine ×0.5, aralıkta ×0.5.

## Test penceresi tahminleri (1000 $ → 08.12 05:12)
| # | Tahmin | Aralık |
|---|---:|---:|
| 1 | 1 000 $ | 800 – 1 350 $ |
| 2 | 1 150 $ | 700 – 2 000 $ |
| 3 | 1 050 $ | 800 – 1 300 $ |
| 4 | 1 000 $ | 800 – 1 300 $ |
| 5 | 1 100 $ | 750 – 3 000 $ |
| **Toplam** | **5 300 $** | |

Dürüst beklenti: 4 eğitim penceresinin hiçbirinde hiçbir strateji 10 000 $'a yaklaşmadı (en iyi: 3 248 $).
Bir stratejinin 3 günde 10 000 $'a ulaşma olasılığını %5'in altında görüyorum.
