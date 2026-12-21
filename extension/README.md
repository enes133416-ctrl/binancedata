# Binance Futures Kısa Vade Yön Analizcisi (Chrome eklentisi, MV3)

Binance USDⓈ-M vadeli işlem sayfasının üzerinde açılan, sürüklenebilir/küçültülebilir bir analiz paneli.
Yalnızca **herkese açık piyasa verisi** kullanır: API anahtarı istemez, bakiye görmez, emir gönderemez.
Bu bir analiz ve karar destek aracıdır, yatırım tavsiyesi değildir.

![panel](docs/panel.png)

*Uçtan uca test görüntüsü: 2026-12-19 BTCUSDT gerçek işlemleri gerçek zamanlı oynatıldı; emir defteri sentetik (bu yüzden LIQUIDITY TRAP çıktı).*

## Kurulum
1. Bu klasörü (`extension/`) bilgisayara indirin (repo'yu klonlayın ya da ZIP indirip açın).
2. Chrome → `chrome://extensions` → sağ üstte **Geliştirici modu**nu açın.
3. **Paketlenmemiş öğe yükle** → `extension/` klasörünü seçin.
4. `https://www.binance.com/tr/futures/BTCUSDT` gibi bir vadeli sayfası açın: panel sağ üstte belirir.
   Araç çubuğundaki eklenti simgesi paneli açar/kapatır. Vadeli sayfası dışında tıklarsanız panel ayrı sekmede açılır.

Not: Binance bazı ülkelerden/sunuculardan (ör. ABD) vadeli API'yi engeller (HTTP 451). Panel bu durumda bunu açıkça yazar.

## Panelde ne var
- **Analiz:** son fiyat ve veri zaman damgası, veri durumu (canlı / gecikmeli / eski), FINAL ANALYSIS
  (LONG BIAS / SHORT BIAS / WAIT / NO TRADE / BELİRSİZ), 30 sn · 1 · 3 · 5 dk için yukarı/yatay/aşağı olasılıkları,
  alış/satış baskısı, defter dengesizliği, CVD, momentum, volatilite, rejim, büyük oyuncu davranışı,
  destek/direnç bölgeleri ve güçleri, kırılım riski, özel durumlar (SUPPORT BREAKDOWN, POSSIBLE FREE FALL,
  SHORT/LONG SQUEEZE, ABSORPTION, LIQUIDITY TRAP, FALSE BREAKOUT, MOMENTUM REVERSAL…) ve yalnızca gerçek
  veriden üretilen Türkçe rapor. Her özel durumun yanında, geçmiş veride o etiketten sonra ne olduğu (sıklık) yazar.
- **Tarama:** tüm USDT-M sembolleri; likidite/spread filtresi, ağırlık bütçeli önceliklendirme;
  yükseliş adayları, düşüş adayları, en yüksek kırılım riski.
- **Doğrulama:** panel açıkken her tahmin kaydedilir (IndexedDB), ufuk dolunca gerçek fiyatla sonuçlandırılır.
  Walk-forward: yön isabeti, precision/recall/F1, Brier, kalibrasyon, yanlış sinyal oranı, MFE/MAE; CSV dışa aktarma;
  kendi verinizle kalibrasyon/ağırlık uygulama.
- **Ayarlar:** karar eşikleri (marj, min olasılık, min güven, maks spread, maliyet), tarama ayarları.

## Motor nasıl karar veriyor (kısaca)
10 kategori (emir defteri, agresif akış, CVD, hacim/momentum, fiyat yapısı, destek/direnç, OI/funding,
volatilite, likidite, rejim) her biri −1…+1 skor ve 0…1 güvenilirlik üretir. Her ufuk için işaretli ağırlıklarla
birleşik skor S hesaplanır; S, geçmiş veriyle öğrenilmiş kalibratörle P(yukarı/yatay/aşağı)'ya çevrilir.
Ağırlıklar ve kalibratör `src/defaultModel.js` içindedir ve `tools/build_default_model.js` ile gerçek geçmiş
veriden üretilir. Karar sırası: veri eski/eksik → BELİRSİZ; spread ya da beklenen hareket maliyetin altında → NO TRADE;
ufuklar çelişiyor → WAIT; kalibre avantaj (P yön − P ters) marjın, olasılık ve güven eşiğinin üstünde ve
maliyeti karşılıyorsa → LONG/SHORT BIAS (POSSIBLE FREE FALL / squeeze uyarıları ters yönü engeller); aksi halde WAIT/NO TRADE.

## Doğrulanmış başarı
Ayrıntı: [docs/VALIDATION.md](docs/VALIDATION.md). Özet (5 coin × 5 gün gerçek Binance verisi, örneklem dışı,
yatay sonuçlar hariç yön isabeti): 30 sn %53,3 · 1 dk %53,5 · 3 dk %53,5 · 5 dk %53,8; coin dışarıda bırakma testinde
%51–57. Olasılıklar taban oranlarına yakındır; eşiği geçen sinyal çok seyrektir ve 0,08% maliyet sonrası
kâr göstermemiştir. Bu yüzden panel çoğu zaman WAIT / NO TRADE üretir; bu bilinçli bir tasarımdır.

## Test
```bash
# birim testleri (çevrimdışı, sahte veri)
node --test tests/test_extension.js          # repo kökünden

# gerçek geçmiş veriyle çevrimdışı doğrulama
extension/tools/fetch_history.sh ./hist BTCUSDT,ETHUSDT 2026-12-18,2026-12-19
node extension/tools/offline_backtest.js --data ./hist --symbols BTCUSDT --days 2026-12-19 --dump btc.jsonl
node extension/tools/build_default_model.js --step 3 --margin 0.10 --cost 0.08 --report rapor.md btc.jsonl ...
node extension/tools/analyze_records.js --out sonuc.json btc.jsonl ...

# uçtan uca: eklentiyi gerçek Chromium'a yükler, gerçek işlemleri gerçek zamanlı oynatır, ekran görüntüsü alır
node extension/tools/e2e_replay.js --data ./hist --symbol BTCUSDT --day 2026-12-19 --start 17:20 --secs 150 --shot panel.png
```
Canlı test: eklentiyi yükleyip vadeli sayfasında birkaç dakika açık bırakın, **Doğrulama** sekmesinde
sonuçlanan tahminleri ve walk-forward tablosunu izleyin.

## Sınırlar
- Duvar takibi, iptal/tüketim ayrımı ve spoofing şüphesi yalnızca canlı tam defterle çalışır; geçmiş veride
  tam defter olmadığı için bunlar çevrimdışı doğrulanmadı.
- Mark fiyat, funding akışı ve likidasyonlar geçmiş veri dosyalarında yok; bu kısımlar da doğrulanmadı.
  Likidasyon akışı saniyede sembol başına en büyük tek emri verir, yani toplam bir alt sınırdır.
- Tarayıcı, akış yerine mum içindeki taker hacmini (yaklaşık akış) kullanır.
- REST uç noktalarının ağırlık değerleri tahmin edilmedi; bütçe Binance'in döndürdüğü `X-MBX-USED-WEIGHT-1M` başlığıyla izlenir.
