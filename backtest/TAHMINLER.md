# SOXLB 3 günlük strateji yarışması: veriye bakmadan önceki tahminler

Bu dosya ve `backtest/soxlb_strategies.py`, `data/soxl3gun/` içindeki veri **hiç açılmadan**
yazılıp commit'lendi. Parametreler sonradan değiştirilmeyecek (optimizasyon / kopya yok).

Bildiğim tek şey: SOXLB = Binance spot'ta tokenize SOXL (3x kaldıraçlı yarı iletken ETF'i).
Dayanak varlık günlük ~%4-6 oynar; ABD seansı dışında tokenize hisseler genelde durgun
ve ince likiditeli olur, seans açılış/kapanışlarında ani kırılımlar beklerim.

## Ortak varsayımlar (tüm stratejiler)
- Her strateji 1000 $ ile başlar, kârını yeniden yatırır (bileşik). Veri: 1 dakikalık mumlar.
- Sinyaller yalnızca **kapanmış** mumdan üretilir, işlem bir sonraki mumun açılışında yapılır (geleceğe bakış yok).
- Spot komisyon %0.10 / işlem, kaldıraçlı (perp benzeri) komisyon %0.05 / işlem, piyasa emri kayması %0.03.
- Kaldıraçlı pozisyonlara 8 saatte %0.01 fonlama maliyeti, %0.5 bakım marjı ile likidasyon.
- Mum içi sıra: yeşil mumda Açılış→Düşük→Yüksek→Kapanış, kırmızıda Açılış→Yüksek→Düşük→Kapanış.
  Stop ve kâr al aynı mumda tetiklenirse **önce stop** sayılır (kötümser).
- Limit emir ancak fiyat seviyeyi **geçerse** dolar (sadece değmek yetmez).
- 3. günün sonunda açık pozisyonlar son fiyattan piyasa emriyle kapatılır.

## 5 strateji
1. **Akıllı Martingale DCA (spot, kaldıraçsız, sadece long)**: RSI(14)<45 iken temel emir; 5 güvenlik
   emri, hacim çarpanı 1.5, ilk sapma %0.8, adım çarpanı 1.4 (kümülatif -%0.8/-1.92/-3.49/-5.68/-8.75).
   Ortalama maliyetin %1.0 üstünde kâr al. Son güvenlik emrinin %8 altında acil stop.
2. **Kelly kriterli ortalamaya dönüş (long/short, en fazla 3x)**: z-skoru(SMA60) < -2.2 ve RSI(7)<25 → long,
   z > 2.2 ve RSI(7)>75 → short. Hedef SMA60, stop max(1.5·ATR14, %0.4), 90 dk zaman stopu.
   Pozisyon büyüklüğü yarım-Kelly: f = W − (1−W)/R, geçmiş işlemlerden öğrenilir (öncül: W=0.55, R=1, 10 sanal işlem),
   risk %0.5-%10 arası, nominal en fazla 3x özsermaye.
3. **Kaldıraçlı trend takibi (5x, long/short)**: EMA30/EMA120 kesişimi + ADX(30)>20 filtresi, 3·ATR(30)
   chandelier iz süren stop; stoptan sonra trend sürüyorsa 60 dk zirve/dip kırılımında yeniden giriş.
4. **Straddle (çift yönlü) sıkışma kırılımı (en fazla 3x)**: Bollinger(20,2) bant genişliği son 240 dk'nın en dar
   %20'sindeyken son 30 dk aralığının %0.1 üstüne buy-stop, %0.1 altına sell-stop (OCO). Stop aralığın ortası,
   hedef 2.5× aralık yüksekliği, +1R'de stop başa başa. Risk %3/işlem. Aralık %0.3'ten darsa işlem yok.
5. **Yüzdelik geometrik grid (spot, nötr)**: başlangıç fiyatı etrafında %0.5 aralıklı 32 kademe (±%8.3).
   Fiyatın altındaki kademeler USDT, üstündekiler coin tutar; her kademe bir alt seviyede alıp bir üstte satar.
   Fiyat 30 dk boyunca aralık dışında kalırsa grid yeni fiyat etrafında yeniden kurulur.

## Tahminlerim (veriyi görmeden, 1000 $ → 3. gün sonu)
| # | Strateji | Nokta tahmin | Beklenen aralık | Gerekçe |
|---|----------|-------------:|----------------:|---------|
| 1 | Martingale DCA | 1 035 $ | 960 – 1 070 $ | Yatay/dalgalı piyasada istikrarlı küçük kâr; sert düşüşte stop yer |
| 2 | Kelly ortalamaya dönüş | 1 030 $ | 940 – 1 100 $ | Seans dışı yatay saatlerde iyi, trend gününde zarar |
| 3 | 5x trend takibi | 1 080 $ | 700 – 1 500 $ | En yüksek varyans: güçlü bir trend günü varsa kazanır, testere piyasada erir |
| 4 | Straddle kırılım | 1 060 $ | 900 – 1 250 $ | Seans açılışlarındaki kırılımları yakalamalı |
| 5 | Yüzdelik grid | 1 025 $ | 980 – 1 050 $ | Düşük risk, düşük getiri; tek yönlü kaçışta kademe kârı küçük kalır |

Toplam tahmin: **5 230 $** (5 000 $ → yaklaşık +%4.6).
