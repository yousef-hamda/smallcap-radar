#!/usr/bin/env python3
"""Audit a local SEC fundamental experiment report against its exact inputs."""
from __future__ import annotations

import argparse
import hashlib
import json
import math
from pathlib import Path
from typing import Any

EXPECTED_MODEL_ID = "sec-issuer-forward-revenue-growth-logistic-exploratory-v1"
EXPECTED_FEATURES = ["netIncomeMargin", "operatingCashFlowMargin", "logCashToRevenue",
                     "priorRevenueGrowth", "priorRevenueGrowthMissing"]


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _finite(value: Any, where: str = "report") -> None:
    if isinstance(value, float) and not math.isfinite(value):
        raise ValueError(f"non-finite number at {where}")
    if isinstance(value, dict):
        for key, child in value.items():
            _finite(child, f"{where}.{key}")
    elif isinstance(value, list):
        for index, child in enumerate(value):
            _finite(child, f"{where}[{index}]")


def validate_report(report: dict[str, Any]) -> None:
    _finite(report)
    required = {"modelId", "status", "productionEligible", "trainingEligibleAsStockModel", "probability",
                "calibrationStatus", "target", "features", "model", "splitPolicy", "counts",
                "validationMetrics", "timeTestMetrics", "timeTestMetricsBySignalYear", "unseenIssuerTest", "persistenceBaseline",
                "source", "preflightCounts", "limitations"}
    missing = sorted(required - report.keys())
    if missing:
        raise ValueError("missing report fields: " + ", ".join(missing))
    if report["modelId"] != EXPECTED_MODEL_ID or report["status"] != "EXPLORATORY_AUXILIARY_NOT_STOCK_ADVISER":
        raise ValueError("unexpected model identity or status")
    if report["productionEligible"] is not False or report["trainingEligibleAsStockModel"] is not False or report["probability"] is not None:
        raise ValueError("SEC fundamental experiment cannot be made a stock model, production model, or probability output")
    if report["calibrationStatus"] != "not calibrated; no probability is published":
        raise ValueError("calibration status must preserve the no-probability contract")
    if report["features"] != EXPECTED_FEATURES:
        raise ValueError("feature schema differs from the tested core-four experiment")
    if not isinstance(report["limitations"], list) or len(report["limitations"]) < 5:
        raise ValueError("material limitations must be present")

    model = report["model"]
    if model.get("family") != "L2 logistic regression" or model.get("solver") != "liblinear" or model.get("C") != 1.0:
        raise ValueError("model family or locked fit parameters differ")
    for field in ("standardizationMean", "standardizationScale", "coefficients"):
        values = model.get(field)
        if not isinstance(values, list) or len(values) != len(EXPECTED_FEATURES):
            raise ValueError(f"model.{field} must match the fixed feature count")
        if any(not isinstance(value, (int, float)) or not math.isfinite(value) for value in values):
            raise ValueError(f"model.{field} contains invalid numbers")
    if any(value <= 0 for value in model["standardizationScale"]):
        raise ValueError("standardization scales must be positive")
    if not isinstance(model.get("intercept"), (int, float)) or not math.isfinite(model["intercept"]):
        raise ValueError("model intercept must be finite")
    if not isinstance(model.get("trainerSha256"), str) or len(model["trainerSha256"]) != 64:
        raise ValueError("trainer source hash is missing")

    for name in ("train", "validation", "test"):
        counts = report["counts"].get(name)
        if not isinstance(counts, dict):
            raise ValueError(f"counts.{name} is missing")
        if any(not isinstance(counts.get(field), int) or counts[field] < 1000 for field in ("rows", "issuers")):
            raise ValueError(f"counts.{name} is below the locked exploratory sample minimum")
        if any(not isinstance(counts.get(field), int) or counts[field] < 100 for field in ("positiveLabels", "negativeLabels")):
            raise ValueError(f"counts.{name} is missing a minimum class")

    for name in ("validationMetrics", "timeTestMetrics", "unseenIssuerTest"):
        block = report[name]
        if not isinstance(block, dict) or block.get("rows", 0) <= 0 or block.get("issuers", 0) <= 0:
            raise ValueError(f"{name} must contain measured rows and issuers")
        for field in ("positiveRate", "auc", "averagePrecision", "accuracyAtZero", "balancedAccuracyAtZero"):
            value = block.get(field)
            if value is not None and (not isinstance(value, (int, float)) or not 0 <= value <= 1):
                raise ValueError(f"{name}.{field} must be null or within [0, 1]")
        for field in ("rawBrierDiagnostic", "rawLogLossDiagnostic"):
            value = block.get(field)
            if value is not None and (not isinstance(value, (int, float)) or value < 0):
                raise ValueError(f"{name}.{field} must be null or nonnegative")
    if report["timeTestMetrics"].get("rows") != report["counts"]["test"].get("rows"):
        raise ValueError("test metric row count does not match the final time test split")
    if set(report["timeTestMetricsBySignalYear"]) != {"2022", "2023", "2024"}:
        raise ValueError("per-year test metrics must cover the three predeclared test years")
    if report["persistenceBaseline"].get("learnedModelOnSameRows", {}).get("rows") != report["persistenceBaseline"].get("rows"):
        raise ValueError("persistence baseline comparison must use identical rows")
    split = report["splitPolicy"]
    if split.get("trainSignalYears") != [2011, 2016] or split.get("validationSignalYears") != [2018, 2020] or split.get("testSignalYears") != [2022, 2024]:
        raise ValueError("chronological split differs from the predeclared research protocol")
    if not report["source"].get("panelSha256") or not report["source"].get("panelManifestSha256"):
        raise ValueError("source panel hashes are required")


def audit(report_path: Path, panel_path: Path, trainer_path: Path) -> dict[str, Any]:
    report = json.loads(report_path.read_text(encoding="utf-8"), parse_constant=lambda value: (_ for _ in ()).throw(ValueError(f"invalid JSON constant {value}")))
    validate_report(report)
    panel_manifest_path = Path(str(panel_path) + ".manifest.json")
    panel_manifest = json.loads(panel_manifest_path.read_text(encoding="utf-8"))
    checks = {
        "panelSha256": sha256_file(panel_path),
        "panelManifestSha256": sha256_file(panel_manifest_path),
        "trainerSha256": sha256_file(trainer_path),
    }
    expected = {"panelSha256": report["source"]["panelSha256"],
                "panelManifestSha256": report["source"]["panelManifestSha256"],
                "trainerSha256": report["model"]["trainerSha256"]}
    if checks != expected:
        raise ValueError("report data, manifest, or trainer hash differs from the audited input")
    if panel_manifest.get("output", {}).get("sha256") != checks["panelSha256"]:
        raise ValueError("panel bytes do not match its own output manifest")
    if panel_manifest.get("schemaVersion") != "sec-pit-issuer-monthly-feature-panel-v1" or panel_manifest.get("trainingEligible") is not False:
        raise ValueError("input must remain the declared issuer-only, non-stock-training SEC panel")
    return {"status": "AUDITED_EXPLORATORY_AUXILIARY_ONLY", "modelId": report["modelId"],
            "reportSha256": sha256_file(report_path), "inputHashes": checks,
            "trainRows": report["counts"]["train"]["rows"],
            "validationRows": report["counts"]["validation"]["rows"],
            "testRows": report["counts"]["test"]["rows"],
            "productionEligible": False, "stockReturnProbability": None}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", type=Path, required=True)
    parser.add_argument("--input", type=Path, required=True)
    parser.add_argument("--trainer", type=Path, default=Path(__file__).with_name("train-sec-fundamental-experiment.py"))
    args = parser.parse_args()
    print(json.dumps(audit(args.report, args.input, args.trainer), indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
