# binancedata: Claude için canlı Binance verisi (MCP eklentisi)

Bu repo, Claude'a **anlık Binance verisi** veren bir **MCP sunucusudur** (Claude'un "eklenti /
bağlayıcı" sistemi). Bağladığınızda Claude'a "BTC'nin emir defterinde büyük duvarlar nerede?",
"ETH 4 saatlik grafiği çiz ve yorumla" gibi sorular sorabilirsiniz. Claude cevabı o anki gerçek
veriden verir.

- API anahtarı **gerekmez**. Sadece herkese açık piyasa verisini okur, **işlem açamaz**.
- Spot ve vadeli işlem (USDⓈ-M perpetual) desteklenir.
- Sadece `mcp` paketine ihtiyaç duyar. Grafikler dahil her şey saf Python ile çalışır.

## Araçlar (Claude'un kullanabildiği komutlar)

| Araç | Ne verir |
|---|---|
| `get_price` | Bir veya birçok sembolün anlık fiyatı. Boş bırakılırsa tüm USDT (veya TRY, BTC…) çiftleri |
| `get_ticker_24h` | 24 saatlik değişim, yüksek/düşük, hacim, işlem sayısı, en iyi alış/satış |
| `get_order_book` | **Emir defteri**: spread, ±%0.1…%10 bantlarda alış/satış likiditesi, dengesizlik skoru, en büyük 5 duvar, kümülatif seviyeler, fiyat gruplama (örn. 100$'lık kovalar) |
| `get_book_tickers` | Tüm çiftlerin en iyi alış/satış fiyatı ve spread'i tek seferde |
| `get_klines` | **Mum verisi (OHLCV)**, 1s…1M, 5000 muma kadar, tarih aralığı seçilebilir, istenirse indikatörlerle |
| `get_candlestick_chart` | **Mum grafiği görseli (PNG)**: hacim ve EMA çizgileriyle. Claude grafiği görüp yorumlar |
| `get_technical_analysis` | Çoklu zaman dilimi: SMA/EMA, RSI, Stoch RSI, MACD, Bollinger, ATR, VWAP, trend, destek/direnç |
| `get_recent_trades` | Son işlemler: alıcı/satıcı baskısı, en büyük işlemler |
| `get_top_movers` | En çok yükselen / düşen / hacimli / işlem gören / oynak çiftler |
| `get_market_overview` | Tek çağrıda piyasa özeti (BTC, ETH…, yükselen/düşen sayısı, liderler) |
| `search_symbols` | Sembol arama (örn. "PEPE", "TRY") |
| `get_futures_metrics` | Vadeli: mark/index fiyat, funding (anlık + geçmiş), open interest (+ geçmiş), long/short oranları, taker alış/satış oranı |
| `scan_watchlist` | **Kısa vade sinyal taraması**: izleme listesindeki her coin için −100…+100 long/short skoru, nedenleri, giriş/hedef/stop, tahmini süre ve 5x/10x/20x izole kaldıraçta marjin getirisi + yaklaşık likidasyon |
| `soxl_coach` | **SOXLUSDT vadeli uzmanı + akıl hocası**: karar (DUR / BEKLE / DİKKATLİ GİR / UYGUN), önümüzdeki 1/2/5/15 dk için tipik ve sert fiyat aralığı, volatilite rejimi ve spike'lar, bugünün en sert 15/60/120 dk hareketleri, short/long sıkışması riski, ABD seansı ve sıcak saatler, 3x-20x için likidasyon mesafesi + 15/60 dk içinde likide olma olasılığı + şu anki en yüksek güvenli kaldıraç, açık pozisyon kontrolü ve disiplin kuralları |
| `binance_status` | Bağlantı kontrolü |

Semboller esnektir: `btc` → BTCUSDT, `eth/try` → ETHTRY, `SOL-USDC` → SOLUSDC.
Saatler varsayılan olarak Türkiye saatiyle (UTC+3) gösterilir.

![örnek grafik](docs/example_chart.png)

---

## SOXL uzmanı (akıl hocası)

`.claude/skills/soxl-uzmani/` skill'i, Claude Code bu repoda açıldığında (terminal, masaüstü, claude.ai/code,
mobil) otomatik yüklenir. SOXL hakkında her yazdığınızda `soxl_coach` aracını çağırıp canlı veriyle cevap verir.
Doğrudan çağırmak için `/soxl-uzmani` yazın. Örnekler:

- "Şu an SOXL short açılır mı? 20x düşünüyorum."
- "39.50'den 20x short'tayım, ne yapayım?"
- "1-2 dakika içinde nereye kadar düşer?"
- "Bugün 1 kez likide oldum, devam edeyim mi?"

Cevap her seferinde aynı karttır: karar, 1-2 dk aralık, risk, güvenli kaldıraç, varsa plan/pozisyon ve bir
akıl hocası notu. Disiplin kuralları skill dosyasındadır (2 likidasyondan sonra o gün işlem yok, 1 likidasyondan
sonra 60 dk mola + en fazla 5x, stopsuz işlem yok, 3 kat kârda yarısı ana cüzdana gider).

Terminalden aynı analiz:

```bash
python -m binance_mcp.cli coach --side short --lev 20 --entry 39.5 --liq-today 1
```

> Vadeli verisi ABD sunucularında engelli (HTTP 451). claude.ai/code bulut oturumlarında araç, SOXL'yi izleyen
> `SOXLBUSDT` spot paritesini vekil olarak kullanır ve bunu cevabında belirtir. Fonlama, OI ve long/short oranı
> için Türkiye'den yerel kurulum (Claude Desktop / Claude Code) gerekir.

---

## Sinyal Paneli (web/): 10 coin canlı tarama + Telegram

`web/` klasörü, tarayıcıda çalışan, sunucu gerektirmeyen bir **canlı sinyal paneli**dir. Varsayılan
izleme listesi: SUN, TRX, JST, GENIUS, SC, KMNO, HYPE, LUNC, NIGHT, LISTA (Ayarlar'dan değiştirilebilir).

- **Veri:** Binance USDⓈ-M vadeli WebSocket'leri (defter `/public`, işlem/mum/mark price `/market`),
  100 ms defter, anlık işlemler, 1s (işlemlerden üretilir) / 1m / 3m / 5m / 15m canlı mumlar, 1h / 1d,
  fonlama, açık pozisyon (OI), long/short oranı, likidasyon akışı. Vadeli erişilemezse otomatik spot yedeği.
- **Skor (−100…+100):** son 30 sn / 2 dk agresif alım-satım akışı, fiyata yakın defter dengesi,
  saniyelik ivme, 1/3/5 dk momentum, 15 dk trend filtresi, OI/fonlama; RSI aşırılık cezası ve hacim
  patlaması bonusu. Eşik birkaç saniye üst üste aşılınca, kâr/risk uygunsa ve hedef “max. süre”
  içinde tipik olarak ulaşılabiliyorsa **sinyal** düşer.
- **Plan:** limit giriş (en iyi alış/satış), hedef (min. %0,5, coinin oynaklığına göre), stop
  (ATR/spread/fiyat adımı tabanlı), tahmini süre (tipik + aralık), 5x/10x/20x izole için komisyon dahil
  marjin getirisi ve yaklaşık likidasyon fiyatı.
- **Bildirim:** ses, masaüstü bildirimi ve **Telegram** (bot token + chat id; kurulum adımları
  “Ayarlar & Telegram” sekmesinde). Token sadece tarayıcının localStorage'ında durur.
- **Sinyal kayıtları:** her sinyal kaydedilir, hedef/stop/zaman aşımı sonucu otomatik işlenir; coin ve
  skor aralığına göre isabet oranı, ortalama getiri ve ortalama süre gösterilir; CSV indirilebilir.

**Açmak için** (Türkiye'den; vadeli veri ABD sunucularında engelli):
- GitHub Pages: `main`'e birleştirince `https://enes133416-ctrl.github.io/binancedata/` adresinde yayınlanır
  (bir kerelik: Settings → Pages → Source: *GitHub Actions*).
- Veya yerelde: `cd web && python3 -m http.server 8000` → http://localhost:8000
  (`index.html`'i çift tıklayıp açmak da çalışır).
- URL seçenekleri: `?mode=spot` (spot verisine zorla), `?coins=HYPE,NIGHT,LUNC`.

Aynı skor mantığı MCP tarafında `scan_watchlist` aracı ve `python3 -m binance_mcp.cli scan` komutudur
(`binance_mcp/signals.py`; `tests/test_signals.py` iki motorun aynı skoru verdiğini kontrol eder).
Motor testleri: `node --test tests/test_engine.js`.

> Bu bir analiz aracıdır, yatırım tavsiyesi değildir ve emir açamaz. Önce “Sinyal kayıtları” sekmesinde
> en az 30-50 sinyalin isabetini görün; 20x kaldıraçta %5 ters hareket pozisyonu tasfiye eder.

---

## Emir Defteri Etki Modeli (Tampermonkey, Binance sayfasında)

`web/userscripts/binance-orderbook-impact.user.js`, Binance'in işlem sayfasında (`/trade/BTC_USDT`,
`/futures/SOXLUSDT` vb.) sağ altta açılan sürüklenebilir bir paneldir. Sorduğu soru şu: **"Defterdeki bu
alım/satım duvarları gerçekleşirse fiyat nereye gider, alım-satım akışı fiyatı ne kadar oynatıyor?"**

- **Duvarlar ve senaryolar:** fiyata yakın büyük emir kümeleri (ör. 44.65'te $100K satış, 44.60'ta $25K
  satış). Her biri için fiyatı oraya getirmek için gereken piyasa alımı ("Ulaşmak için"), duvarı da yemek
  için gereken tutar ("Yemek için") ve duvar bitince görünen fiyat. Her duvarın yaşı, ne kadarının
  işlemle yendiği ve ne kadarının **işlemsiz iptal edildiği** (spoof şüphesi) izlenir.
- **Derinlik:** fiyatı ±%0,25 / 0,5 / 1 / 2 / 5 oynatmak için gereken alım/satım. "Ne olur?" kutusuna
  kendi tutarınızı yazıp ($) defterin anlık tepkisini görürsünüz.
- **Öğrenilen etki:** son ~1000 adet 1 dk mumdan net alım akışı ile fiyat değişimi arasındaki ilişki
  (karekök/doğrusal etki modeli, R²), akış kalıcılığı ρ ve volatilite σ. "$100K net alım ≈ +%x" ve
  defterin söylediğiyle gerçekleşenin oranı gösterilir.
- **Tahminler (1 / 5 / 10 / 30 dk):** son 60 sn akış + defter dengesi + trend; yol üstünde akışın
  yiyemeyeceği bir duvar varsa hedef o duvarda kesilir. Her tahmin kaydedilir (tarayıcıda, GM depolama).
- **Sonuçlar:** süre dolunca tahmin gerçek fiyatla karşılaştırılır: tuttu / kısmen / tutmadı, yön isabeti,
  ortalama hata. Tutmayanlar için **neden** yazılır: akış tersine döndü, duvar çekildi/yendi, iceberg,
  yeni duvar, BTC hareketi, volatilite, fitil, veri kesintisi vb. Modelin katsayıları sonuçlara göre
  kendini ayarlar (coin başına).
- **Hata günlüğü:** panelin altındaki metni **Kopyala** ile alıp Claude'a yapıştırın; hatalar birlikte
  incelenip model düzeltilir. İsterseniz TXT olarak indirilebilir.

**Kurulum:** tarayıcıya [Tampermonkey](https://www.tampermonkey.net/) kurun → *Yeni betik oluştur* →
içeriği silip `web/userscripts/binance-orderbook-impact.user.js` dosyasını yapıştırın → kaydedin →
Binance işlem sayfasını yenileyin. (`main`'e birleştirildikten sonra
`https://enes133416-ctrl.github.io/binancedata/userscripts/binance-orderbook-impact.user.js` adresini
açmak da Tampermonkey kurulum ekranını getirir.)

> Vadeli (futures) verisi Türkiye'den çalışır; ABD'den HTTP 451 döner, panel bunu açıkça yazar. Duvarlar
> her an iptal edilebilir ve kısa vadeli tahminler zayıftır: en az 30-50 sonuç birikmeden güvenmeyin.
> Analiz aracıdır, yatırım tavsiyesi değildir; emir göndermez. Motor testleri: `node --test tests/test_obi.js`.

---

## Kurulum: 3 yol

> **Önemli:** Binance, ABD'deki sunuculara erişimi engelliyor (HTTP 451). Kendi bilgisayarınızda
> (Türkiye) çalıştırırsanız her şey çalışır. Spot verisi engelli yerlerde otomatik olarak
> `data-api.binance.vision` aynasından alınır. **Vadeli işlem verisinin aynası yoktur**, bu yüzden
> ABD sunucularında (Claude Code web oturumları dahil) futures araçları çalışmaz.

### 1) Claude Desktop (bilgisayarınızda, önerilen)

1. [Python 3.10+](https://www.python.org/downloads/) kurun. Windows'ta kurulumda *"Add Python to PATH"* kutusunu işaretleyin.
2. Repoyu indirip kurun:

```bash
git clone https://github.com/enes133416-ctrl/binancedata.git
```

```bash
cd binancedata
```

```bash
pip install .
```

3. Claude Desktop'ta **Ayarlar → Geliştirici → Yapılandırmayı düzenle** (Settings → Developer → Edit Config)
   ile `claude_desktop_config.json` dosyasını açın ve şunu ekleyin:

```json
{
  "mcpServers": {
    "binance": {
      "command": "python",
      "args": ["-m", "binance_mcp"]
    }
  }
}
```

   macOS/Linux'ta `python` yerine `python3` yazın. Birden fazla Python varsa tam yolu yazın
   (Windows örneği: `C:\\Users\\ADINIZ\\AppData\\Local\\Programs\\Python\\Python312\\python.exe`).

4. Claude Desktop'ı tamamen kapatıp açın. Sohbet kutusundaki araç (🔧/bağlayıcı) menüsünde `binance` görünecektir.

### 2) Claude Code (terminal veya claude.ai/code + GitHub)

Repo kökünde bir `.mcp.json` var. Claude Code bu klasörde açıldığında `binance` sunucusunu
otomatik önerir (ilk seferde onay isteyebilir). `CLAUDE.md`, Claude'a piyasa sorularında bu
araçları kullanmasını söyler.

- **Kendi bilgisayarınızda:** `pip install mcp` yapın, sonra repo klasöründe `claude` komutunu çalıştırın.
  Başka bir klasörden her yerde kullanmak isterseniz:

```bash
claude mcp add --scope user binance -- python3 -m binance_mcp
```

  (Bunun için önce `pip install .` ile paketi kurmuş olmanız gerekir.)

- **claude.ai/code (bulut) + GitHub reposu:** Oturumu bu repoyla başlatın. Spot verisi (fiyat, emir
  defteri, mumlar, grafikler, indikatörler) çalışır. Futures verisi ise ABD sunucusu engeli
  nedeniyle çalışmaz. MCP araçları yüklenmezse Claude aynı veriyi `python3 -m binance_mcp.cli …` ile çeker.

### 3) claude.ai web / mobil: "Özel bağlayıcı" (uzak sunucu)

claude.ai'nin web ve mobil uygulaması yerel programları çalıştıramaz. Bu yüzden sunucuyu internette
yayınlamanız gerekir:

1. Bu repoyu [Render.com](https://render.com)'a bağlayın: **New → Blueprint** seçin ve bu repoyu gösterin.
   `render.yaml` sunucuyu **Frankfurt** bölgesinde (Binance'in engellemediği bir yerde) kurar ve
   gizli bir yol üretir (`MCP_PATH`).
2. Render panelindeki **Environment** sekmesinden `MCP_PATH` değerini kopyalayın.
   Adresiniz şöyle olur: `https://<uygulama-adınız>.onrender.com/<MCP_PATH değeri>`
3. claude.ai'de **Ayarlar → Bağlayıcılar → Özel bağlayıcı ekle** (Settings → Connectors → Add
   custom connector) bölümüne bu adresi yapıştırın. Özel bağlayıcıların kullanılabilirliği
   planınıza göre değişebilir.
4. Sohbette bağlayıcıyı açın ve sorun.

Docker ile başka bir yerde çalıştırmak da mümkün (AB veya Türkiye bölgesi seçin):

```bash
docker build -t binance-mcp .
```

```bash
docker run -p 8000:8000 -e MCP_PATH=/uzun-rastgele-bir-yol binance-mcp
```

> Render'ın ücretsiz planında sunucu bir süre kullanılmayınca uyur. Uyandıktan sonraki ilk istek
> birkaç saniye gecikebilir. Veriler herkese açık piyasa verisi olduğu için kimlik doğrulama yoktur.
> Uzun ve rastgele bir `MCP_PATH`, adresi tahmin edilemez yapar.

---

## Örnek sorular

- "BTC, ETH ve SOL'un şu anki fiyatları ne?"
- "BTCUSDT emir defterini 100$'lık gruplarla göster. Alış mı satış mı baskın, en büyük duvarlar nerede?"
- "ETH 4 saatlik mum grafiğini çiz, EMA 20/50/200 ekle ve yorumla."
- "SOL için 15m, 1h, 4h, 1d teknik analiz yap. RSI ve MACD ne diyor?"
- "Son 24 saatte en çok yükselen 10 USDT çifti hangileri? Hacmi 1 milyon doların altındakileri ele."
- "TRY paritelerinde en hacimli 10 coin?"
- "BTC vadeli funding oranı, open interest ve long/short oranı nasıl?"
- "BTC'nin 1 Kasım 2026'dan bugüne günlük mumlarını getir ve en büyük düşüş günlerini bul."

## Terminalden kullanım (isteğe bağlı)

```bash
python -m binance_mcp.cli price btc eth sol
```

```bash
python -m binance_mcp.cli book btc --levels 20 --group 100
```

```bash
python -m binance_mcp.cli chart eth 4h --limit 150 -o eth.png
```

Diğer komutlar: `ticker`, `tops`, `klines`, `ta`, `trades`, `movers`, `overview`, `search`, `futures`, `scan`,
`coach`, `status`.
Vadeli piyasa için komuttan önce `-m futures` ekleyin.

## Ayarlar (ortam değişkenleri)

| Değişken | Varsayılan | Açıklama |
|---|---|---|
| `BINANCE_TZ_OFFSET` | `3` | Saatlerin gösterileceği UTC farkı (Türkiye = 3) |
| `BINANCE_SPOT_BASE_URL` | api.binance.com, …, data-api.binance.vision | Virgülle ayrılmış spot adresleri (sırayla denenir) |
| `BINANCE_FUTURES_BASE_URL` | `https://fapi.binance.com` | Vadeli adresi |
| `BINANCE_TIMEOUT` | `10` | İstek zaman aşımı (saniye) |
| `MCP_TRANSPORT` | `stdio` | `http` ile uzak sunucu modu |
| `PORT`, `HOST`, `MCP_PATH` | `8000`, `0.0.0.0`, `/mcp` | HTTP modu ayarları |

## Geliştirme

```bash
python -m unittest discover -s tests -v
node --test tests/test_engine.js tests/test_obi.js
```

Testler çevrimdışıdır (Binance yanıtları taklit edilir).

---

*Yatırım tavsiyesi değildir. Veriler Binance'in herkese açık API'sinden alınır.*
