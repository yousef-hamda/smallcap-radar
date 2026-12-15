from __future__ import annotations

import importlib.util
import unittest
from types import SimpleNamespace
from pathlib import Path

SCRIPT = Path(__file__).parents[1] / "research" / "train-sec-fundamental-experiment.py"
SPEC = importlib.util.spec_from_file_location("sec_fundamental_experiment", SCRIPT)
assert SPEC and SPEC.loader
MODEL = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODEL)


def metric(value, period_start=None, period_end="2020-12-31", available="2021-02-01T12:00:00Z", unit="USD"):
    return {"status": "available", "freshnessStatus": "current", "value": str(value), "unit": unit,
            "method": "reported annual fact; exact XBRL start and end",
            "periodStart": period_start, "periodEnd": period_end, "availableAt": available, "ageDays": 10.0,
            "sources": [{"periodEnd": period_end, "availableAtConservativeUtc": available,
                         "sourceDataset": "SEC Company Facts test fixture", "sourceUrl": "https://www.sec.gov/Archives/"}]}


def row(cik, month, *, revenue=100.0, period_start="2020-01-01", period_end="2020-12-31", values=None):
    values = values or {}
    available = month + "-20T12:00:00Z"
    raw = {
        "revenue": metric(revenue, period_start, period_end, available),
        "netIncome": metric(values.get("netIncome", 10.0), "2020-01-01", period_end, available),
        "operatingCashFlow": metric(values.get("operatingCashFlow", 12.0), "2020-01-01", period_end, available),
        "cash": metric(values.get("cash", 20.0), None, period_end, available),
        "currentBorrowingComponent": metric(values.get("currentBorrowingComponent", 5.0), None, period_end, available),
        "noncurrentBorrowingComponent": metric(values.get("noncurrentBorrowingComponent", 15.0), None, period_end, available),
        "sharesOutstanding": metric(values.get("sharesOutstanding", 10.0), None, period_end, available, unit="shares"),
    }
    return {"schemaVersion": MODEL.PANEL_SCHEMA, "cik": cik, "month": month,
        "asOf": month + "-28T23:59:59.000Z",
            "metrics": {name: values.get(name, raw[name]) for name in MODEL.METRICS}}


class SecFundamentalExperimentTests(unittest.TestCase):
    def test_month_plus_12_is_calendar_exact(self):
        self.assertEqual(MODEL.month_plus_12("2016-02"), "2017-02")

    def test_only_current_positive_annual_revenue_state_is_eligible(self):
        sample = row(1, "2021-01")
        self.assertIsNotNone(MODEL.current_feature_state(sample))
        sample["metrics"]["revenue"]["freshnessStatus"] = "stale"
        self.assertIsNone(MODEL.current_feature_state(sample))

    def test_nonannual_or_nonpositive_revenue_is_rejected(self):
        self.assertIsNone(MODEL.current_feature_state(row(1, "2021-01", period_start="2020-10-01")))
        self.assertIsNone(MODEL.current_feature_state(row(1, "2021-01", revenue=0)))

    def test_synthesized_ttm_requires_compatible_annual_and_ytd_contexts(self):
        sample = metric(100, None, "2020-11-30", "2020-12-20T12:00:00Z")
        sample["method"] = MODEL.ANNUAL_TTM_METHOD
        sample["sources"] = [
            {"form": "10-K", "taxonomy": "us-gaap", "tag": "Revenues", "unit": "USD", "periodStart": "2019-06-01", "periodEnd": "2020-05-31"},
            {"form": "10-Q", "taxonomy": "us-gaap", "tag": "Revenues", "unit": "USD", "periodStart": "2020-06-01", "periodEnd": "2020-11-30"},
            {"form": "10-Q", "taxonomy": "us-gaap", "tag": "Revenues", "unit": "USD", "periodStart": "2019-06-01", "periodEnd": "2019-11-30"},
        ]
        self.assertTrue(MODEL.is_annual_revenue(sample))
        sample["sources"][2]["tag"] = "SalesRevenueNet"
        self.assertFalse(MODEL.is_annual_revenue(sample))

    def test_outcome_requires_annual_periods_and_one_year_period_end_gap(self):
        origin = row(1, "2020-01", period_start="2019-01-01", period_end="2019-12-31")
        future = row(1, "2021-01", revenue=120, period_start="2020-01-01", period_end="2020-12-30")
        future["metrics"]["revenue"]["availableAt"] = "2021-01-20T12:00:00Z"
        future["metrics"]["revenue"]["sources"][0]["availableAtConservativeUtc"] = "2021-01-20T12:00:00Z"
        result = MODEL.label_record(origin, future)
        self.assertIsNotNone(result)
        self.assertEqual(result["label"], 1)
        self.assertAlmostEqual(result["growth"], 0.2)
        future["metrics"]["revenue"]["periodEnd"] = "2020-05-01"
        self.assertIsNone(MODEL.label_record(origin, future))

    def test_feature_vector_is_scale_free_and_marks_missing_prior_period(self):
        sample = row(1, "2021-01")
        features = MODEL.features_for(sample, None)
        self.assertIsNotNone(features)
        self.assertEqual(len(features), len(MODEL.FEATURES))
        self.assertEqual(features[4], 1.0)

    def test_one_december_snapshot_per_calendar_year_is_selected(self):
        november = row(1, "2020-11", period_start="2019-01-01", period_end="2019-12-31")
        first = row(1, "2020-12", period_start="2019-01-01", period_end="2019-12-31")
        second_year = row(1, "2021-12", period_start="2020-01-01", period_end="2020-12-31")
        chosen = list(MODEL._yearly_origins([november, first, second_year]))
        self.assertEqual([item[0]["month"] for item in chosen], ["2020-12", "2021-12"])

    def test_chronological_partitions_purge_labels_crossing_boundaries(self):
        def example(year, observed):
            return {"signalMonth": f"{year}-01", "labelObservedAt": observed, "cik": year, "label": year % 2}
        examples = [
            example(2016, "2017-12-31T12:00:00Z"),
            example(2016, "2018-01-01T00:00:00Z"),
            example(2018, "2021-12-31T12:00:00Z"),
            example(2020, "2022-01-01T00:00:00Z"),
            example(2022, "2026-09-30T12:00:00Z"),
            example(2024, "2026-10-02T12:00:00Z"),
        ]
        parts = MODEL.partition(examples)
        self.assertEqual([row["signalMonth"] for row in parts["train"]], ["2016-01"])
        self.assertEqual([row["signalMonth"] for row in parts["validation"]], ["2018-01"])
        self.assertEqual([row["signalMonth"] for row in parts["test"]], ["2022-01"])

    def test_issuer_holdout_is_deterministic(self):
        self.assertEqual(MODEL.issuer_bucket(1750), MODEL.issuer_bucket(1750))
        self.assertNotEqual(MODEL.issuer_bucket(1750), MODEL.issuer_bucket(320193))

    def test_explicit_linear_score_matches_hand_calculation_and_stays_finite(self):
        scaler = SimpleNamespace(mean_=[0.0] * 5, scale_=[1.0] * 5)
        classifier = SimpleNamespace(coef_=[[1.0, -1.0, 0.5, 0.0, 2.0]], intercept_=[-0.25])
        model = SimpleNamespace(steps=[("standardscaler", scaler), ("logisticregression", classifier)])
        import numpy as np
        x = np.asarray([[1.0, 2.0, 4.0, -3.0, 0.5]])
        score = MODEL.linear_scores(model, x)[0]
        self.assertAlmostEqual(score, -0.25 + 1 - 2 + 2 + 0 + 1)
        self.assertAlmostEqual(MODEL.stable_sigmoid(float(score)), 1 / (1 + np.exp(-score)))

    def test_explicit_linear_score_rejects_nonfinite_inputs(self):
        scaler = SimpleNamespace(mean_=[0.0] * 5, scale_=[1.0] * 5)
        classifier = SimpleNamespace(coef_=[[0.0] * 5,], intercept_=[0.0])
        model = SimpleNamespace(steps=[("standardscaler", scaler), ("logisticregression", classifier)])
        import numpy as np
        with self.assertRaises(FloatingPointError):
            MODEL.linear_scores(model, np.asarray([[float("nan")] + [0.0] * 4]))


if __name__ == "__main__":
    unittest.main()
