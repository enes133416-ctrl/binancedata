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
- SOXL / SOXLUSDT futures (the user's main trade: isolated 10x-20x): use the `soxl-uzmani` skill
  (`.claude/skills/soxl-uzmani/SKILL.md`) on EVERY such message. It calls `soxl_coach`
  (CLI: `python3 -m binance_mcp.cli coach --side short --lev 20 --entry 39.5 --liq-today 1`) and answers as
  expert + mentor: verdict DUR/BEKLE/DİKKATLİ GİR/UYGUN, 1-2 min range, safe leverage, discipline rules.
- Reply in the user's language (usually Turkish). Quote the timestamp of the data you used.
- Cloud sessions (claude.ai/code) run on US servers: Binance blocks futures there (HTTP 451), and spot
  data automatically comes from the `data-api.binance.vision` mirror. If futures data fails for this
  reason, say so plainly; do not invent numbers.
- This is analysis only, not financial advice. The server is read-only and cannot place orders.

## Development
- Pure standard library + `mcp` (works with mcp 1.x and 2.x). No API key needed.
- Tests (offline, mocked): `python3 -m unittest discover -s tests -v` and `node --test tests/test_engine.js tests/test_obi.js`
- `web/` is the live signal panel (static HTML/JS, GitHub Pages). `web/engine.js` and
  `binance_mcp/signals.py` implement the same scoring: change both together (a parity test checks it).
- `web/userscripts/binance-orderbook-impact.user.js` is the Tampermonkey order-book impact panel. Its pure
  engine (`OBI`) is exported for Node: test with `node --test tests/test_obi.js`. Users paste its error log
  ("HATA GÜNLÜĞÜ") into chat: read the reason codes and calibration lines to improve the model.
