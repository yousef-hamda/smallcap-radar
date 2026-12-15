import importlib.util
import unittest
from pathlib import Path


SCRIPT = Path(__file__).resolve().parents[1] / "research" / "audit-wiki-price-model.py"
SPEC = importlib.util.spec_from_file_location("audit_wiki_price_model", SCRIPT)
AUDITOR = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(AUDITOR)


def report_fixture():
    return {
        "modelId": AUDITOR.EXPECTED_MODEL_ID,
        "status": "EXPLORATORY_ONLY_NOT_PRODUCTION_ELIGIBLE",
        "productionEligible": False,
        "probability": None,
        "dataHashSha256": "a" * 64,
        "trainerHashSha256": "b" * 64,
        "features": AUDITOR.EXPECTED_FEATURES.copy(),
        "standardizationMean": [0.0] * 10,
        "standardizationScale": [1.0] * 10,
        "coefficients": [0.1] * 10,
        "intercept": 0.0,
        "fixedC": 0.1,
        "timeSplit": {
            "trainSignalThrough": "2000-01-31",
            "validationStart": "2000-02-29",
            "testStart": "2000-03-31",
        },
        "counts": {
            "tickers": 1, "panelRows": 3, "train": 1, "validation": 1,
            "testMature": 1, "testCensored": 0, "tickerHoldoutTrain": 1,
            "tickerHoldoutValidation": 1, "tickerHoldoutTest": 1,
        },
        "validationMetrics": {
            "rows": 1, "probability": None, "performanceEstimable": False,
            "topDecileMatureOutcomeCoverage": 1.0,
        },
        "timeTestMetrics": {
            "rows": 1, "probability": None, "performanceEstimable": False,
            "topDecileMatureOutcomeCoverage": 1.0,
        },
        "tickerHoldoutValidationMetrics": {
            "rows": 1, "probability": None, "performanceEstimable": False,
            "topDecileMatureOutcomeCoverage": 1.0,
        },
        "tickerHoldoutTestMetrics": {
            "rows": 1, "probability": None, "performanceEstimable": False,
            "topDecileMatureOutcomeCoverage": 1.0,
        },
        "limitations": ["Exploratory only."],
    }


class WikiPriceModelAuditTests(unittest.TestCase):
    def test_accepts_contract_compliant_report(self):
        AUDITOR.validate_report(report_fixture())

    def test_rejects_production_eligibility(self):
        report = report_fixture()
        report["productionEligible"] = True
        with self.assertRaisesRegex(ValueError, "ineligible for production"):
            AUDITOR.validate_report(report)

    def test_rejects_probability_or_estimable_claim(self):
        report = report_fixture()
        report["probability"] = 0.7
        with self.assertRaisesRegex(ValueError, "publish no probability"):
            AUDITOR.validate_report(report)

    def test_rejects_estimable_time_test_claim(self):
        report = report_fixture()
        report["timeTestMetrics"]["performanceEstimable"] = True
        with self.assertRaisesRegex(ValueError, "non-estimable/no-probability"):
            AUDITOR.validate_report(report)

    def test_all_validation_and_holdout_blocks_enforce_safety_flags(self):
        for block in ("validationMetrics", "tickerHoldoutValidationMetrics", "tickerHoldoutTestMetrics"):
            with self.subTest(block=block):
                report = report_fixture()
                report[block]["probability"] = 0.5
                with self.assertRaisesRegex(ValueError, block):
                    AUDITOR.validate_report(report)

    def test_rejects_out_of_range_auc_in_any_metric_block(self):
        report = report_fixture()
        report["tickerHoldoutTestMetrics"]["auc"] = 1.2
        with self.assertRaisesRegex(ValueError, "auc"):
            AUDITOR.validate_report(report)

    def test_rejects_feature_schema_drift(self):
        report = report_fixture()
        report["features"][0] = "future_return"
        with self.assertRaisesRegex(ValueError, "Feature schema"):
            AUDITOR.validate_report(report)

    def test_rejects_zero_standardization_scale(self):
        report = report_fixture()
        report["standardizationScale"][4] = 0
        with self.assertRaisesRegex(ValueError, "must be positive"):
            AUDITOR.validate_report(report)

    def test_rejects_future_split_order(self):
        report = report_fixture()
        report["timeSplit"]["testStart"] = "2000-01-01"
        with self.assertRaisesRegex(ValueError, "not strictly increasing"):
            AUDITOR.validate_report(report)

    def test_rejects_test_row_count_mismatch(self):
        report = report_fixture()
        report["timeTestMetrics"]["rows"] = 2
        with self.assertRaisesRegex(ValueError, "do not match"):
            AUDITOR.validate_report(report)

    def test_rejects_non_finite_metrics(self):
        report = report_fixture()
        report["timeTestMetrics"]["auc"] = float("nan")
        with self.assertRaisesRegex(ValueError, "Non-finite"):
            AUDITOR.validate_report(report)


if __name__ == "__main__":
    unittest.main()
