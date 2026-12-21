#!/usr/bin/env bash
# Binance'in resmi toplu veri sitesinden (data.binance.vision) USDⓈ-M vadeli geçmiş verisini indirir.
# Kullanım: tools/fetch_history.sh <hedef_klasör> <SEMBOL,...> <YYYY-MM-DD,...>
# Örnek:    tools/fetch_history.sh ./hist BTCUSDT,ETHUSDT 2026-12-18,2026-12-19
# Her gün için aggTrades, bookDepth, metrics ve 1m klines; ayrıca ilk günden önceki günün 1m mumları
# (göstergelerin ısınması için) indirilir.
set -euo pipefail
dir=${1:?hedef klasör}; syms=${2:?semboller}; days=${3:?günler}
mkdir -p "$dir"; cd "$dir"
base=https://data.binance.vision/data/futures/um/daily
first=$(echo "$days" | cut -d, -f1)
prev=$(date -u -d "$first -1 day" +%F)
get() { # url
  local f; f=$(basename "$1")
  if [ ! -f "${f%.zip}.csv" ]; then
    curl -fsS -O "$1" && unzip -o -q "$f" && rm -f "$f" || echo "indirilemedi: $1" >&2
  fi
}
for s in ${syms//,/ }; do
  get "$base/klines/$s/1m/$s-1m-$prev.zip"
  for d in ${days//,/ }; do
    get "$base/aggTrades/$s/$s-aggTrades-$d.zip"
    get "$base/bookDepth/$s/$s-bookDepth-$d.zip"
    get "$base/metrics/$s/$s-metrics-$d.zip"
    get "$base/klines/$s/1m/$s-1m-$d.zip"
  done
done
ls -la
