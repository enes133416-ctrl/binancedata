# SOXL / SOXS mesai dışı aralık stratejisi: backtest

Binance USDT-M **TradFi perpetual** kontratları `SOXLUSDT` ve `SOXSUSDT`, 1 dakikalık mumlar.
Veri zamanı: **2026-12-09 17:38 ET** (Türkiye saatiyle 2026-12-10 01:38) itibarıyla son 2 gün
(istenen pencere) ve doğrulama için son 120 gün.

> Bu bir analizdir, yatırım tavsiyesi değildir. Geçmiş sonuç gelecek kazancı garanti etmez.

![120 günlük bakiye](../docs/soxs_backtest_equity.png)

## 1. Orijinal yöntem (senin tarifin)

* ABD borsası kapalıyken işlem (pre-market, after-hours, gece, hafta sonu, tatil). DST dahil
  NYSE takvimi kullanıldı.
* Aralık: son 30 dakikanın kutusu, genişlik %0.3–1.0, iki kenara da en az 2 kez gidip gelmiş
  (örnekteki 56–56.4 = %0.71).
* Fiyat kutunun alt %25'indeyken: alt seviye +0.02'ye long, alt seviye −0.02'ye short.
  Her biri 50$ teminat × 10x, ilk dolan diğerini iptal eder.
* TP ve SL %10 ROI'de (10x'te %1 fiyat hareketi). Bakiye büyüdükçe işlem büyüklüğü de büyür
  (her emir bakiyenin %50'si).

### Son 2 gün (2026-12-07 17:39 → 12-09 17:38 ET), 100$ ile

| | işlem | kazanma | net | maks. düşüş |
|---|---|---|---|---|
| SOXL | 5 | %40 | **−7.38$** | %11.6 |
| SOXS | 7 | %71 | **+13.02$** | %5.5 |

2 günde SOXS kârlı görünüyor ama **5–7 işlem şans ile beceriyi ayırt edemez**. Aynı kurallar
120 günde çalıştırıldığında sonuç: **SOXL −%97, SOXS −%90** (ücretler hiç olmasa bile −%82 / −%78).

## 2. Bulunan eksiklikler

1. **Short neredeyse hiç dolmuyor.** Sinyal fiyat 56 civarındayken geliyor, 56.02 long
   anında doluyor ve short iptal oluyor. 120 günde işlemlerin %90–96'sı long. Yöntem pratikte
   "destekte al"a dönüşüyor. Son 2 günün 12 işleminin 12'si de long.
2. **Destekten sekme yok.** Kutunun dibinde fiyatın +0.5 kutu yükselme ihtimali %47, −0.5
   kutu düşme ihtimali %51. Fiyat neredeyse rastgele yürüyüş. Dipten al, tepeden sat
   (fade) mantığı 120 günde %30–37 isabet verdi; bu, şansla beklenen oranla (~%38) aynı.
3. **TP kutudan büyük.** %1'lik TP, %0.7'lik kutunun dışında kalıyor. "Aralıkta kalırsa kâr
   al" senaryosu kendi içinde çelişiyor.
4. **1:1 risk/ödül + ücretler.** TP = SL olduğunda kâr için %50'nin üstünde isabet gerekir.
   Ücretlerle (giriş taker %0.05, çıkış %0.02–0.05, 10x kaldıraç) eşik yaklaşık %55. Gerçekleşen
   isabet %45–48.
5. **0.02 ofset gürültüden küçük.** 0.02, fiyatın yaklaşık %0.05'i. Mesai dışında ortalama
   1 dakikalık mum %0.35–0.42 oynuyor, yani her iki emir de dakikalar içinde rastgele
   tetiklenebilir.
6. **Haber saatleri.** 08:30 ET'de ABD makro verisi (enflasyon, istihdam) açıklanıyor ve tam
   "pre-market" penceresine düşüyor. Örnek: 14 Ekim 08:30'da SOXL bir dakikada −%4, 23 Kasım
   08:55'te iki dakikada +%11. %1'lik stop bu boşlukları koruyamaz.
7. **Risk sabit değil.** Bakiyenin %50'si × 10x = 5x pozisyon. Stop %1 olsa da tek işlem
   bakiyenin yaklaşık %5'ini götürüyor ve art arda kayıplar bileşik olarak eriyor.
8. **SOXL ve SOXS aynı bahis.** İkisi aynı endeksin (SOX) zıt yönlü 3x ETF'leri: dakikalık
   getirileri −0.97 korelasyonlu. İkisinde aynı anda işlem açmak çeşitlendirme değil,
   aynı riski ikiye katlamaktır.

## 3. Test edip **işe yaramadığını** gördüklerim

* **Fade (dipte limit al, tepede limit sat, maker ücret):** 120 günde −%57 ile −%99 arası.
* **SOXL→SOXS gecikme arbitrajı:** bir sonraki dakikaya korelasyon yalnızca −0.04.
* **SOXL+SOXS spread geri dönüşü:** ortalama dönüş %0.04–0.08, iki bacağın ücreti
  %0.1–0.2. Ücretten sonra kâr kalmıyor.
* **Sabit yüzdelik kutu genişliği (%0.4–1.5) ile kırılım:** eğitimde iyi, doğrulamada
  sinyal neredeyse kayboldu (38 günde 3–5 işlem), çünkü Kasım'da volatilite çok arttı.

## 4. Yeni yöntem: sıkışma kırılımı (momentum)

Kutu mantığı korunuyor ama **yön tersine çevrildi**: kutunun içinde işlem yok, kutu
**gerçekten kırılınca** kırılım yönünde işlem var.

| Kural | Değer | Neden |
|---|---|---|
| Kutu | son **90 dk**, iki kenara da ≥2 ziyaret | gerçek sıkışma |
| Kutu yüksekliği | son 24 saatin ortalama 1 dk mum boyunun **4–10 katı** | volatiliteye uyum; sabit % rejim değişince bozuluyor |
| Giriş | bir 1 dk mumu kutunun **%10 dışında kapanınca**, sonraki mumun açılışında market | 0.02'lik dokunuş değil, kapanış teyidi |
| Stop | kutunun **ortası** | kırılım başarısızsa erken çık |
| Hedef | kırılış fiyatından **2.5 kutu** öteye | kazanan işlemler kaybedenlerin yaklaşık 2.5 katı; %40 isabet yeterli |
| Zaman stopu | 120 dk | hareket gelmezse çık |
| Risk | stop olursa bakiyenin **%2'si** kaybedilir (kaldıraç ≤10x) | bileşik büyüme korunur, bakiyeyle orantılı büyür |
| Saatler | sadece ABD borsası kapalıyken, **hafta sonu yok** | hafta sonu likidite 3–10 kat düşük; sonucu bozuyor |
| Yasak pencereler | 08:25–09:35, 15:55–16:15, 03:55–04:10 ET | makro veri, açılış/kapanış müzayedesi, bilanço, pre-market açılışı |

Parametreler **yalnızca eğitim döneminde** seçildi (576 + 432 kombinasyonluk tarama; kural:
iki sembolde de en kötü kâr faktörü en yüksek olan, sembol başı ≥40 işlem). Doğrulama ve
son 2 gün seçimde hiç kullanılmadı.

### Sonuçlar (her dönem 100$ ile başlar, ücret + kayma dahil)

| Dönem | Sembol | Orijinal | Yeni | Yeni: işlem / isabet / PF / maks. düşüş |
|---|---|---|---|---|
| Eğitim (11 Ağu–30 Eki, 80 gün) | SOXL | −%97.4 | **+%59.1** | 119 / %45 / 1.28 / %22 |
| | SOXS | −%90.2 | **+%118.2** | 137 / %47 / 1.42 / %16 |
| Doğrulama (30 Eki–7 Ara, 38 gün) | SOXL | +%28.5 | **+%11.8** | 52 / %40 / 1.16 / %16 |
| | SOXS | −%65.8 | **+%29.7** | 54 / %46 / 1.38 / %18 |
| **Son 2 gün (istenen)** | SOXL | −%7.4 | **+%0.05** | 5 / %40 / 1.01 / %6 |
| | SOXS | +%13.0 | **−%2.2** | 6 / %33 / 0.74 / %8 |

Son 2 gün yeni yöntem için başa baş geçti: sembol başına 3–4 stop × ~2$, 1 zaman stopu ve 1 hedef × ~+5.5–5.9$. %40 isabetli
bir sistemde 5–6 işlemlik bir pencere için bu normal dalgalanma.

### Dayanıklılık

| Senaryo | Eğitim SOXL / SOXS | Doğrulama SOXL / SOXS |
|---|---|---|
| Ücretler 2 katı (taker %0.10) | +%20.5 / +%56.9 | +%5.1 / +%22.0 |
| Kayma 3 katı (%0.06) | +%28.1 / +%69.2 | +%6.5 / +%23.6 |
| Risk %1 (yarım boy) | +%28.2 / +%50.8 (DD %11 / %8) | +%6.4 / +%14.7 (DD %8 / %9) |
| Hafta sonu dahil | +%9.7 / +%31.5 | +%1.9 / +%7.5 |
| Hedef 1 kutu (yakın TP) | −%0.2 / +%24.3 | −%3.4 / +%22.6 |
| Senin boyutun (5x bakiye, sabit) | +%5.0 / +%109 (DD %62 / %44) | −%5.5 / +%67 (DD %62 / %62) |

En önemli iki değişiklik: **uzak hedef (2.5 kutu)** ve **bakiyenin %2'si risk**. Aynı sinyal
senin pozisyon boyutunla %62 düşüş yaşıyor.

## 5. Dürüst uyarılar

* **Kenar ince.** Kâr faktörü 1.16–1.42 aralığında. Kârın büyük kısmı az sayıdaki büyük
  kırılımdan geliyor ve isabet %40–47. Art arda 5–8 stop normal karşılanmalı.
* **Tek rejim.** 120 günde SOXL 134 → 38'e düştü, yarı iletkenlerde çok volatil bir dönemdi.
  Sakin bir piyasada kırılımlar daha az ve daha zayıf olabilir.
* **Veri madenciliği riski.** Yaklaşık 1000 kombinasyon tarandı. Doğrulamada pozitif kalması
  iyi bir işaret ama 38 günlük ~50 işlem kesin kanıt değil. Gerçek parayla başlamadan önce
  1–2 hafta kâğıt üzerinde (veya minimum boyutla) izlenmeli.
* **SOXL ile SOXS'u aynı anda çalıştırmak** aynı kırılıma iki kez girmek demek (son 2 günde
  02:09 ve 07:36 işlemleri birebir aynanın tersi). Tek bir hesapta ya birini seç ya da
  riskini ikiye böl (her biri %1).
* **Simülasyon sınırları.** 1 dakikalık mum içindeki sıra tahmin ediliyor (yeşil mumda önce
  dip, kırmızıda önce tepe; TP ve SL aynı mumdaysa stop sayılıyor). Ücretler standart VIP0
  varsayıldı (maker %0.02, taker %0.05, kayma %0.02). TradFi kontratlarında ücret farklıysa
  `--taker/--maker` ile değiştir. Funding yok sayıldı (bu kontratlarda neredeyse hep 0).
  Tasfiye fiyatı kontrol ediliyor, ama ABD açılışındaki büyük boşluklar stopun çok ötesinde
  dolabilir.

## Çalıştırma

```bash
python3 -m backtest.run                         # son 2 gün, iki strateji
python3 -m backtest.run --trades                # tüm işlemler
python3 -m backtest.run --fetch                 # veriyi yenile (30 gün, ilk gün ısınma)
python3 -m backtest.run --data-days 120 --split # eğitim / doğrulama / test
python3 -m backtest.run --taker 0.001 --slippage 0.0006   # stres
python3 -m backtest.chart -o docs/soxs_backtest_equity.svg # grafik
```

`fapi.binance.com` ABD sunucularından HTTP 451 döndürüyor. `backtest/fetch.py` aynı halka açık
uç noktalara `www.binance.com/fapi` üzerinden erişiyor.

Dosyalar: `engine.py` (mum mum emir/TP/SL motoru), `strategies.py` (`baseline` ve `FINAL`),
`sessions.py` (NYSE takvimi), `research.py` (eğitim/doğrulama/test bölümü), `fetch.py`,
`run.py`, `chart.py`. Testler: `python3 -m unittest tests.test_backtest -v`.
