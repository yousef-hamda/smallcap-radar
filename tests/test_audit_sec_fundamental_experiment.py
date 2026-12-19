from __future__ import annotations

import importlib.util
import unittest
from pathlib import Path

SCRIPT = Path(__file__).parents[1] / "research" / "audit-sec-fundamental-experiment.py"
SPEC = importlib.util.spec_from_file_location("sec_fundamental_audit", SCRIPT)
assert SPEC and SPEC.loader
AUDIT = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(AUDIT)


def metric_block(rows=1200):
    return {"rows": rows, "issuers": 1100, "positiveRate": 0.4, "auc": 0.6,
            "averagePrecision": 0.5, "accuracyAtZero": 0.55, "balancedAccuracyAtZero": 0.52,
            "rawBrierDiagnostic": 0.23, "rawLogLossDiagnostic": 0.66}


def valid_report():
    split = {name: {"rows": 1200, "issuers": 1100, "positiveLabels": 480, "negativeLabels": 720}
             for name in ("train", "validation", "test")}
    return {"modelId": AUDIT.EXPECTED_MODEL_ID, "status": "EXPLORATORY_AUXILIARY_NOT_STOCK_ADVISER",
            "productionEligible": False, "trainingEligibleAsStockModel": False, "probability": None,
            "calibrationStatus": "not calibrated; no probability is published", "target": "revenue growth",
            "features": list(AUDIT.EXPECTED_FEATURES),
            "model": {"family": "L2 logistic regression", "solver": "liblinear", "C": 1.0,
                      "standardizationMean": [0.0] * 5, "standardizationScale": [1.0] * 5,
                      "coefficients": [0.1] * 5, "intercept": 0.0, "trainerSha256": "a" * 64},
            "splitPolicy": {"trainSignalYears": [2011, 2016], "validationSignalYears": [2018, 2020], "testSignalYears": [2022, 2024]},
            "counts": split, "validationMetrics": metric_block(), "timeTestMetrics": metric_block(),
            "timeTestMetricsBySignalYear": {year: metric_block() for year in ("2022", "2023", "2024")},
            "unseenIssuerTest": metric_block(), "persistenceBaseline": {"rows": 1000, "auc": 0.6,
                                                                          "learnedModelOnSameRows": metric_block(1000)},
            "source": {"panelSha256": "b" * 64, "panelManifestSha256": "c" * 64},
            "preflightCounts": {}, "limitations": ["limitation"] * 8}


class SecFundamentalAuditTests(unittest.TestCase):
    def test_valid_exploratory_report_passes(self):
        AUDIT.validate_report(valid_report())

    def test_probability_or_production_flag_is_rejected(self):
        report = valid_report()
        report["probability"] = 0.8
        with self.assertRaises(ValueError):
            AUDIT.validate_report(report)

    def test_unexpected_features_and_sample_shortfalls_are_rejected(self):
        report = valid_report()
        report["features"].append("future_price")
        with self.assertRaises(ValueError):
            AUDIT.validate_report(report)
        report = valid_report()
        report["counts"]["test"]["issuers"] = 12
        with self.assertRaises(ValueError):
            AUDIT.validate_report(report)

    def test_invalid_metric_range_is_rejected(self):
        report = valid_report()
        report["timeTestMetrics"]["auc"] = 1.2
        with self.assertRaises(ValueError):
            AUDIT.validate_report(report)

    def test_nonfinite_nested_value_is_rejected(self):
        report = valid_report()
        report["model"]["coefficients"][0] = float("nan")
        with self.assertRaises(ValueError):
            AUDIT.validate_report(report)


if __name__ == "__main__":
    unittest.main()
