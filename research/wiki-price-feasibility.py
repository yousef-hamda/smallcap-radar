#!/usr/bin/env python3
"""Measure historical WIKI price-panel yield without fitting or publishing a model."""
from __future__ import annotations

import argparse
import bisect
import csv
import json
from collections import Counter
from datetime import date, timedelta
from pathlib import Path

HORIZON_DAYS = 183
COST_SCENARIOS_BPS = (10, 50, 100)


def summarize_ticker(ticker: str, bars: list[tuple[date, float, float]]) -> dict[str, object]:
    counts = Counter()
    by_year: dict[int, Counter[str]] = {}
    dates = [row[0] for row in bars]
    for index, (signal_date, _, _) in enumerate(bars):
        if index and signal_date.year == bars[index - 1][0].year and signal_date.month == bars[index - 1][0].month:
            continue
        counts["monthlySignals"] += 1
        year = by_year.setdefault(signal_date.year, Counter())
        year["monthlySignals"] += 1
        entry_index = index + 1
        if entry_index >= len(bars):
            counts["censoredNoNextOpen"] += 1
            year["censored"] += 1
            continue
        entry_date, adjusted_open, _ = bars[entry_index]
        if adjusted_open <= 0 or (entry_date - signal_date).days > 7:
            counts["censoredNoExecutableEntry"] += 1
            year["censored"] += 1
            continue
        horizon_date = entry_date + timedelta(days=HORIZON_DAYS)
        exit_index = bisect.bisect_left(dates, horizon_date, lo=entry_index)
        if exit_index >= len(bars) or (bars[exit_index][0] - horizon_date).days > 7:
            counts["censoredNoMatureHorizon"] += 1
            year["censored"] += 1
            continue
        adjusted_close = bars[exit_index][2]
        gross = adjusted_close / adjusted_open - 1
        counts["maturePriceOutcomes"] += 1
        year["mature"] += 1
        for cost_bps in COST_SCENARIOS_BPS:
            if gross - cost_bps / 10000 >= .5:
                counts[f"netAtLeast50PctCost{cost_bps}Bps"] += 1
                year[f"netAtLeast50PctCost{cost_bps}Bps"] += 1
    return {"ticker": ticker, "counts": counts, "byYear": by_year}


def audit(input_path: Path) -> dict:
    counts = Counter()
    by_year: dict[int, Counter[str]] = {}
    tickers = set()
    global_min: date | None = None
    global_max: date | None = None
    current_ticker: str | None = None
    bars: list[tuple[date, float, float]] = []
    ticker_order_violations = 0

    def fold(name: str, ticker_bars: list[tuple[date, float, float]]) -> None:
        if not name or not ticker_bars:
            return
        tickers.add(name)
        summary = summarize_ticker(name, ticker_bars)
        counts.update(summary["counts"])
        for year, values in summary["byYear"].items():
            by_year.setdefault(year, Counter()).update(values)

    with input_path.open("r", newline="", encoding="utf-8-sig") as stream:
        reader = csv.DictReader(stream)
        required = {"ticker", "date", "open", "high", "low", "close", "adj_open", "adj_close"}
        missing = sorted(required - set(reader.fieldnames or []))
        if missing:
            raise ValueError("Missing required WIKI columns: " + ", ".join(missing))
        for row in reader:
            ticker = (row.get("ticker") or "").strip()
            try:
                session = date.fromisoformat((row.get("date") or "").strip())
                opening, high, low, close = (float(row[key]) for key in ("open", "high", "low", "close"))
                adjusted_open, adjusted_close = float(row["adj_open"]), float(row["adj_close"])
            except (ValueError, TypeError):
                counts["invalidRows"] += 1
                continue
            if not ticker or min(opening, high, low, close, adjusted_open, adjusted_close) <= 0 or high < max(opening, close) or low > min(opening, close):
                counts["invalidRows"] += 1
                continue
            global_min = session if global_min is None else min(global_min, session)
            global_max = session if global_max is None else max(global_max, session)
            if current_ticker is None:
                current_ticker = ticker
            elif ticker != current_ticker:
                if ticker < current_ticker:
                    ticker_order_violations += 1
                fold(current_ticker, bars)
                current_ticker, bars = ticker, []
            if bars and session <= bars[-1][0]:
                counts["duplicateOrUnsortedTickerDates"] += 1
                continue
            bars.append((session, adjusted_open, adjusted_close))
    fold(current_ticker or "", bars)
    outcome_count = counts["maturePriceOutcomes"]
    label_rates = {
        f"cost{cost_bps}Bps": counts[f"netAtLeast50PctCost{cost_bps}Bps"] / outcome_count if outcome_count else None
        for cost_bps in COST_SCENARIOS_BPS
    }
    return {
        "status": "PRICE_ONLY_FEASIBILITY_NOT_A_BACKTEST",
        "source": "Nasdaq Data Link WIKI/PRICES; adjusted prices used for historical price/dividend-adjusted return calculations",
        "input": str(input_path),
        "dateRange": {"first": global_min.isoformat() if global_min else None, "last": global_max.isoformat() if global_max else None},
        "protocol": {
            "sampling": "first valid price row per ticker/month",
            "entry": "next valid ticker row open; censored if more than seven calendar days after signal",
            "horizon": f"first available close on/after executable entry + {HORIZON_DAYS} calendar days; censored if more than seven calendar days late",
            "target": "net adjusted-price return >= 50% at horizon",
            "costSensitivityBps": list(COST_SCENARIOS_BPS),
            "excludedOutcomeTreatment": "censored; no terminal payoff is invented",
        },
        "counts": {key: counts[key] for key in sorted(counts)},
        "symbols": len(tickers),
        "tickerOrderViolations": ticker_order_violations,
        "monthlySignalLabelRate": label_rates,
        "byYear": {str(year): {key: values[key] for key in sorted(values)} for year, values in sorted(by_year.items())},
        "blockingLimitations": [
            "This report counts target labels only; it does not train or evaluate a model.",
            "Rows ending before the six-month horizon are censored because the feed lacks a terminal shareholder-payoff ledger.",
            "Ticker strings do not provide permanent issue identity, company ticker intervals, or point-in-time listing membership.",
            "No historical fundamentals, qualitative factors, or empirically validated execution costs are available in this price-only calculation.",
            "The observed sample is not a validated stock-success rate and must not be used to promote the production rating.",
        ],
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", required=True, type=Path, help="Extracted WIKI_PRICES.csv")
    parser.add_argument("--output", type=Path, help="Write aggregate JSON report (defaults to stdout)")
    args = parser.parse_args()
    report = audit(args.input)
    text = json.dumps(report, indent=2) + "\n"
    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(text, encoding="utf-8")
    else:
        print(text, end="")


if __name__ == "__main__":
    main()
