"""Equity-curve chart (SVG, stdlib only): baseline vs final over the whole
data file, one panel per symbol, log scale, train/validation/test marked.

    python3 -m backtest.chart --data-days 120 -o docs/soxs_backtest_equity.svg
"""

from __future__ import annotations

import argparse
import math

from .engine import run
from .research import SYMBOLS, load, split
from .strategies import FINAL, baseline, improved

W, H = 400, 300
SURFACE, TEXT, TEXT2, GRID = "#ffffff", "#191919", "#666666", "#e6e6e6"
SERIES = {"final": ("#257de0", "Yeni"), "baseline": ("#f47230", "Orijinal")}


def curves(days: int) -> tuple[dict, dict]:
    data = load(days)
    out = {}
    for s in SYMBOLS:
        bars = data[s]
        out[s] = {}
        for name, make in (("final", lambda: improved(FINAL)), ("baseline", lambda: baseline())):
            res = run(s, bars, make())
            pts = res.curve[::60] + [res.curve[-1]]
            out[s][name] = [(i * 60 if k < len(pts) - 1 else len(bars) - 1, max(eq, 0.5))
                            for k, (i, (_, eq)) in enumerate(zip(range(len(pts)), pts))]
    return out, split(len(data[SYMBOLS[0]]))


def svg(days: int) -> str:
    cv, parts = curves(days)
    n = parts["test"][1]
    lo, hi = 1, 400
    top, bottom = 62, H - 44
    panels = [(44, 192), (216, 364)]
    y = lambda v: bottom - (math.log10(v) - math.log10(lo)) / (math.log10(hi) - math.log10(lo)) * (bottom - top)
    el = [f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}" '
          f'font-family="system-ui,-apple-system,Segoe UI,sans-serif">',
          f'<rect width="{W}" height="{H}" fill="{SURFACE}"/>',
          f'<text x="12" y="20" font-size="13" font-weight="600" fill="{TEXT}">'
          f'{days} günlük bakiye, 100$ başlangıç (log ölçek)</text>']
    lx = 12
    for key in ("final", "baseline"):
        col, lab = SERIES[key]
        el.append(f'<line x1="{lx}" y1="36" x2="{lx + 14}" y2="36" stroke="{col}" stroke-width="2"/>')
        el.append(f'<text x="{lx + 18}" y="40" font-size="11" fill="{TEXT}">{lab} strateji</text>')
        lx += 98
    for v in (1, 10, 100, 400):
        el.append(f'<line x1="{panels[0][0]}" x2="{panels[1][1]}" y1="{y(v):.1f}" y2="{y(v):.1f}" '
                  f'stroke="{GRID}" stroke-width="1"/>')
        el.append(f'<text x="{panels[0][0] - 4}" y="{y(v) + 3.5:.1f}" font-size="10" fill="{TEXT2}" '
                  f'text-anchor="end">{v}$</text>')
    for (x0, x1), s in zip(panels, SYMBOLS):
        x = lambda i: x0 + i / (n - 1) * (x1 - x0)
        el.append(f'<text x="{x0}" y="{top - 6}" font-size="11" font-weight="600" fill="{TEXT}">{s[:4]}</text>')
        for name in ("valid", "test"):
            xs = x(parts[name][0])
            el.append(f'<line x1="{xs:.1f}" x2="{xs:.1f}" y1="{top}" y2="{bottom}" stroke="{TEXT2}" '
                      f'stroke-width="1" stroke-dasharray="3 3"/>')
        el.append(f'<text x="{(x(0) + x(parts["valid"][0])) / 2:.1f}" y="{bottom + 14}" font-size="10" '
                  f'fill="{TEXT2}" text-anchor="middle">eğitim</text>')
        el.append(f'<text x="{x(parts["valid"][0]) + 2:.1f}" y="{bottom + 14}" font-size="10" '
                  f'fill="{TEXT2}">doğrulama</text>')
        for name in ("baseline", "final"):
            col, _ = SERIES[name]
            d = " ".join(f"{'M' if k == 0 else 'L'}{x(i):.1f},{y(v):.1f}" for k, (i, v) in enumerate(cv[s][name]))
            el.append(f'<path d="{d}" fill="none" stroke="{col}" stroke-width="2" stroke-linejoin="round"/>')
            last = cv[s][name][-1][1]
            el.append(f'<text x="{x1 + 2}" y="{y(last) + 3.5:.1f}" font-size="10" fill="{TEXT}">'
                      f'{last:.0f}$</text>')
    el.append(f'<text x="12" y="{H - 10}" font-size="10" fill="{TEXT2}">Ücret ve kayma dahil, 1 dk mum simülasyonu. '
              f'Son kesikli çizgi = son 2 gün (test).</text>')
    el.append("</svg>")
    return "\n".join(el)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--data-days", type=int, default=120)
    ap.add_argument("-o", "--out", default="docs/soxs_backtest_equity.svg")
    a = ap.parse_args()
    with open(a.out, "w") as fh:
        fh.write(svg(a.data_days))
    print(a.out)


if __name__ == "__main__":
    main()
