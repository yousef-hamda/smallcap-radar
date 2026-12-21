#!/usr/bin/env python3
"""Stream-audit a local Nasdaq WIKI Prices CSV without loading it into RAM."""
from __future__ import annotations

import argparse
import csv
import hashlib
import json
from collections import Counter
from datetime import date
from pathlib import Path

REQUIRED = {
    "ticker", "date", "open", "high", "low", "close", "volume",
    "ex-dividend", "split_ratio", "adj_open", "adj_high", "adj_low",
    "adj_close", "adj_volume",
}


def digest_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def audit(input_path: Path, archive_path: Path | None = None) -> dict:
    stats = Counter()
    tickers: set[str] = set()
    first_by_ticker: dict[str, date] = {}
    last_by_ticker: dict[str, date] = {}
    rows_by_year: Counter[int] = Counter()
    previous_key: tuple[str, date] | None = None
    first_date: date | None = None
    last_date: date | None = None
    columns: list[str] | None = None

    with input_path.open("r", newline="", encoding="utf-8-sig") as stream:
        reader = csv.DictReader(stream)
        columns = reader.fieldnames or []
        missing = sorted(REQUIRED - set(columns))
        if missing:
            raise ValueError("Missing required WIKI columns: " + ", ".join(missing))

        for row in reader:
            stats["rows"] += 1
            ticker = (row.get("ticker") or "").strip()
            if not ticker:
                stats["missing_ticker"] += 1
                continue
            tickers.add(ticker)
            try:
                trading_date = date.fromisoformat((row.get("date") or "").strip())
            except ValueError:
                stats["invalid_date"] += 1
                continue

            key = (ticker, trading_date)
            if previous_key is not None:
                if key == previous_key:
                    stats["adjacent_duplicate_ticker_date"] += 1
                if key < previous_key:
                    stats["sort_order_violations"] += 1
            previous_key = key
            first_date = trading_date if first_date is None else min(first_date, trading_date)
            last_date = trading_date if last_date is None else max(last_date, trading_date)
            first_by_ticker[ticker] = min(first_by_ticker.get(ticker, trading_date), trading_date)
            last_by_ticker[ticker] = max(last_by_ticker.get(ticker, trading_date), trading_date)
            rows_by_year[trading_date.year] += 1

            try:
                opening, high, low, close = (float(row[name]) for name in ("open", "high", "low", "close"))
                valid = min(opening, high, low, close) > 0 and high >= max(opening, close) and low <= min(opening, close)
                if not valid:
                    stats["invalid_raw_ohlc"] += 1
            except (TypeError, ValueError):
                stats["invalid_raw_ohlc"] += 1
            try:
                if float(row["adj_close"]) <= 0:
                    stats["invalid_adjusted_close"] += 1
            except (TypeError, ValueError):
                stats["invalid_adjusted_close"] += 1

    if not stats["rows"]:
        raise ValueError("WIKI CSV has no data rows")
    observed_last_year = last_date.year if last_date else None
    earlier_endings = sum(1 for end in last_by_ticker.values() if observed_last_year and end.year < observed_last_year)
    report = {
        "status": "AUDITED_RESEARCH_INPUT",
        "source": {
            "dataset": "Nasdaq Data Link WIKI/PRICES",
            "officialUrl": "https://data.nasdaq.com/databases/WIKIP",
            "downloadMirror": "https://www.kaggle.com/datasets/marketneutral/quandl-wiki-prices-us-equites",
            "rightsEvidence": "Nasdaq describes the upstream community dataset as public domain.",
            "mirrorLicenseMetadata": "Unknown; Kaggle metadata is preserved as unknown.",
            "warning": "Frozen at 2018-03-27; Nasdaq says it is no longer maintained and does not recommend it for investment or analysis.",
        },
        "file": {
            "path": str(input_path),
            "bytes": input_path.stat().st_size,
            "sha256": digest_file(input_path),
            "archivePath": str(archive_path) if archive_path else None,
            "archiveSha256": digest_file(archive_path) if archive_path else None,
        },
        "schema": columns,
        "counts": dict(stats),
        "symbols": len(tickers),
        "dates": {"first": first_date.isoformat() if first_date else None, "last": last_date.isoformat() if last_date else None},
        "rowsByYear": {str(year): rows_by_year[year] for year in sorted(rows_by_year)},
        "symbolEndingSummary": {
            "symbols": len(last_by_ticker),
            "endInFinalCalendarYear": sum(1 for end in last_by_ticker.values() if end.year == observed_last_year),
            "endBeforeFinalCalendarYear": earlier_endings,
            "limitation": "An early-ending ticker series is only a delisting candidate; the feed has no permanent security IDs, delisting event codes, or terminal cash-payoff ledger.",
        },
        "fitUse": "price research only after ticker identity, corporate actions, membership, and terminal outcomes are separately validated; not a production ranking panel",
    }
    return report


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", required=True, type=Path, help="Extracted WIKI_PRICES.csv")
    parser.add_argument("--archive", type=Path, help="Downloaded ZIP, for source hash")
    parser.add_argument("--output", type=Path, help="Write aggregate JSON report (defaults to stdout)")
    args = parser.parse_args()
    result = audit(args.input, args.archive)
    text = json.dumps(result, indent=2) + "\n"
    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(text, encoding="utf-8")
    else:
        print(text, end="")


if __name__ == "__main__":
    main()
