#!/usr/bin/env python3
"""Fit a local, price-only historical experiment. Never creates production weights."""
from __future__ import annotations

import argparse
import bisect
import csv
import hashlib
import json
import sys
from collections import Counter, defaultdict
from datetime import date, timedelta
from pathlib import Path

LOCAL_DEPENDENCIES = Path(__file__).resolve().parents[1] / ".local-data" / "python-deps"
if LOCAL_DEPENDENCIES.is_dir():
    sys.path.insert(0, str(LOCAL_DEPENDENCIES))

import numpy as np
import sklearn
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import average_precision_score, roc_auc_score
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler

FEATURES = (
    "log_return_20d", "log_return_63d", "log_return_126d", "log_return_252d",
    "log_distance_52w_high", "log_distance_52w_low", "volatility_20d",
    "volatility_60d", "log_dollar_volume_20d", "mean_log_intraday_range_20d",
)
FEATURE_VALUE_BOUNDS = [(-10, 10)] * 6 + [(0, 5)] * 2 + [(0, 30), (0, 5)]
HORIZON_DAYS = 183
PRIMARY_COST_BPS = 50
COST_SCENARIOS_BPS = (10, 50, 100)
MINIMUM_FEATURE_HISTORY = 252
SEED = "smallcap-radar-wiki-price-experiment-v1"


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def issuer_bucket(ticker: str) -> int:
    return int(hashlib.sha256(("ticker-holdout-v1:" + ticker).encode()).hexdigest()[:8], 16) % 100


def feature_vector(index: int, close: np.ndarray, high: np.ndarray, low: np.ndarray, dollar_volume: np.ndarray, counts: Counter | None = None) -> list[float] | None:
    start = index - MINIMUM_FEATURE_HISTORY
    if start < 0:
        return None
    prices = close[max(0, index - 252):index + 1]
    daily_returns = np.diff(np.log(close[index - 60:index + 1]))
    short_returns = np.diff(np.log(close[index - 20:index + 1]))
    log_high = np.log(high[index - 19:index + 1])
    log_low = np.log(low[index - 19:index + 1])
    log_close = np.log(close[index - 19:index + 1])
    with np.errstate(divide="ignore", invalid="ignore", over="ignore"):
        log_spread = log_high + np.log1p(-np.exp(log_low - log_high))
    log_ranges = np.logaddexp(0, log_spread - log_close)
    volume_window = dollar_volume[index - 19:index + 1]
    max_log_volume = float(np.max(volume_window))
    log_mean_dollar_volume = max_log_volume + float(np.log(np.mean(np.exp(volume_window - max_log_volume))))
    values = [
        np.log(close[index]) - np.log(close[index - 20]),
        np.log(close[index]) - np.log(close[index - 63]),
        np.log(close[index]) - np.log(close[index - 126]),
        np.log(close[index]) - np.log(close[index - 252]),
        np.log(close[index]) - np.log(np.max(prices)),
        np.log(close[index]) - np.log(np.min(prices)),
        float(np.std(short_returns, ddof=1)),
        float(np.std(daily_returns, ddof=1)),
        float(np.logaddexp(0, log_mean_dollar_volume)),
        float(np.mean(log_ranges)),
    ]
    if not all(np.isfinite(value) for value in values):
        return None
    clipped = np.clip(values, [bound[0] for bound in FEATURE_VALUE_BOUNDS], [bound[1] for bound in FEATURE_VALUE_BOUNDS])
    if counts is not None:
        clipped_indexes = [i for i, (original, bounded) in enumerate(zip(values, clipped)) if original != bounded]
        counts["featureRowsWithClipping"] += bool(clipped_indexes)
        for feature_index in clipped_indexes:
            counts[f"clippedFeatureValues:{FEATURES[feature_index]}"] += 1
    return clipped.tolist()


def ticker_rows(ticker: str, bars: list[tuple[date, float, float, float, float, float]]) -> tuple[list[dict], Counter]:
    counts = Counter()
    samples = []
    if not bars:
        return samples, counts
    dates = [row[0] for row in bars]
    close = np.fromiter((row[2] for row in bars), dtype=np.float64, count=len(bars))
    high = np.fromiter((row[3] for row in bars), dtype=np.float64, count=len(bars))
    low = np.fromiter((row[4] for row in bars), dtype=np.float64, count=len(bars))
    dollar_volume = np.fromiter((row[5] for row in bars), dtype=np.float64, count=len(bars))
    month_end_indices = []
    active_month = None
    active_index = None
    for index in range(MINIMUM_FEATURE_HISTORY, len(bars) - 1):
        signal_date = dates[index]
        month = (signal_date.year, signal_date.month)
        if active_month is not None and month != active_month:
            month_end_indices.append(active_index)
        active_month, active_index = month, index
    if active_index is not None:
        month_end_indices.append(active_index)
    for index in month_end_indices:
        signal_date = dates[index]
        counts["monthlySignalsWithFeatureHistory"] += 1
        vector = feature_vector(index, close, high, low, dollar_volume, counts)
        if vector is None:
            counts["invalidFeatureRows"] += 1
            continue
        entry_index = index + 1
        entry_date, entry_open = bars[entry_index][0], bars[entry_index][1]
        if entry_open <= 0 or (entry_date - signal_date).days > 7:
            counts["censoredNoExecutableEntry"] += 1
            samples.append({"ticker": ticker, "signalDate": signal_date, "outcomeDate": None, "features": vector, "grossReturn": None, "netReturn": None, "label": None, "censorReason": "no_executable_entry"})
            continue
        horizon_date = entry_date + timedelta(days=HORIZON_DAYS)
        exit_index = bisect.bisect_left(dates, horizon_date, lo=entry_index)
        if exit_index >= len(bars) or (dates[exit_index] - horizon_date).days > 7:
            counts["censoredNoMatureHorizon"] += 1
            samples.append({"ticker": ticker, "signalDate": signal_date, "outcomeDate": None, "features": vector, "grossReturn": None, "netReturn": None, "label": None, "censorReason": "no_mature_horizon"})
            continue
        gross_return = bars[exit_index][2] / entry_open - 1
        net_return = (1 + gross_return) * (1 - PRIMARY_COST_BPS / 10000) - 1
        counts["maturePriceOutcomes"] += 1
        samples.append({
            "ticker": ticker,
            "signalDate": signal_date,
            "outcomeDate": dates[exit_index],
            "features": vector,
            "grossReturn": gross_return,
            "netReturn": net_return,
            "label": int(net_return >= .5),
            "censorReason": None,
        })
    return samples, counts


def collect_panel(input_path: Path) -> tuple[list[dict], Counter, int, date | None, date | None]:
    counts = Counter()
    samples = []
    ticker_count = 0
    first_date = last_date = None
    last_session_by_month = {}
    current_ticker = None
    bars = []

    def fold(name: str, ticker_bars: list) -> None:
        nonlocal ticker_count
        if not name or not ticker_bars:
            return
        ticker_count += 1
        ticker_samples, ticker_counts = ticker_rows(name, ticker_bars)
        samples.extend(ticker_samples)
        counts.update(ticker_counts)

    with input_path.open("r", newline="", encoding="utf-8-sig") as stream:
        reader = csv.DictReader(stream)
        required = {"ticker", "date", "open", "high", "low", "close", "volume", "adj_open", "adj_high", "adj_low", "adj_close"}
        missing = sorted(required - set(reader.fieldnames or []))
        if missing:
            raise ValueError("Missing required WIKI columns: " + ", ".join(missing))
        for row in reader:
            ticker = (row.get("ticker") or "").strip()
            try:
                session = date.fromisoformat((row.get("date") or "").strip())
                opening, high, low, close, volume = (float(row[key]) for key in ("open", "high", "low", "close", "volume"))
                adj_open, adj_high, adj_low, adj_close = (float(row[key]) for key in ("adj_open", "adj_high", "adj_low", "adj_close"))
            except (ValueError, TypeError):
                counts["invalidPriceRows"] += 1
                continue
            prices = (opening, high, low, close, volume, adj_open, adj_high, adj_low, adj_close)
            if not ticker or not np.isfinite(prices).all() or min(prices) <= 0 or high < max(opening, close) or low > min(opening, close):
                counts["invalidPriceRows"] += 1
                continue
            first_date = session if first_date is None else min(first_date, session)
            last_date = session if last_date is None else max(last_date, session)
            month = (session.year, session.month)
            last_session_by_month[month] = max(session, last_session_by_month.get(month, session))
            if current_ticker is None:
                current_ticker = ticker
            elif ticker != current_ticker:
                if ticker < current_ticker:
                    counts["tickerOrderViolations"] += 1
                fold(current_ticker, bars)
                current_ticker, bars = ticker, []
            if bars and session <= bars[-1][0]:
                counts["duplicateOrUnsortedRows"] += 1
                continue
            # Price features use adjusted OHLC ratios; dollar volume uses
            # only contemporaneous raw close x raw shares traded.
            bars.append((session, adj_open, adj_close, adj_high, adj_low, np.log(close) + np.log(volume)))
    fold(current_ticker or "", bars)
    if counts["tickerOrderViolations"] or counts["duplicateOrUnsortedRows"]:
        raise ValueError("WIKI input must contain one contiguous, date-sorted block per ticker; ordering audit failed")
    before_calendar_alignment = len(samples)
    samples = [row for row in samples if row["signalDate"] == last_session_by_month[(row["signalDate"].year, row["signalDate"].month)]]
    counts["excludedForNoCommonMonthEndBar"] = before_calendar_alignment - len(samples)
    samples.sort(key=lambda row: (row["signalDate"], row["ticker"]))
    return samples, counts, ticker_count, first_date, last_date


def monthly_top_metrics(rows: list[dict], scores: np.ndarray, include_random: bool = False) -> dict:
    groups = defaultdict(list)
    for index, row in enumerate(rows):
        signal_date = row["signalDate"]
        groups[(signal_date.year, signal_date.month)].append(index)
    model_returns, benchmark_returns, model_labels, all_returns, paired_deltas = [], [], [], [], []
    model_coverage, benchmark_coverage = [], []
    model_rates, base_rates = [], []
    positive_lower_bounds, positive_upper_bounds, return_lower_bounds = [], [], []
    random_by_seed = {seed: [] for seed in range(50)} if include_random else {}
    for signal_date, indices in groups.items():
        top_count = max(1, int(np.ceil(len(indices) * .10)))
        ranked = sorted(indices, key=lambda i: (-float(scores[i]), rows[i]["ticker"]))[:top_count]
        mature_ranked = [i for i in ranked if rows[i]["label"] is not None]
        model_coverage.append(len(mature_ranked) / len(ranked))
        positives = sum(rows[i]["label"] == 1 for i in mature_ranked)
        positive_lower_bounds.append(positives / len(ranked))
        positive_upper_bounds.append((positives + len(ranked) - len(mature_ranked)) / len(ranked))
        return_lower_bounds.append(float(np.mean([rows[i]["netReturn"] if rows[i]["label"] is not None else -1.0 for i in ranked])))
        if mature_ranked:
            model_returns.append(float(np.mean([rows[i]["netReturn"] for i in mature_ranked])))
            model_labels.append(float(np.mean([rows[i]["label"] for i in mature_ranked])))
            model_rates.append(float(np.mean([rows[i]["label"] for i in mature_ranked])))
        mature_indices = [i for i in indices if rows[i]["label"] is not None]
        if mature_indices:
            if mature_ranked:
                base_rates.append(float(np.mean([rows[i]["label"] for i in mature_indices])))
            all_returns.append(float(np.mean([rows[i]["netReturn"] for i in mature_indices])))
        momentum_ranked = sorted(indices, key=lambda i: (-rows[i]["features"][3], rows[i]["ticker"]))[:top_count]
        mature_momentum = [i for i in momentum_ranked if rows[i]["label"] is not None]
        benchmark_coverage.append(len(mature_momentum) / len(momentum_ranked))
        if mature_momentum:
            momentum_return = float(np.mean([rows[i]["netReturn"] for i in mature_momentum]))
            benchmark_returns.append(momentum_return)
            if mature_ranked:
                paired_deltas.append(model_returns[-1] - momentum_return)
        for seed in random_by_seed:
            random_ranked = sorted(indices, key=lambda i: (hashlib.sha256(f"{SEED}|{seed}|{signal_date[0]:04d}-{signal_date[1]:02d}|{rows[i]['ticker']}".encode()).digest(), rows[i]["ticker"]))[:top_count]
            mature_random = [i for i in random_ranked if rows[i]["label"] is not None]
            if mature_random:
                random_by_seed[seed].append(float(np.mean([rows[i]["netReturn"] for i in mature_random])))
    random_mean_by_seed = [float(np.mean(values)) for values in random_by_seed.values() if values]
    return {
        "signalMonths": len(groups),
        "topDecileMeanNetReturnAmongMatureOutcomesAt50Bps": float(np.mean(model_returns)) if model_returns else None,
        "topDecileMeanNetReturnLowerBoundAt50BpsAssumingCensoredLose100Pct": float(np.mean(return_lower_bounds)) if return_lower_bounds else None,
        "topDecilePositiveLabelRateBoundsAt50Bps": {"lower": float(np.mean(positive_lower_bounds)), "upper": float(np.mean(positive_upper_bounds))} if positive_lower_bounds else None,
        "performanceEstimable": False,
        "performanceEstimabilityReason": "WIKI has unresolved potentially informative ticker disappearance and delisting censoring; mature-only return metrics are descriptive and do not estimate the full candidate universe.",
        "topDecileMedianMonthlyNetReturnAt50Bps": float(np.median(model_returns)) if model_returns else None,
        "topDecileMatureOutcomeCoverage": float(np.mean(model_coverage)) if model_coverage else None,
        "topDecileMeanLabelRate": float(np.mean(model_labels)) if model_labels else None,
        "topDecileLiftVsSameMonthLabelRate": float(np.mean(model_rates) / np.mean(base_rates)) if base_rates and np.mean(base_rates) > 0 else None,
        "allRowsMeanNetReturnAt50Bps": float(np.mean(all_returns)) if all_returns else None,
        "momentum252dIncludingSignalMonthTopDecileMeanNetReturnAt50Bps": float(np.mean(benchmark_returns)) if benchmark_returns else None,
        "momentumTopDecileMatureOutcomeCoverage": float(np.mean(benchmark_coverage)) if benchmark_coverage else None,
        "meanTopDecileExcessVs12mMomentum": float(np.mean(paired_deltas)) if paired_deltas else None,
        "randomTopDecileMeanNetReturnAt50BpsAcross50Seeds": float(np.mean(random_mean_by_seed)) if random_mean_by_seed else None,
        "randomBaselineSeedRange": {"p05": float(np.quantile(random_mean_by_seed, .05)), "p95": float(np.quantile(random_mean_by_seed, .95))} if random_mean_by_seed else None,
        "selection": "top 10% by decision score independently within each signal month; ticker BINARY tie break",
        "matureOutcomeCoverageBySignalMonthMean": float(np.mean(model_coverage)) if model_coverage else None,
        "aggregation": "equal-weight mean across calendar months; each month's top decile weights equally",
    }


def metrics(rows: list[dict], model, include_random: bool = False, ranking_candidates: list[dict] | None = None) -> dict:
    if not rows:
        raise ValueError("Metric calculation requires at least one matured labeled observation")
    x = np.asarray([row["features"] for row in rows], dtype=np.float64)
    labels = np.asarray([row["label"] for row in rows], dtype=np.int8)
    raw_score = decision_scores(model, x)
    if not np.isfinite(raw_score).all():
        raise FloatingPointError("Non-finite validation/test decision scores; refusing metrics")
    result = {
        "rows": len(rows),
        "tickers": len({row["ticker"] for row in rows}),
        "observedMatureOutcomePositiveLabelRateAt50Bps": float(np.mean(labels)) if len(labels) else None,
        "auc": float(roc_auc_score(labels, raw_score)) if len(np.unique(labels)) == 2 else None,
        "averagePrecision": float(average_precision_score(labels, raw_score)) if len(np.unique(labels)) == 2 else None,
        "probability": None,
        "calibrationStatus": "not calibrated; no probability is published",
        "rawDecisionScore": "ranking only",
        "labelPrevalenceByCostScenario": {
            f"{cost_bps}Bps": float(np.mean([(1 + row["grossReturn"]) * (1 - cost_bps / 10000) - 1 >= .5 for row in rows])) if rows else None
            for cost_bps in COST_SCENARIOS_BPS
        },
    }
    candidates = ranking_candidates if ranking_candidates is not None else rows
    candidate_x = np.asarray([row["features"] for row in candidates], dtype=np.float64)
    candidate_scores = decision_scores(model, candidate_x)
    if not np.isfinite(candidate_scores).all():
        raise FloatingPointError("Non-finite candidate scores; refusing ranking metrics")
    result.update(monthly_top_metrics(candidates, candidate_scores, include_random))
    return result


def fit_pipeline(rows: list[dict], c_value: float):
    if not rows:
        raise ValueError("Model fitting requires at least one matured labeled observation")
    x = np.asarray([row["features"] for row in rows], dtype=np.float64)
    y = np.asarray([row["label"] for row in rows], dtype=np.int8)
    if len(np.unique(y)) != 2 or not np.isfinite(x).all():
        raise ValueError("Model fitting requires finite features and both outcome classes")
    model = make_pipeline(
        StandardScaler(),
        LogisticRegression(C=c_value, penalty="l2", solver="liblinear", max_iter=1000, tol=1e-5, random_state=42),
    )
    model.fit(x, y)
    classifier = model.named_steps["logisticregression"]
    if not np.isfinite(classifier.coef_).all() or not np.isfinite(classifier.intercept_).all():
        raise FloatingPointError("Non-finite fitted logistic parameters; refusing model output")
    return model


def decision_scores(model, features: np.ndarray) -> np.ndarray:
    """Compute the fitted linear score with finite checks and no BLAS dot call."""
    scaled = model.named_steps["standardscaler"].transform(np.asarray(features, dtype=np.float64))
    classifier = model.named_steps["logisticregression"]
    if not np.isfinite(scaled).all():
        raise FloatingPointError("Non-finite standardized features; refusing scores")
    scores = np.sum(scaled * classifier.coef_[0], axis=1) + classifier.intercept_[0]
    if not np.isfinite(scores).all():
        raise FloatingPointError("Non-finite linear decision scores; refusing ranking")
    return scores


def write_report(samples: list[dict], counts: Counter, tickers: int, first_date: date | None, last_date: date | None, data_hash: str, output: Path) -> dict:
    if last_date is None:
        raise ValueError("WIKI input has no valid price dates")
    # Exclude observations whose full next-open + 183-day horizon + seven-day
    # exit grace cannot fit within the archive, even for continuing tickers.
    archive_safe_last_signal = last_date - timedelta(days=197)
    archive_tail_excluded = sum(row["signalDate"] > archive_safe_last_signal for row in samples)
    samples = [row for row in samples if row["signalDate"] <= archive_safe_last_signal]
    dates = sorted({row["signalDate"] for row in samples})
    if len(dates) < 20:
        raise ValueError("Insufficient unique signal months for a chronological experiment")
    train_end = dates[max(0, int(len(dates) * .60) - 1)]
    validation_end = dates[max(0, int(len(dates) * .80) - 1)]
    validation_start = next((value for value in dates if value > train_end), None)
    test_start = next((value for value in dates if value > validation_end), None)
    if validation_start is None or test_start is None:
        raise ValueError("Chronological train/validation/test split has empty periods")

    train = [row for row in samples if row["label"] is not None and row["signalDate"] <= train_end and row["outcomeDate"] < validation_start]
    validation_candidates = []
    for row in samples:
        if validation_start <= row["signalDate"] <= validation_end:
            candidate = row.copy()
            # A validation outcome is usable only if it matured before the
            # untouched time-test boundary. Otherwise rank it as censored.
            if candidate["outcomeDate"] is not None and candidate["outcomeDate"] >= test_start:
                candidate.update({"outcomeDate": None, "grossReturn": None, "netReturn": None, "label": None, "censorReason": "outcome_not_available_at_test_cutoff"})
            validation_candidates.append(candidate)
    validation = [row for row in validation_candidates if row["label"] is not None]
    test_candidates = [row for row in samples if row["signalDate"] > validation_end]
    test = [row for row in test_candidates if row["label"] is not None]
    hash_holdout = {row["ticker"] for row in samples if issuer_bucket(row["ticker"]) >= 80}
    holdout_train = [row for row in train if row["ticker"] not in hash_holdout]
    holdout_validation_candidates = [row for row in validation_candidates if row["ticker"] not in hash_holdout]
    holdout_validation = [row for row in holdout_validation_candidates if row["label"] is not None]
    holdout_test_candidates = [row for row in test_candidates if row["ticker"] in hash_holdout]
    holdout_test = [row for row in test if row["ticker"] in hash_holdout]
    if not train or not validation or not test or not holdout_train or not holdout_validation or not holdout_test:
        raise ValueError("One or more time/ticker-holdout partitions are empty")

    # Fix C before viewing validation/test outcomes. Optimizing survivor-only
    # return or labels would tune the missingness pattern, not stock quality.
    selected_c = .1
    model = fit_pipeline(train, selected_c)
    validation_metrics = metrics(validation, model, ranking_candidates=validation_candidates)
    time_metrics = metrics(test, model, include_random=True, ranking_candidates=test_candidates)

    selected_holdout_c = .1
    holdout_model = fit_pipeline(holdout_train, selected_holdout_c)
    holdout_validation_metrics = metrics(holdout_validation, holdout_model, ranking_candidates=holdout_validation_candidates)
    ticker_holdout_metrics = metrics(holdout_test, holdout_model, ranking_candidates=holdout_test_candidates)

    test_cost_sensitivity = {}
    test_candidate_x = np.asarray([row["features"] for row in test_candidates], dtype=np.float64)
    test_candidate_scores = decision_scores(model, test_candidate_x)
    if not np.isfinite(test_candidate_scores).all():
        raise FloatingPointError("Non-finite test-candidate scores; refusing artifact")
    groups = defaultdict(list)
    for index, row in enumerate(test_candidates):
        signal_date = row["signalDate"]
        groups[(signal_date.year, signal_date.month)].append(index)
    for cost_bps in COST_SCENARIOS_BPS:
        monthly_returns, lower_bound_returns, monthly_coverage = [], [], []
        for indices in groups.values():
            top_count = max(1, int(np.ceil(len(indices) * .10)))
            selected = sorted(indices, key=lambda i: (-float(test_candidate_scores[i]), test_candidates[i]["ticker"]))[:top_count]
            mature = [test_candidates[i] for i in selected if test_candidates[i]["label"] is not None]
            monthly_coverage.append(len(mature) / len(selected))
            gross = [row["grossReturn"] for row in mature]
            if not gross:
                continue
            monthly_returns.append(float(np.mean([(1 + value) * (1 - cost_bps / 10000) - 1 for value in gross])))
            lower_bound_returns.append(float(np.mean([((1 + row["grossReturn"]) * (1 - cost_bps / 10000) - 1) if row["label"] is not None else -1.0 for row in [test_candidates[i] for i in selected]])))
        test_cost_sensitivity[f"{cost_bps}Bps"] = {
            "matureOutcomeMeanNetReturn": float(np.mean(monthly_returns)) if monthly_returns else None,
            "lowerBoundAssumingCensoredLose100Pct": float(np.mean(lower_bound_returns)) if lower_bound_returns else None,
            "meanTopDecileMatureOutcomeCoverage": float(np.mean(monthly_coverage)) if monthly_coverage else None,
        }

    score_rank = sorted(range(len(test_candidates)), key=lambda index: (float(test_candidate_scores[index]), test_candidates[index]["ticker"]))
    score_decile_by_index = {index: min(9, position * 10 // len(score_rank)) for position, index in enumerate(score_rank)}
    censoring_by_score_decile = []
    for decile in range(10):
        selected = [index for index in score_rank if score_decile_by_index[index] == decile]
        mature = [test_candidates[index] for index in selected if test_candidates[index]["label"] is not None]
        censored = [test_candidates[index] for index in selected if test_candidates[index]["label"] is None]
        censoring_by_score_decile.append({
            "scoreDecile": decile + 1,
            "candidateRows": len(selected),
            "matureRows": len(mature),
            "censoredRows": len(censored),
            "censorRate": len(censored) / len(selected) if selected else None,
            "maturePositiveLabelRate": float(np.mean([row["label"] for row in mature])) if mature else None,
        })
    censoring_by_year = {}
    for row in test_candidates:
        year = str(row["signalDate"].year)
        stat = censoring_by_year.setdefault(year, {"candidates": 0, "mature": 0, "censored": 0, "positive50Bps": 0})
        stat["candidates"] += 1
        if row["label"] is None:
            stat["censored"] += 1
        else:
            stat["mature"] += 1
            stat["positive50Bps"] += row["label"]
    for stat in censoring_by_year.values():
        stat["censorRate"] = stat["censored"] / stat["candidates"] if stat["candidates"] else None
        stat["maturePositiveLabelRate"] = stat["positive50Bps"] / stat["mature"] if stat["mature"] else None

    # Resample whole calendar years to retain within-year and overlapping-label
    # dependence; this is exploratory uncertainty, not a formal deployment gate.
    monthly_deltas = defaultdict(list)
    candidate_scores = test_candidate_scores
    by_month = defaultdict(list)
    for index, row in enumerate(test_candidates):
        signal_date = row["signalDate"]
        by_month[(signal_date.year, signal_date.month)].append(index)
    for month, indices in by_month.items():
        top_count = max(1, int(np.ceil(len(indices) * .10)))
        picked = sorted(indices, key=lambda i: (-float(candidate_scores[i]), test_candidates[i]["ticker"]))[:top_count]
        momentum = sorted(indices, key=lambda i: (-test_candidates[i]["features"][3], test_candidates[i]["ticker"]))[:top_count]
        picked_mature = [test_candidates[i] for i in picked if test_candidates[i]["label"] is not None]
        momentum_mature = [test_candidates[i] for i in momentum if test_candidates[i]["label"] is not None]
        if not picked_mature or not momentum_mature:
            continue
        model_return = float(np.mean([row["netReturn"] for row in picked_mature]))
        momentum_return = float(np.mean([row["netReturn"] for row in momentum_mature]))
        monthly_deltas[month[0]].append(model_return - momentum_return)
    years = sorted(monthly_deltas)
    bootstrap_delta = None
    if len(years) >= 6:
        rng = np.random.default_rng(42)
        possible_blocks = [years[index:index + 2] for index in range(len(years) - 1) if years[index + 1] == years[index] + 1]
        if not possible_blocks:
            bootstrap_block_length = 1
            possible_blocks = [[year] for year in years]
        else:
            bootstrap_block_length = 2
        block_count = int(np.ceil(len(years) / bootstrap_block_length))
        draws = []
        for _ in range(2000):
            sampled_years = [year for block_index in rng.integers(0, len(possible_blocks), size=block_count) for year in possible_blocks[int(block_index)]]
            sampled_years = sampled_years[:len(years)]
            sampled = [value for year in sampled_years for value in monthly_deltas[int(year)]]
            draws.append(float(np.mean(sampled)))
        bootstrap_delta = {"unit": f"{bootstrap_block_length}-year moving block; descriptive only and invalid under informative censoring", "blocksInOriginalTest": len(years), "blockLengthYears": bootstrap_block_length, "iterations": len(draws), "lower95": float(np.quantile(draws, .025)), "median": float(np.quantile(draws, .5)), "upper95": float(np.quantile(draws, .975))}

    scaler = model.named_steps["standardscaler"]
    classifier = model.named_steps["logisticregression"]
    artifact = {
        "modelId": "wiki-price-technical-logistic-exploratory-v1",
        "status": "EXPLORATORY_ONLY_NOT_PRODUCTION_ELIGIBLE",
        "productionEligible": False,
        "dataHashSha256": data_hash,
        "trainerHashSha256": sha256_file(Path(__file__)),
        "libraries": {"scikitLearn": sklearn.__version__, "numpy": np.__version__, "model": "standardized logistic regression, L2, liblinear solver"},
        "target": f"adjusted-price return >= 50% after {PRIMARY_COST_BPS} bps round-trip cost at {HORIZON_DAYS} calendar days, conditional on observable exit price",
        "signalClock": "latest valid WIKI session in each calendar month; only tickers with a valid bar on that common session are candidates; features through that close; next observed bar is entry",
        "features": list(FEATURES),
        "featureValueBounds": FEATURE_VALUE_BOUNDS,
        "standardizationMean": scaler.mean_.tolist(),
        "standardizationScale": scaler.scale_.tolist(),
        "coefficients": classifier.coef_[0].tolist(),
        "intercept": float(classifier.intercept_[0]),
        "fixedC": selected_c,
        "timeSplit": {"trainSignalThrough": train_end.isoformat(), "validationStart": validation_start.isoformat(), "testStart": test_start.isoformat()},
        "tickerHoldout": {"rule": "SHA-256 of raw WIKI ticker, 20% bucket", "heldoutTickerCount": len(hash_holdout), "fixedC": selected_holdout_c},
        "probability": None,
        "limitations": [
            "WIKI supplies price-derived inputs only; this is not the eight-factor Opportunity model.",
            "Ticker strings are not permanent issue/issuer identities; alias and recycled-ticker leakage cannot be ruled out.",
            "The dataset has no verified historical exchange membership or terminal delisting payoff ledger.",
            "Unknown ticker disappearance and delisting payouts remain censored; mature-only performance is not estimable for the full candidate universe.",
            "Common month-end candidates require a valid bar on the last WIKI session; excluding names without that bar may remove halted, illiquid, or distressed securities.",
            "Ticker-hash holdout is not issuer holdout; reused ticker strings can combine distinct firms and aliases can leak across buckets.",
            "WIKI is frozen at 2018-03-27, has documented invalid rows, and is not current-market validation.",
            "Cost scenarios are sensitivity assumptions; these results are not an investable backtest or success-rate claim.",
        ],
        "dataSource": {
            "archive": "Kaggle mirror of Nasdaq Data Link WIKI Prices",
            "mirrorLicenseMetadata": "Unknown",
            "upstreamNasdaqStatement": "community-curated source described as public domain; frozen in 2018; Nasdaq does not recommend it for investment or analysis",
            "priceObservationUse": "private local research feasibility experiment only",
        },
    }
    report = {
        **artifact,
        "dateRange": {"rawFirst": first_date.isoformat() if first_date else None, "rawLast": last_date.isoformat() if last_date else None, "signalFirst": dates[0].isoformat(), "signalLast": dates[-1].isoformat()},
        "counts": {"tickers": tickers, "panelRows": len(samples), "archiveTailSignalsExcluded": archive_tail_excluded, "labeledRows": sum(row["label"] is not None for row in samples), "censoredRows": sum(row["label"] is None for row in samples), "positiveLabels": sum(row["label"] == 1 for row in samples), "negativeLabels": sum(row["label"] == 0 for row in samples), "train": len(train), "validation": len(validation), "testMature": len(test), "testCensored": sum(row["label"] is None for row in test_candidates), "tickerHoldoutTrain": len(holdout_train), "tickerHoldoutValidation": len(holdout_validation), "tickerHoldoutTest": len(holdout_test), **dict(counts)},
        "selectionObjective": "fixed L2 logistic baseline C=0.1; no hyperparameter selection on incomplete outcomes; test remains descriptive and performance non-estimable",
        "validationMetrics": validation_metrics,
        "timeTestMetrics": time_metrics,
        "tickerHoldoutValidationMetrics": holdout_validation_metrics,
        "tickerHoldoutTestMetrics": ticker_holdout_metrics,
        "timeTestTopDecileCostSensitivity": test_cost_sensitivity,
        "timeTestCensoringByScoreDecile": censoring_by_score_decile,
        "timeTestCensoringBySignalYear": censoring_by_year,
        "calendarYearBlockBootstrapVs12mMomentum": bootstrap_delta,
        "randomBaseline": "50 fixed SHA-256 ticker-month rankings estimate a descriptive random top-decile control range on observable outcomes; not fitted.",
    }
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(report, indent=2, allow_nan=False) + "\n", encoding="utf-8")
    return report


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", required=True, type=Path, help="Extracted WIKI_PRICES.csv")
    parser.add_argument("--output", required=True, type=Path, help="Local model/report JSON path; should be under ignored .local-data")
    args = parser.parse_args()
    data_hash = sha256_file(args.input)
    samples, counts, tickers, first, last = collect_panel(args.input)
    report = write_report(samples, counts, tickers, first, last, data_hash, args.output)
    summary = {key: report[key] for key in ["modelId", "status", "counts", "timeTestMetrics", "tickerHoldoutTestMetrics", "timeTestTopDecileCostSensitivity", "productionEligible", "limitations"]}
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
