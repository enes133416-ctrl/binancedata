"""Tur 3 kopya kontrolü: veri kesilince geçmiş kararlar değişmemeli. python3 -m unittest backtest.v3.test_nedensellik"""
import unittest

from ..v2.motor import Engine
from ..v2.saglamlik import all_bars
from .stratejiler import ALL


class Nedensellik(unittest.TestCase):
    def test_gelecek_kesilince_gecmis_kararlar_degismez(self):
        bars = all_bars()[4 * 4320:]      # test penceresi + 3 gün ısınma
        start = 4320
        full = {c.name: Engine(c()).run(bars, start) for c in ALL}
        for cut in (start + 900, start + 2500, start + 3900):
            for c in ALL:
                part = Engine(c()).run(bars[:cut], start)
                f = full[c.name]
                n = cut - start - 1
                last = bars[cut - 1].ms
                with self.subTest(strateji=c.name, kesim=cut):
                    self.assertEqual(part.curve[:n], f.curve[:n])
                    self.assertEqual([(x.ms, x.qty, x.price) for x in part.fills if x.ms < last],
                                     [(x.ms, x.qty, x.price) for x in f.fills if x.ms < last])


if __name__ == "__main__":
    unittest.main()
