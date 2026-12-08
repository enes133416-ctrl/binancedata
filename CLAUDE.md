# binancedata: Binance canlı veri

This repo is an MCP server (`binance_mcp/`) that gives Claude live Binance market data.
The project's `.mcp.json` registers it as the `binance` server.

## Rules for answering market questions
- For ANY question about crypto prices, order books, candles, indicators, volume, funding, open
  interest or long/short ratios, call the `binance` MCP tools (`get_price`, `get_order_book`,
  `get_klines`, `get_candlestick_chart`, `get_technical_analysis`, `get_futures_metrics`,
  `get_top_movers`, `get_market_overview`, `scan_watchlist`, ...). Never answer from memory: prices change every second.
- If the MCP tools are not loaded, use the CLI instead, which returns the same data:
  `python3 -m binance_mcp.cli price btc eth`, `python3 -m binance_mcp.cli book btc --levels 20`,
  `python3 -m binance_mcp.cli klines eth 4h --limit 100 --ind`, `python3 -m binance_mcp.cli ta sol`,
  `python3 -m binance_mcp.cli chart btc 1h -o /tmp/btc.png` (then view the PNG),
  `python3 -m binance_mcp.cli movers --sort gainers`, `python3 -m binance_mcp.cli -m futures futures btc`,
  `python3 -m binance_mcp.cli scan` (watchlist long/short signal scan).
- "Which coin is giving a signal now?" / short-term long-short questions about the watchlist
  (SUN TRX JST GENIUS SC KMNO HYPE LUNC NIGHT LISTA): use `scan_watchlist`, give entry/target/stop/ETA
  per leverage from its plan, and say when nothing passes the threshold instead of forcing a trade.
- Reply in the user's language (usually Turkish). Quote the timestamp of the data you used.
- Cloud sessions (claude.ai/code) run on US servers: Binance blocks futures there (HTTP 451), and spot
  data automatically comes from the `data-api.binance.vision` mirror. If futures data fails for this
  reason, say so plainly; do not invent numbers.
- This is analysis only, not financial advice. The server is read-only and cannot place orders.

## Development
- Pure standard library + `mcp` (works with mcp 1.x and 2.x). No API key needed.
- Tests (offline, mocked): `python3 -m unittest discover -s tests -v` and `node --test tests/test_engine.js`
- `binance_mcp/backtest.py` is the range-breakout ("gitgel") backtest:
  `python3 -m binance_mcp.backtest soxlb` writes `backtest/results/<SYMBOL>/` (REPORT.md, trades CSV, summary
  JSON, equity PNG, grid.json); raw 1m candles are cached in `backtest/data/` (gitignored).
  `binance_mcp/strategies.py` compares 5 classic strategies on the same data with an IS/OOS split:
  `python3 -m binance_mcp.strategies soxlb` writes `backtest/results/<SYMBOL>/strategies/`.
  `binance_mcp/lab.py` sweeps 5 families x direction x session hours x leverage/half-Kelly/martingale on a train
  window and tests the picks on the last N days: `python3 -m binance_mcp.lab soxlb --test-days 2`.
- `web/` is the live signal panel (static HTML/JS, GitHub Pages). `web/engine.js` and
  `binance_mcp/signals.py` implement the same scoring: change both together (a parity test checks it).
