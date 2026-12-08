"""Kopya kontrolü: veri herhangi bir noktada kesilse de o noktaya kadarki kararlar birebir aynı olmalı.
Strateji geleceği görebilseydi, kesilmiş veriyle farklı işlem yapardı.

python3 -m unittest backtest.v2.test_nedensellik -v
"""
import unittest

from .calistir import load_bars
from .motor import Engine
from .stratejiler import ALL


class Nedensellik(unittest.TestCase):
    def test_gelecek_kesilince_gecmis_kararlar_degismez(self):
        bars = load_bars()[4320:]  # ana test penceresi (ısınma dahil)
        start = 4320
        full = {cls.name: Engine(cls()).run(bars, start) for cls in ALL}
        for cut in (start + 700, start + 2100, start + 3500):
            for cls in ALL:
                part = Engine(cls()).run(bars[:cut], start)
                f = full[cls.name]
                n = cut - start - 1  # son mum dönem sonu kapanışı içerir, onu hariç tut
                with self.subTest(strateji=cls.name, kesim=cut):
                    self.assertEqual(part.curve[:n], f.curve[:n])
                    pf = [(x.ms, x.qty, x.price) for x in part.fills if x.ms < bars[cut - 1].ms]
                    ff = [(x.ms, x.qty, x.price) for x in f.fills if x.ms < bars[cut - 1].ms]
                    self.assertEqual(pf, ff)


if __name__ == "__main__":
    unittest.main()
