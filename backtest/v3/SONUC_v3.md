# Tur 3 (agresif) sonucu: SOXLB 05.12 05:13 → 08.12 05:12

Kilit commit `0306461`'den sonra çalıştırıldı; nedensellik testleri (v2 + v3) geçti.

| # | Strateji | Eğitim geo-ort. | Tahmin | **Test** | Maks. düşüş | İşlem | Komisyon |
|---|---|---:|---:|---:|---:|---:|---:|
| 1 | İvme patlaması devamı (≤10x) | 1 009 $ | 1 000 $ | **774.82 $** | %34.4 | 29 | 76.56 $ |
| 2 | Güçlü trend turbo + piramit (≤25x) | 1 184 $ | 1 150 $ | **723.19 $** | %48.3 | 2 | 18.61 $ |
| 3 | Şok avcısı (≤15x) | 1 047 $ | 1 050 $ | **873.28 $** | %12.7 | 3 | 33.22 $ |
| 4 | Emir akışı momentumu (≤15x) | 1 023 $ | 1 000 $ | **629.25 $** | %43.8 | 34 | 46.47 $ |
| 5 | Akış onaylı Donchian kırılımı (≤20x) | 1 154 $ | 1 100 $ | **747.00 $** | %57.1 | 40 | 182.00 $ |
| | **Toplam** | | 5 300 $ | **3 747.54 $** | | | |

Karşılaştırma: Tur 1 4 147.08 $ · Tur 2 (temkinli) 4 779.20 $ · Tur 3 (agresif) 3 747.54 $ · al-tut 4 680.09 $.

## Ne oldu
- Eğitimde ölçülen "sert hareket sonrası devam" kenarı (t=2.5) test penceresinde tutmadı: 1. strateji 29 işlemde %41 kazandı
  ama komisyon + stoplarla −%22.5.
- 5. strateji büyük düşüşü doğru yakaladı (07.12 03:32 short +296 $, 16:39 short +212 $) ama dalgalı saatlerdeki
  stoplar ve 182 $ komisyon (≤20x'te her gidiş-dönüş özsermayenin ~%3'ü) bunu sildi.
- 2. strateji iki işlem yaptı: biri doğru yönde ama piramit sonrası sıkı iz stopla −50 $, diğeri tam dipte (31.66) short, −227 $.
- Kaldıraç ve risk artınca, kenarı zayıf stratejilerin sonucu daha kötüleşti: Kelly'nin öngördüğü gibi.
