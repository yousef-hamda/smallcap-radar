from __future__ import annotations

import csv
import importlib.util
import math
import tempfile
import unittest
from datetime import date, timedelta
from pathlib import Path


SCRIPT = Path(__file__).resolve().parents[1] / "research" / "train-wiki-price-experiment.py"
SPEC = importlib.util.spec_from_file_location("train_wiki_price_experiment", SCRIPT)
TRAINER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(TRAINER)


def synthetic_bars(start: date, count: int, jump_after: int | None = None):
    rows = []
    for index in range(count):
        close = 10.0 if jump_after is None or index < jump_after else 20.0
        rows.append((start + timedelta(days=index), close, close, close * 1.01, close * .99, math.log(10_000)))
    return rows


class WikiPriceTrainerTests(unittest.TestCase):
    def test_feature_vector_uses_only_values_through_signal_index(self):
        import numpy as np

        close = np.linspace(10.0, 30.0, 300)
        high, low = close * 1.02, close * .98
        dollar_volume = np.full(300, math.log(1_000_000.0))
        index = 270
        before = TRAINER.feature_vector(index, close, high, low, dollar_volume)
        close[index + 1:] = np.linspace(500.0, 900.0, len(close) - index - 1)
        high[index + 1:] = close[index + 1:] * 1.02
        low[index + 1:] = close[index + 1:] * .98
        dollar_volume[index + 1:] = math.log(1_000_000_000.0)
        after = TRAINER.feature_vector(index, close, high, low, dollar_volume)
        self.assertEqual(before, after)

    def test_month_end_sample_uses_next_open_and_first_mature_close(self):
        bars = synthetic_bars(date(2020, 1, 1), 520, jump_after=300)
        rows, counts = TRAINER.ticker_rows("TEST", bars)
        matured = [row for row in rows if row["label"] is not None]
        self.assertGreater(len(matured), 0)
        row = matured[0]
        entry_index = next(i for i, item in enumerate(bars) if item[0] > row["signalDate"])
        self.assertEqual(bars[entry_index][0], row["signalDate"] + timedelta(days=1))
        expected_exit = next(i for i in range(entry_index, len(bars)) if bars[i][0] >= bars[entry_index][0] + timedelta(days=183))
        self.assertEqual(row["outcomeDate"], bars[expected_exit][0])
        self.assertAlmostEqual(row["grossReturn"], bars[expected_exit][2] / bars[entry_index][1] - 1)
        self.assertEqual(row["label"], int(row["netReturn"] >= 0.5))
        self.assertGreater(counts["maturePriceOutcomes"], 0)

    def test_collector_aligns_month_end_sessions_and_rejects_bad_order(self):
        fields = ["ticker", "date", "open", "high", "low", "close", "volume", "adj_open", "adj_high", "adj_low", "adj_close"]
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "prices.csv"
            with path.open("w", newline="", encoding="utf-8") as stream:
                writer = csv.DictWriter(stream, fieldnames=fields)
                writer.writeheader()
                for ticker in ("AAA", "BBB"):
                    for index in range(520):
                        day = date(2020, 1, 1) + timedelta(days=index)
                        price = 10.0 + index / 100.0
                        writer.writerow({"ticker": ticker, "date": day.isoformat(), "open": price, "high": price * 1.01,
                                         "low": price * .99, "close": price, "volume": 1000,
                                         "adj_open": price, "adj_high": price * 1.01, "adj_low": price * .99,
                                         "adj_close": price})
            samples, counts, ticker_count, first, last = TRAINER.collect_panel(path)
            self.assertEqual(ticker_count, 2)
            self.assertEqual(first, date(2020, 1, 1))
            self.assertEqual(last, date(2021, 6, 3))
            self.assertGreater(len(samples), 0)
            self.assertEqual(counts["tickerOrderViolations"], 0)
            self.assertEqual(len({row["signalDate"] for row in samples}), len(samples) // 2)

            bad_path = Path(directory) / "bad-order.csv"
            with bad_path.open("w", newline="", encoding="utf-8") as stream:
                writer = csv.DictWriter(stream, fieldnames=fields)
                writer.writeheader()
                for ticker in ("BBB", "AAA"):
                    day = date(2020, 1, 1)
                    writer.writerow({"ticker": ticker, "date": day.isoformat(), "open": 10, "high": 11,
                                     "low": 9, "close": 10, "volume": 1000, "adj_open": 10,
                                     "adj_high": 11, "adj_low": 9, "adj_close": 10})
            with self.assertRaisesRegex(ValueError, "ordering audit failed"):
                TRAINER.collect_panel(bad_path)


if __name__ == "__main__":
    unittest.main()
