# Tur 2: 5 ana strateji ve test öncesi tahminler

Bu dosya ve `backtest/v2/` kodu, stratejiler test penceresinde (05.12 05:13 → 08.12 05:12)
**hiç çalıştırılmadan** commit'lendi. Bundan sonra parametre değişmeyecek.

## Kopya çekmeme kuralları
- Motor (`motor.py`) stratejiye her dakika yalnızca o an kapanan mumu verir; strateji fiyat dizisine erişemez,
  geçmişi kendisi biriktirir. Emirler bir sonraki mumda işlenir. `test_nedensellik.py` veri kesildiğinde geçmiş
  kararların birebir aynı kaldığını doğrular.
- Isınma: test başlangıcından önceki 3 gün (02.12 → 05.12) indikatörleri ısıtmak için verilir, işlem yapılmaz.
- Ayarlar yalnızca **eğitim penceresinde** (02.12 → 05.12, test öncesi veri) yapıldı:
  - 3. strateji eşikleri 3σ/4σ → 2.5σ/2.5σ (eğitimde sıfır olay üretiyordu).
  - Avellaneda-Stoikov piyasa yapıcı elendi (24 varyantın hepsi eğitimde zarar), yerine emir akışı stratejisi geldi.
  - Hedge topluluğu: maliyet farkında ödül, η 1→0.5, ≤3x→≤2x, yarım→çeyrek Kelly, %20→%50 eşik (eğitimde aşırı işlem).
- Dürüstlük notu: 1. turda test penceresinin kaba şeklini (önce yükseliş, sonra 7 Aralık'ta sert düşüş) gördüm.
  Bu bilgiyi kullanmamak için tüm stratejiler long/short simetrik; hiçbirinde yön önyargısı yok.
  Ayrıca aynı kod, test öncesi birkaç 3 günlük pencerede de çalıştırılıp sağlamlık raporlanacak.

## Maliyet varsayımları
Perp benzeri hesap (spot fiyat üzerinden simüle; bulut sunucusundan Binance futures erişilemiyor):
maker %0.02, taker %0.05, piyasa/stop kayması %0.03, fonlama 8 saatte %0.01, bakım marjı %0.5.
Limit emir fiyat 1 tick (0.01) geçilmeden dolmaz. Mum içinde stop önce sayılır (kötümser yol).

## 5 strateji
1. **Çok ufuklu momentum + volatilite hedefleme + piramit (≤5x)**: 15/30/60/120/240 dk normalize getirilerin
   ortalaması S. |S|>1.5'te giriş, saatlik %3 oynaklık hedefine göre büyüklük, kâr ettikçe 1σ adımlarla piramit
   (anti-martingale), chandelier stop 2.5σ, S işaret değiştirince çıkış.
2. **Ornstein-Uhlenbeck istatistiksel dönüş (≤2x)**: 120 dk AR(1) → μ, yarı ömür, denge σ. Yalnızca
   VR(10)<0.9, yarı ömür 3-60 dk ve trend yokken |z|>2'de limitle ters giriş; hedef μ, stop z=4.5,
   z=3'te tek ek giriş (küçük martingale bileşeni).
3. **Hacim patlaması / kapitülasyon dönüşü (≤4x)**: hacim z≥2.5 ve 15 dk hareket ≥2.5σ, onay mumu gelirse
   tersine; hedef %50 geri alım, risk %2.
4. **Emir akışı dengesizliği (≤3x)**: 15 dk taker alış/satış dengesizliği z>2 iken fiyat henüz gitmemişse akış
   yönünde; akış dönünce/30 dk sonra çık. (Eğitimde ~başa baş: zayıf kenar beklentisi.)
5. **Hedge çevrimiçi öğrenen topluluk (≤2x)**: 6 uzman (momentum ×2, dönüş, EMA, Bollinger, nakit), üstel
   ağırlıklar, çeyrek-Kelly kaldıraç.

## Eğitim penceresi sonuçları (02.12 → 05.12, al-tut 859 $)
1 → 1046.18 $ · 2 → 971.77 $ · 3 → 1007.83 $ · 4 → 1003.41 $ · 5 → 950.58 $ · toplam 4979.77 $

## Test penceresi tahminlerim (1000 $ → 08.12 05:12)
| # | Strateji | Tahmin | Aralık |
|---|---|---:|---:|
| 1 | Momentum + vol hedefleme | 1 080 $ | 950 – 1 200 $ |
| 2 | OU istatistiksel dönüş | 980 $ | 950 – 1 010 $ |
| 3 | Kapitülasyon dönüşü | 1 010 $ | 970 – 1 060 $ |
| 4 | Emir akışı | 995 $ | 960 – 1 030 $ |
| 5 | Hedge topluluğu | 980 $ | 900 – 1 060 $ |
| | **Toplam** | **5 045 $** | |
