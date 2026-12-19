#!/usr/bin/env python3
"""Validate a local WIKI experiment report and its input/trainer provenance."""
from __future__ import annotations

import argparse
import hashlib
import json
import math
from datetime import date
from pathlib import Path
from typing import Any

EXPECTED_MODEL_ID = "wiki-price-technical-logistic-exploratory-v1"
EXPECTED_FEATURES = [
    "log_return_20d", "log_return_63d", "log_return_126d", "log_return_252d",
    "log_distance_52w_high", "log_distance_52w_low", "volatility_20d",
    "volatility_60d", "log_dollar_volume_20d", "mean_log_intraday_range_20d",
]


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _reject_nonstandard_constant(value: str) -> None:
    raise ValueError(f"Non-standard JSON numeric constant: {value}")


def _finite_tree(value: Any, path: str = "report") -> None:
    if isinstance(value, float) and not math.isfinite(value):
        raise ValueError(f"Non-finite number at {path}")
    if isinstance(value, dict):
        for key, child in value.items():
            _finite_tree(child, f"{path}.{key}")
    elif isinstance(value, list):
        for index, child in enumerate(value):
            _finite_tree(child, f"{path}[{index}]")


def validate_report(report: dict[str, Any]) -> None:
    if not isinstance(report, dict):
        raise ValueError("Model report must be a JSON object")
    _finite_tree(report)
    required = {
        "modelId", "status", "productionEligible", "probability",
        "dataHashSha256", "trainerHashSha256", "features", "standardizationMean",
        "standardizationScale", "coefficients", "intercept", "fixedC", "timeSplit",
        "counts", "validationMetrics", "timeTestMetrics", "tickerHoldoutValidationMetrics",
        "tickerHoldoutTestMetrics", "limitations",
    }
    missing = sorted(required - report.keys())
    if missing:
        raise ValueError("Missing report fields: " + ", ".join(missing))
    if report["modelId"] != EXPECTED_MODEL_ID:
        raise ValueError("Unexpected model ID")
    if report["status"] != "EXPLORATORY_ONLY_NOT_PRODUCTION_ELIGIBLE" or report["productionEligible"] is not False:
        raise ValueError("WIKI experiment must remain explicitly ineligible for production")
    if report["probability"] is not None:
        raise ValueError("WIKI experiment must publish no probability")
    if report["features"] != EXPECTED_FEATURES:
        raise ValueError("Feature schema does not match the audited WIKI experiment")
    feature_count = len(EXPECTED_FEATURES)
    for field in ("standardizationMean", "standardizationScale", "coefficients"):
        values = report[field]
        if not isinstance(values, list) or len(values) != feature_count:
            raise ValueError(f"{field} must contain {feature_count} numeric values")
        if any(not isinstance(value, (int, float)) for value in values):
            raise ValueError(f"{field} contains a non-numeric value")
    if any(value <= 0 for value in report["standardizationScale"]):
        raise ValueError("Standardization scales must be positive")
    if not isinstance(report["intercept"], (int, float)) or not isinstance(report["fixedC"], (int, float)):
        raise ValueError("Model intercept and fixed C must be numeric")
    if report["fixedC"] != 0.1:
        raise ValueError("Fixed regularization parameter differs from the preregistered value")

    for field in ("dataHashSha256", "trainerHashSha256"):
        value = report[field]
        if not isinstance(value, str) or len(value) != 64 or any(char not in "0123456789abcdef" for char in value):
            raise ValueError(f"{field} must be a lowercase SHA-256 digest")
    counts = report["counts"]
    for field in (
        "tickers", "panelRows", "train", "validation", "testMature", "testCensored",
        "tickerHoldoutTrain", "tickerHoldoutValidation", "tickerHoldoutTest",
    ):
        if not isinstance(counts.get(field), int) or counts[field] < 0:
            raise ValueError(f"counts.{field} must be a nonnegative integer")
    if min(counts["tickers"], counts["panelRows"], counts["train"], counts["validation"], counts["testMature"]) <= 0:
        raise ValueError("Ticker, panel, train, validation, and mature test counts must be positive")

    split = report["timeSplit"]
    try:
        train_end = date.fromisoformat(split["trainSignalThrough"])
        validation_start = date.fromisoformat(split["validationStart"])
        test_start = date.fromisoformat(split["testStart"])
    except (KeyError, TypeError, ValueError) as error:
        raise ValueError("timeSplit must contain valid ISO dates") from error
    if not train_end < validation_start < test_start:
        raise ValueError("Chronological split boundaries are not strictly increasing")

    metric_blocks = {
        "validationMetrics": ("validation",),
        "timeTestMetrics": ("testMature",),
        "tickerHoldoutValidationMetrics": ("tickerHoldoutValidation",),
        "tickerHoldoutTestMetrics": ("tickerHoldoutTest",),
    }
    for block_name, (count_name,) in metric_blocks.items():
        metrics = report[block_name]
        if not isinstance(metrics, dict):
            raise ValueError(f"{block_name} must be a JSON object")
        if metrics.get("performanceEstimable") is not False or metrics.get("probability") is not None:
            raise ValueError(f"{block_name} must preserve the non-estimable/no-probability contract")
        if metrics.get("rows") != counts[count_name]:
            raise ValueError(f"{block_name} rows do not match {count_name} count")
        for rate_name in ("auc", "averagePrecision", "observedMatureOutcomePositiveLabelRateAt50Bps"):
            value = metrics.get(rate_name)
            if value is not None and (not isinstance(value, (int, float)) or not 0 <= value <= 1):
                raise ValueError(f"{block_name}.{rate_name} must be null or within [0, 1]")
        coverage = metrics.get("topDecileMatureOutcomeCoverage")
        if coverage is not None and (not isinstance(coverage, (int, float)) or not 0 <= coverage <= 1):
            raise ValueError(f"{block_name} top-decile mature outcome coverage must be within [0, 1]")
    if not isinstance(report["limitations"], list) or not report["limitations"]:
        raise ValueError("The model limitations list must be present and nonempty")


def audit(report_path: Path, input_path: Path, trainer_path: Path) -> dict[str, Any]:
    with report_path.open("r", encoding="utf-8") as stream:
        report = json.load(stream, parse_constant=_reject_nonstandard_constant)
    validate_report(report)
    input_hash, trainer_hash = sha256_file(input_path), sha256_file(trainer_path)
    if report["dataHashSha256"] != input_hash:
        raise ValueError("Model data hash does not match the supplied WIKI CSV")
    if report["trainerHashSha256"] != trainer_hash:
        raise ValueError("Model trainer hash does not match the supplied trainer")
    return {
        "status": "AUDITED_EXPLORATORY_ONLY",
        "modelId": report["modelId"],
        "reportSha256": sha256_file(report_path),
        "dataHashSha256": input_hash,
        "trainerHashSha256": trainer_hash,
        "trainRows": report["counts"]["train"],
        "validationRows": report["counts"]["validation"],
        "testMatureRows": report["counts"]["testMature"],
        "productionEligible": False,
        "probability": None,
        "performanceEstimable": False,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", required=True, type=Path)
    parser.add_argument("--input", required=True, type=Path, help="Exact WIKI CSV used by the trainer")
    parser.add_argument("--trainer", type=Path, default=Path(__file__).with_name("train-wiki-price-experiment.py"))
    args = parser.parse_args()
    print(json.dumps(audit(args.report, args.input, args.trainer), indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
