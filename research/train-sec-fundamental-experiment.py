#!/usr/bin/env python3
"""Train a local SEC-only issuer revenue-growth research experiment.

This is intentionally not a security-return model, stock ranker, or production
adviser. It consumes the repository's issuer-only monthly SEC panel and emits
an exploratory report without publishing calibrated probabilities.
"""
from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import math
import sys
from collections import Counter
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Any, Iterable

LOCAL_DEPENDENCIES = Path(__file__).resolve().parents[1] / ".local-data" / "python-deps"
if LOCAL_DEPENDENCIES.is_dir():
    sys.path.insert(0, str(LOCAL_DEPENDENCIES))

import numpy as np
import sklearn
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import (accuracy_score, average_precision_score,
                             balanced_accuracy_score, brier_score_loss,
                             log_loss, roc_auc_score)
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler

MODEL_ID = "sec-issuer-forward-revenue-growth-logistic-exploratory-v1"
PANEL_SCHEMA = "sec-pit-issuer-monthly-feature-panel-v1"
METRICS = ("revenue", "netIncome", "operatingCashFlow", "cash")
FEATURES = ("netIncomeMargin", "operatingCashFlowMargin", "logCashToRevenue",
            "priorRevenueGrowth", "priorRevenueGrowthMissing")
TRAIN_YEARS = set(range(2011, 2017))
VALIDATION_YEARS = {2018, 2019, 2020}
TEST_YEARS = {2022, 2023, 2024}
TRAIN_LABEL_CUTOFF = "2018-01-01T00:00:00Z"
VALIDATION_LABEL_CUTOFF = "2022-01-01T00:00:00Z"
FINAL_LABEL_CUTOFF = "2026-10-01T00:00:00Z"
REVENUE_GROWTH_THRESHOLD = 0.10
ANNUAL_FORMS = {"10-K", "10-K/A", "20-F", "20-F/A", "40-F", "40-F/A"}
INTERIM_FORMS = {"10-Q", "10-Q/A", "6-K", "6-K/A"}
ANNUAL_TTM_METHOD = "annual + current YTD - prior YTD; exact source contexts; no single XBRL context start"


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def month_plus_12(value: str) -> str:
    year, month = map(int, value.split("-"))
    return f"{year + 1:04d}-{month:02d}"


def metric_number(row: dict[str, Any], name: str) -> float | None:
    metric = row.get("metrics", {}).get(name, {})
    if metric.get("freshnessStatus") != "current" or metric.get("status") != "available":
        return None
    try:
        signal_time = datetime.fromisoformat(row["asOf"].replace("Z", "+00:00"))
        available_time = datetime.fromisoformat(metric["availableAt"].replace("Z", "+00:00"))
        age_days = float(metric["ageDays"])
        period_end = date.fromisoformat(metric["periodEnd"])
    except (KeyError, TypeError, ValueError):
        return None
    sources = metric.get("sources")
    if (available_time > signal_time or age_days < 0 or age_days > 183
            or period_end > signal_time.date() or not isinstance(sources, list) or not sources):
        return None
    for source in sources:
        try:
            source_available = datetime.fromisoformat(source["availableAtConservativeUtc"].replace("Z", "+00:00"))
            source_period_end = date.fromisoformat(source["periodEnd"])
        except (KeyError, TypeError, ValueError):
            return None
        if source_available > signal_time or source_period_end > signal_time.date():
            return None
    try:
        value = float(metric["value"])
    except (KeyError, TypeError, ValueError):
        return None
    return value if math.isfinite(value) else None


def is_annual_revenue(metric: dict[str, Any]) -> bool:
    if metric.get("unit") != "USD" or not isinstance(metric.get("periodEnd"), str):
        return False
    try:
        end = date.fromisoformat(metric["periodEnd"])
        if metric.get("method") == "reported annual fact; exact XBRL start and end":
            start = date.fromisoformat(metric["periodStart"])
            return 330 <= (end - start).days <= 380
        if metric.get("method") != ANNUAL_TTM_METHOD:
            return False
        sources = metric.get("sources")
        if not isinstance(sources, list) or len(sources) != 3:
            return False
        annual, current, prior = sources
        annual_start, annual_end = date.fromisoformat(annual["periodStart"]), date.fromisoformat(annual["periodEnd"])
        current_start, current_end = date.fromisoformat(current["periodStart"]), date.fromisoformat(current["periodEnd"])
        prior_start, prior_end = date.fromisoformat(prior["periodStart"]), date.fromisoformat(prior["periodEnd"])
        ytd_days, prior_ytd_days = (current_end - current_start).days, (prior_end - prior_start).days
    except (KeyError, TypeError, ValueError):
        return False
    same_concept = all(source.get("taxonomy") == annual.get("taxonomy")
                       and source.get("tag") == annual.get("tag")
                       and source.get("unit") == annual.get("unit") for source in (current, prior))
    return (annual.get("form") in ANNUAL_FORMS and current.get("form") in INTERIM_FORMS
            and prior.get("form") in INTERIM_FORMS and same_concept
            and 330 <= (annual_end - annual_start).days <= 380
            and 0 <= (current_start - annual_end).days <= 7
            and 50 < ytd_days < 330 and 50 < prior_ytd_days < 330
            and abs((current_start - prior_start).days - 365) <= 3
            and abs(ytd_days - prior_ytd_days) <= 7 and prior_end < current_end
            and end == current_end)


def current_feature_state(row: dict[str, Any]) -> dict[str, float] | None:
    values = {name: metric_number(row, name) for name in METRICS}
    if any(value is None for value in values.values()):
        return None
    revenue = values["revenue"]
    if revenue is None or revenue <= 0:
        return None
    if values["cash"] < 0:
        return None
    revenue_metric = row["metrics"]["revenue"]
    if not is_annual_revenue(revenue_metric):
        return None
    values["revenue"] = revenue
    return values  # type: ignore[return-value]


def label_record(origin: dict[str, Any], future: dict[str, Any]) -> dict[str, Any] | None:
    origin_revenue = metric_number(origin, "revenue")
    future_revenue = metric_number(future, "revenue")
    origin_metric = origin.get("metrics", {}).get("revenue", {})
    future_metric = future.get("metrics", {}).get("revenue", {})
    if origin_revenue is None or future_revenue is None or origin_revenue <= 0 or future_revenue <= 0:
        return None
    if not is_annual_revenue(origin_metric) or not is_annual_revenue(future_metric):
        return None
    try:
        period_gap = (date.fromisoformat(future_metric["periodEnd"]) - date.fromisoformat(origin_metric["periodEnd"])).days
        observed_at = future_metric["availableAt"]
        observed_time = datetime.fromisoformat(observed_at.replace("Z", "+00:00"))
        future_as_of = datetime.fromisoformat(future["asOf"].replace("Z", "+00:00"))
    except (KeyError, TypeError, ValueError):
        return None
    if not 300 <= period_gap <= 430 or observed_time > future_as_of:
        return None
    growth = future_revenue / origin_revenue - 1.0
    if not math.isfinite(growth):
        return None
    return {"growth": growth, "label": int(growth >= REVENUE_GROWTH_THRESHOLD), "observedAt": observed_at,
            "originPeriodEnd": origin_metric["periodEnd"],
            "futurePeriodEnd": future_metric["periodEnd"], "periodGapDays": period_gap}


def features_for(origin: dict[str, Any], before: dict[str, Any] | None) -> list[float] | None:
    values = current_feature_state(origin)
    if values is None:
        return None
    revenue = values["revenue"]
    prev_revenue = metric_number(before, "revenue") if before else None
    ni_margin = values["netIncome"] / revenue
    ocf_margin = values["operatingCashFlow"] / revenue
    if not all(math.isfinite(value) and abs(value) <= 20 for value in (ni_margin, ocf_margin)):
        return None
    cash_ratio = values["cash"] / revenue
    if not math.isfinite(cash_ratio) or cash_ratio < 0 or cash_ratio > 1_000_000:
        return None
    prior_growth = 0.0
    prior_growth_missing = 1.0
    if prev_revenue is not None and prev_revenue > 0:
        prior_metric = before["metrics"]["revenue"]
        if is_annual_revenue(prior_metric):
            prior_growth = revenue / prev_revenue - 1.0
            prior_growth_missing = 0.0
    if not math.isfinite(prior_growth) or abs(prior_growth) > 100:
        return None
    return [ni_margin, ocf_margin, math.log1p(cash_ratio), prior_growth, prior_growth_missing]


def issuer_bucket(cik: int) -> int:
    digest = hashlib.sha256(f"sec-cik-holdout-v1:{cik}".encode()).digest()
    return int.from_bytes(digest[:4], "big") % 100


def linear_scores(model: Any, x: np.ndarray) -> np.ndarray:
    """Evaluate the fitted standardized linear model without BLAS matmul."""
    scaler, classifier = model.steps[0][1], model.steps[1][1]
    means = list(scaler.mean_)
    scales = list(scaler.scale_)
    coefficients = list(classifier.coef_[0])
    if x.ndim != 2 or x.shape[1] != len(FEATURES):
        raise ValueError("model scoring input has the wrong feature shape")
    if not np.isfinite(x).all() or any(not math.isfinite(value) for value in means + scales + coefficients):
        raise FloatingPointError("model scoring input or fitted parameters are non-finite")
    intercept = float(classifier.intercept_[0])
    scores = np.fromiter((intercept + math.fsum(((float(value) - mean) / scale) * coef
                                                for value, mean, scale, coef in zip(row, means, scales, coefficients))
                          for row in x), dtype=np.float64, count=len(x))
    if not np.isfinite(scores).all():
        raise FloatingPointError("model emitted a non-finite decision score")
    return scores


def stable_sigmoid(score: float) -> float:
    if score >= 0:
        return 1.0 / (1.0 + math.exp(-score))
    exp_score = math.exp(score)
    return exp_score / (1.0 + exp_score)


def _yearly_origins(rows: list[dict[str, Any]]) -> Iterable[tuple[dict[str, Any], dict[str, Any] | None]]:
    """December feature snapshots avoid overlapping annual label windows."""
    previous_by_month = {row["month"]: row for row in rows}
    row_by_month = previous_by_month
    chosen: dict[int, dict[str, Any]] = {}
    for row in rows:
        year = int(row["month"][:4])
        if row["month"].endswith("-12") and year not in chosen and current_feature_state(row) is not None:
            chosen[year] = row
    for year in sorted(chosen):
        origin = chosen[year]
        before = row_by_month.get(f"{year - 1:04d}-{origin['month'][5:7]}")
        yield origin, before


def panel_examples(panel: Path, manifest_path: Path) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if manifest.get("schemaVersion") != PANEL_SCHEMA or manifest.get("status") != "SEC_PIT_ISSUER_MONTHLY_PANEL_BUILT_NOT_STOCK_TRAINING_DATA":
        raise ValueError("input manifest is not the expected issuer-only SEC panel")
    if manifest.get("trainingEligible") is not False:
        raise ValueError("source panel must retain its non-stock-training declaration")
    if manifest.get("output", {}).get("sha256") != sha256_file(panel):
        raise ValueError("monthly panel bytes do not match the source manifest")
    examples: list[dict[str, Any]] = []
    counters = Counter()
    current_cik = None
    issuer_rows: list[dict[str, Any]] = []
    previous_key = ""

    def flush(rows: list[dict[str, Any]]) -> None:
        if not rows:
            return
        row_by_month = {row["month"]: row for row in rows}
        for origin, before in _yearly_origins(rows):
            counters["annualFeatureOrigins"] += 1
            target_month = month_plus_12(origin["month"])
            future = row_by_month.get(target_month)
            if future is None:
                counters["missingFutureMonth"] += 1
                continue
            label = label_record(origin, future)
            if label is None:
                counters["censoredOrIncompatibleFutureLabel"] += 1
                continue
            features = features_for(origin, before)
            if features is None:
                counters["invalidFeatureVector"] += 1
                continue
            examples.append({"cik": int(origin["cik"]), "signalMonth": origin["month"],
                             "signalAt": origin["asOf"], "label": label["label"],
                             "growth": label["growth"], "labelObservedAt": label["observedAt"],
                             "features": features, "originPeriodEnd": label["originPeriodEnd"],
                             "futurePeriodEnd": label["futurePeriodEnd"],
                             "periodGapDays": label["periodGapDays"]})
            counters["labeledRows"] += 1

    with gzip.open(panel, "rt", encoding="utf-8") as stream:
        for line_number, line in enumerate(stream, start=1):
            try:
                row = json.loads(line)
            except json.JSONDecodeError as error:
                raise ValueError(f"invalid JSON at panel line {line_number}") from error
            if row.get("schemaVersion") != PANEL_SCHEMA:
                raise ValueError(f"unexpected schema at panel line {line_number}")
            cik, month = row.get("cik"), row.get("month")
            if not isinstance(cik, int) or cik <= 0 or not isinstance(month, str):
                raise ValueError(f"invalid issuer/month at panel line {line_number}")
            key = f"{cik:010d}:{month}"
            if key <= previous_key:
                raise ValueError(f"panel is not strictly ordered at line {line_number}")
            previous_key = key
            if current_cik is not None and cik != current_cik:
                flush(issuer_rows)
                issuer_rows = []
            current_cik = cik
            issuer_rows.append(row)
            counters["panelRowsRead"] += 1
        flush(issuer_rows)
    counts = {"panelRows": counters["panelRowsRead"], "annualFeatureOrigins": counters["annualFeatureOrigins"],
              "labeledRows": counters["labeledRows"], "missingFutureMonth": counters["missingFutureMonth"],
              "censoredOrIncompatibleFutureLabel": counters["censoredOrIncompatibleFutureLabel"],
              "invalidFeatureVector": counters["invalidFeatureVector"],
              "uniqueIssuersWithLabels": len({row["cik"] for row in examples})}
    return examples, {"sourceManifest": manifest, "counts": counts}


def partition(examples: list[dict[str, Any]]) -> dict[str, list[dict[str, Any]]]:
    result = {"train": [], "validation": [], "test": []}
    for row in examples:
        year = int(row["signalMonth"][:4])
        if year in TRAIN_YEARS and row["labelObservedAt"] < TRAIN_LABEL_CUTOFF:
            result["train"].append(row)
        elif year in VALIDATION_YEARS and row["labelObservedAt"] < VALIDATION_LABEL_CUTOFF:
            result["validation"].append(row)
        elif year in TEST_YEARS and row["labelObservedAt"] <= FINAL_LABEL_CUTOFF:
            result["test"].append(row)
    return result


def metrics(model: Any, rows: list[dict[str, Any]]) -> dict[str, Any]:
    if not rows:
        return {"rows": 0, "issuers": 0, "positiveRate": None, "auc": None,
                "averagePrecision": None, "accuracyAtZero": None, "balancedAccuracyAtZero": None,
                "rawBrierDiagnostic": None, "rawLogLossDiagnostic": None}
    x = np.asarray([row["features"] for row in rows], dtype=np.float64)
    y = np.asarray([row["label"] for row in rows], dtype=np.int8)
    decision = linear_scores(model, x)
    raw = np.fromiter((stable_sigmoid(float(score)) for score in decision), dtype=np.float64, count=len(decision))
    both_classes = len(np.unique(y)) == 2
    return {"rows": len(rows), "issuers": len({row["cik"] for row in rows}),
            "positiveRate": float(np.mean(y)),
            "auc": float(roc_auc_score(y, decision)) if both_classes else None,
            "averagePrecision": float(average_precision_score(y, decision)) if both_classes else None,
            "accuracyAtZero": float(accuracy_score(y, decision >= 0)) if both_classes else None,
            "balancedAccuracyAtZero": float(balanced_accuracy_score(y, decision >= 0)) if both_classes else None,
            "rawBrierDiagnostic": float(brier_score_loss(y, raw)),
            "rawLogLossDiagnostic": float(log_loss(y, raw, labels=[0, 1]))}


def fit_report(examples: list[dict[str, Any]], preflight: dict[str, Any], panel_path: Path,
               output_path: Path) -> dict[str, Any]:
    parts = partition(examples)
    for name, rows in parts.items():
        issuers = {row["cik"] for row in rows}
        labels = Counter(row["label"] for row in rows)
        if len(rows) < 1000 or len(issuers) < 1000:
            raise ValueError(f"{name} partition is below the exploratory minimum: rows={len(rows)}, issuers={len(issuers)}; need 1,000 of each")
        if labels[0] < 100 or labels[1] < 100:
            raise ValueError(f"{name} partition needs at least 100 outcomes in each class")
    model = make_pipeline(StandardScaler(), LogisticRegression(C=1.0, penalty="l2", solver="liblinear", max_iter=1000, random_state=42))
    x_train = np.asarray([row["features"] for row in parts["train"]], dtype=np.float64)
    y_train = np.asarray([row["label"] for row in parts["train"]], dtype=np.int8)
    model.fit(x_train, y_train)

    holdout_train = [row for row in parts["train"] if issuer_bucket(row["cik"]) >= 20]
    holdout_test = [row for row in parts["test"] if issuer_bucket(row["cik"]) < 20]
    holdout_model = make_pipeline(StandardScaler(), LogisticRegression(C=1.0, penalty="l2", solver="liblinear", max_iter=1000, random_state=42))
    if len(holdout_train) >= 1000 and len({row["label"] for row in holdout_train}) == 2 and len({row["label"] for row in holdout_test}) == 2:
        holdout_model.fit(np.asarray([row["features"] for row in holdout_train], dtype=np.float64),
                          np.asarray([row["label"] for row in holdout_train], dtype=np.int8))
        heldout_metrics = metrics(holdout_model, holdout_test)
    else:
        heldout_metrics = {"status": "NOT_ESTIMABLE_MINIMUMS_NOT_MET", "trainRows": len(holdout_train), "testRows": len(holdout_test)}

    # Transparent non-ML baseline: repeat the sign of observed prior-year revenue growth.
    test_rows = parts["test"]
    baseline_rows = [row for row in test_rows if row["features"][4] == 0]
    baseline_y = np.asarray([row["label"] for row in baseline_rows], dtype=np.int8)
    baseline_score = np.asarray([row["features"][3] for row in baseline_rows], dtype=np.float64)
    baseline = {"rows": len(baseline_rows), "issuers": len({row["cik"] for row in baseline_rows}),
                "positiveRate": float(np.mean(baseline_y)) if len(baseline_y) else None,
                "auc": float(roc_auc_score(baseline_y, baseline_score)) if len(np.unique(baseline_y)) == 2 else None,
                "accuracyAtZero": float(accuracy_score(baseline_y, baseline_score > 0)) if len(np.unique(baseline_y)) == 2 else None}
    baseline["learnedModelOnSameRows"] = metrics(model, baseline_rows)
    per_test_year = {str(year): metrics(model, [row for row in parts["test"] if int(row["signalMonth"][:4]) == year])
                     for year in sorted(TEST_YEARS)}

    scaler, classifier = model.steps[0][1], model.steps[1][1]
    report = {
        "modelId": MODEL_ID,
        "status": "EXPLORATORY_AUXILIARY_NOT_STOCK_ADVISER",
        "productionEligible": False,
        "trainingEligibleAsStockModel": False,
        "probability": None,
        "calibrationStatus": "not calibrated; no probability is published",
        "objective": "Rank issuer observations by whether the first eligible annual SEC revenue report with a period end about 12 months after the signal has higher revenue than the signal-date annual report.",
        "signalSampling": "One December feature snapshot per CIK per calendar year; label horizon is exactly 12 calendar months and annual windows do not overlap.",
        "target": f"binary reported revenue growth >= {REVENUE_GROWTH_THRESHOLD:.0%} across annual revenue periods whose endpoints are 300–430 days apart; missing/incompatible reports are censored, not negative.",
        "features": list(FEATURES),
        "featurePolicy": "Core four SEC metrics only; scale-free accounting ratios; no prices, symbols, stock identities, or future values; StandardScaler is fitted on training rows only.",
        "model": {"family": "L2 logistic regression", "C": 1.0, "solver": "liblinear", "maxIterations": 1000,
                  "standardizationMean": scaler.mean_.tolist(), "standardizationScale": scaler.scale_.tolist(),
                  "coefficients": classifier.coef_[0].tolist(), "intercept": float(classifier.intercept_[0]),
                  "numpyVersion": np.__version__, "scikitLearnVersion": sklearn.__version__,
                  "trainerSha256": sha256_file(Path(__file__))},
        "splitPolicy": {"trainSignalYears": [2011, 2016], "trainLabelAvailabilityBefore": TRAIN_LABEL_CUTOFF,
                        "validationSignalYears": [2018, 2020], "validationLabelAvailabilityBefore": VALIDATION_LABEL_CUTOFF,
                        "testSignalYears": [2022, 2024], "testLabelAvailabilityOnOrBefore": FINAL_LABEL_CUTOFF,
                        "gaps": [2017, 2021], "rule": "Rows are admitted by signal year and actual label filing availability; train/validation labels crossing a later partition boundary are purged."},
        "counts": {name: {"rows": len(rows), "issuers": len({row["cik"] for row in rows}),
                          "positiveLabels": sum(row["label"] for row in rows),
                          "negativeLabels": len(rows) - sum(row["label"] for row in rows)}
                   for name, rows in parts.items()},
        "validationMetrics": metrics(model, parts["validation"]),
        "timeTestMetrics": metrics(model, parts["test"]),
        "timeTestMetricsBySignalYear": per_test_year,
        "unseenIssuerTest": {"issuerHoldoutPct": 20, "hashRule": "SHA-256(sec-cik-holdout-v1:CIK) modulo 100", **heldout_metrics},
        "persistenceBaseline": baseline,
        "source": {"panelPath": str(panel_path.resolve()), "panelSha256": sha256_file(panel_path),
                   "panelManifestSha256": sha256_file(Path(str(panel_path) + ".manifest.json")),
                   "panelStatus": preflight["sourceManifest"]["status"],
                   "panelRights": preflight["sourceManifest"].get("rights"),
                   "researchUse": "Local exploratory modeling of public SEC filing data only; no raw-data redistribution or stock-return claim."},
        "preflightCounts": preflight["counts"],
        "limitations": [
            "Issuer CIK is not a listed-security identity and this panel includes issuers that may not represent investable common stocks.",
            "This uses current revenue, net income, operating cash flow, and cash only. It predicts reported revenue growth, not share-price return, total return, or likelihood of an investment being successful.",
            "Source histories are reconstructed from one current SEC Company Facts snapshot; historical accession dates reduce look-ahead but do not recreate contemporaneous archive vintages or fully remove revision bias.",
            "Revenue facts are not independently audited against every original filing context and the FSDS comparison is another SEC representation, not an independent commercial data source.",
            "Missing future filings are censored and may be informative; this report does not estimate outcomes for non-filers, failed issuers, or delisted securities.",
            "Annual issuer observations are repeated over time; row metrics are descriptive and do not claim independent samples or trading performance.",
            "Raw logistic outputs are uncalibrated diagnostics; no probability or production score is published.",
            "No neural network is used because this small, low-dimensional accounting task is better served by an interpretable regularized baseline.",
        ],
    }
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(json.dumps(report, indent=2, allow_nan=False) + "\n", encoding="utf-8")
    return report


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", type=Path, required=True, help="SEC issuer-month panel JSONL.GZ")
    parser.add_argument("--output", type=Path, required=True, help="Ignored local JSON model/report path")
    parser.add_argument("--preflight-only", action="store_true", help="Validate and report split counts without fitting")
    args = parser.parse_args()
    manifest_path = Path(str(args.input) + ".manifest.json")
    examples, preflight = panel_examples(args.input, manifest_path)
    if args.preflight_only:
        parts = partition(examples)
        print(json.dumps({"status": "PREFLIGHT_ONLY_NO_FIT", "preflightCounts": preflight["counts"],
                          "partitions": {name: {"rows": len(rows), "issuers": len({row["cik"] for row in rows}),
                                                "positiveLabels": sum(row["label"] for row in rows),
                                                "negativeLabels": len(rows) - sum(row["label"] for row in rows)}
                                         for name, rows in parts.items()}}, indent=2, allow_nan=False))
        return
    report = fit_report(examples, preflight, args.input, args.output)
    summary = {key: report[key] for key in ("modelId", "status", "counts", "validationMetrics", "timeTestMetrics", "unseenIssuerTest", "persistenceBaseline", "productionEligible", "limitations")}
    print(json.dumps(summary, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
