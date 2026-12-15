#!/usr/bin/env python3
"""Replay Parquet integrity checks for an immutable MarketParquet sample capture.

This audit verifies bytes, schema, row keys, basic OHLCV invariants and date
alignment. It does not validate the provider's corporate actions, permanent
security identity, delisting outcomes, or independent price accuracy.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import re
import stat
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Any

import pyarrow as pa
import pyarrow.parquet as pq

EXPECTED_SCHEMA = {
    "date": pa.date32(),
    "symbol": pa.string(),
    "asset_type": pa.string(),
    "open": pa.float64(),
    "high": pa.float64(),
    "low": pa.float64(),
    "close": pa.float64(),
    "volume": pa.float64(),
}
SOURCE_URL = "https://marketparquet.com/api/data/download/stock_daily"
LICENSE_URL = "https://marketparquet.com/license"
MAX_FILES = 7
MAX_SAMPLE_CALENDAR_DAYS = 14


def audit_capture(manifest_path: Path) -> dict[str, Any]:
    if manifest_path.is_symlink():
        raise ValueError("Capture manifest must not be a symlink")
    manifest_path = manifest_path.resolve()
    manifest_bytes = manifest_path.read_bytes()
    manifest_sha256 = hashlib.sha256(manifest_bytes).hexdigest()
    manifest = json.loads(manifest_bytes)
    if manifest.get("status") != "PROSPECTIVE_PRICE_CAPTURE_QUARANTINED":
        raise ValueError("Input is not a quarantined prospective price capture")
    if manifest.get("provider") != "MarketParquet":
        raise ValueError("Unexpected provider in capture manifest")
    if manifest.get("admission", {}).get("trainingEligible") is not False:
        raise ValueError("Sample manifest must remain training-ineligible")
    captured_at = manifest.get("capturedAt")
    if not isinstance(captured_at, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z", captured_at):
        raise ValueError("Capture timestamp must be an explicit UTC ISO instant")
    try:
        captured_dt = datetime.strptime(captured_at, "%Y-%m-%dT%H:%M:%S.%fZ").replace(tzinfo=timezone.utc)
    except ValueError as error:
        raise ValueError("Capture timestamp is not a real UTC instant") from error
    capture_id = manifest.get("captureId")
    if capture_id != captured_at.replace(":", "-").replace(".", "-") or manifest_path.parent.name != capture_id:
        raise ValueError("Capture identifier does not match timestamp and containing directory")
    source = manifest.get("source", {})
    if source.get("url") != SOURCE_URL or source.get("licenseUrl") != LICENSE_URL or source.get("finalUrlsStored") is not False:
        raise ValueError("Capture source metadata is invalid or includes a redirected signed URL")
    directory_mode = stat.S_IMODE(manifest_path.parent.stat().st_mode)
    if directory_mode & 0o077:
        raise ValueError("Raw capture directory is not private (expected mode 0700)")
    files = manifest.get("files")
    if not isinstance(files, list) or not 1 <= len(files) <= MAX_FILES:
        raise ValueError(f"Capture manifest must contain between 1 and {MAX_FILES} files")
    dates = [item.get("date") if isinstance(item, dict) else None for item in files]
    if any(not isinstance(value, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", value) for value in dates):
        raise ValueError("A captured file has an invalid date key")
    try:
        parsed_dates = [date.fromisoformat(value) for value in dates]
    except ValueError as error:
        raise ValueError("A captured file date is not a real calendar date") from error
    if any(item.isoformat() != value for item, value in zip(parsed_dates, dates)):
        raise ValueError("Captured dates must use canonical ISO calendar format")
    if len(set(dates)) != len(dates):
        raise ValueError("Capture manifest contains duplicate daily dates")
    capture_day = captured_dt.date()
    if any(item > capture_day or (capture_day - item).days > MAX_SAMPLE_CALENDAR_DAYS for item in parsed_dates):
        raise ValueError("A captured date is outside the bounded public-sample window")

    results = []
    all_symbols: set[str] = set()
    for record in files:
        date_key = record.get("date")
        listed_path = Path(record.get("path", ""))
        if not listed_path.is_absolute():
            raise ValueError(f"{date_key}: capture paths must be absolute")
        file_path = listed_path.resolve()
        if file_path.parent != manifest_path.parent or file_path.name != f"{date_key}.parquet" or listed_path.is_symlink():
            raise ValueError(f"{date_key}: source file path escapes the immutable capture directory")
        if not file_path.is_file():
            raise ValueError(f"{date_key}: captured source file is missing")
        if stat.S_IMODE(file_path.stat().st_mode) & 0o077:
            raise ValueError(f"{date_key}: raw Parquet file is not private (expected mode 0600)")
        raw = file_path.read_bytes()
        digest = hashlib.sha256(raw).hexdigest()
        if len(raw) != record.get("bytes") or digest != record.get("sha256"):
            raise ValueError(f"{date_key}: source-file byte count or SHA-256 mismatch")

        parquet = pq.ParquetFile(pa.BufferReader(raw))
        schema = parquet.schema_arrow
        if schema.names != list(EXPECTED_SCHEMA):
            raise ValueError(f"{date_key}: Parquet columns differ from the approved capture schema")
        for name, expected in EXPECTED_SCHEMA.items():
            if schema.field(name).type != expected:
                raise ValueError(f"{date_key}: column {name} has type {schema.field(name).type}, expected {expected}")
        counts = {"rows": 0, "validRows": 0, "delistedSuffixRows": 0, "duplicateKeys": 0, "invalidOhlcv": 0, "nullRequired": 0}
        quarantined_examples = []
        symbols: set[str] = set()
        keys: set[tuple[str, str]] = set()
        for batch in parquet.iter_batches(batch_size=65_536):
            columns = {name: batch.column(batch.schema.get_field_index(name)).to_pylist() for name in EXPECTED_SCHEMA}
            for index, symbol in enumerate(columns["symbol"]):
                row_date = columns["date"][index]
                asset_type = columns["asset_type"][index]
                open_price, high, low, close, volume = (columns[name][index] for name in ("open", "high", "low", "close", "volume"))
                counts["rows"] += 1
                if symbol is None or not str(symbol).strip() or row_date is None or asset_type is None:
                    counts["nullRequired"] += 1
                    continue
                symbol = str(symbol).strip()
                symbols.add(symbol)
                if row_date.isoformat() != date_key or asset_type != "Stock":
                    raise ValueError(f"{date_key}: row has unexpected date or asset type")
                key = (date_key, symbol)
                if key in keys:
                    counts["duplicateKeys"] += 1
                keys.add(key)
                if symbol.endswith("-DELISTED"):
                    counts["delistedSuffixRows"] += 1
                values = (open_price, high, low, close, volume)
                issues = []
                if any(value is None or not isinstance(value, (int, float)) or not math.isfinite(value) for value in values):
                    issues.append("missing_or_nonfinite_numeric")
                else:
                    if min(open_price, high, low, close) <= 0:
                        issues.append("nonpositive_price")
                    if volume < 0:
                        issues.append("negative_volume")
                    if high < max(open_price, close, low):
                        issues.append("high_below_open_close_or_low")
                    if low > min(open_price, close, high):
                        issues.append("low_above_open_close_or_high")
                if issues:
                    counts["invalidOhlcv"] += 1
                    if len(quarantined_examples) < 100:
                        numeric_cells = {
                            name: (value if value is None or math.isfinite(value) else str(value))
                            for name, value in (("open", open_price), ("high", high), ("low", low), ("close", close), ("volume", volume))
                        }
                        quarantined_examples.append({
                            "date": date_key,
                            "symbol": symbol,
                            "issues": issues,
                            **numeric_cells,
                        })
                    continue
                counts["validRows"] += 1
        if not counts["rows"]:
            raise ValueError(f"{date_key}: Parquet file contains no rows")
        if any(counts[key] for key in ("duplicateKeys", "nullRequired")):
            raise ValueError(f"{date_key}: identity/key integrity checks failed: {counts}")
        all_symbols.update(symbols)
        results.append({"date": date_key, **counts, "uniqueSymbols": len(symbols), "quarantinedOhlcvExamples": quarantined_examples, "sha256": digest})

    quarantined = sum(item["invalidOhlcv"] for item in results)
    audit_script_sha256 = hashlib.sha256(Path(__file__).read_bytes()).hexdigest()
    return {
        "status": "MARKETPARQUET_SAMPLE_AUDIT_PASSED_WITH_QUARANTINE" if quarantined else "MARKETPARQUET_SAMPLE_STRUCTURAL_AUDIT_PASSED",
        "provider": manifest["provider"],
        "captureId": manifest["captureId"],
        "capturedAt": manifest["capturedAt"],
        "manifestSha256": manifest_sha256,
        "auditScriptSha256": audit_script_sha256,
        "fileCount": len(results),
        "files": results,
        "rowCount": sum(item["rows"] for item in results),
        "validRows": sum(item["validRows"] for item in results),
        "quarantinedOhlcvRows": quarantined,
        "uniqueSymbolsAcrossCapture": len(all_symbols),
        "delistedSuffixRows": sum(item["delistedSuffixRows"] for item in results),
        "trainingEligible": False,
        "scope": "Structural Parquet audit only; provider claims, ticker identity, full delisted coverage, corporate actions, cash dividends, terminal proceeds, rights for public display, and price accuracy are not independently verified.",
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifest", type=Path)
    parser.add_argument("--output", type=Path, help="Optional output JSON path (defaults beside the capture manifest)")
    args = parser.parse_args()
    report = audit_capture(args.manifest)
    audit_sha = hashlib.sha256(Path(__file__).read_bytes()).hexdigest()
    output_path = args.output or args.manifest.with_name(f"structural-audit-{audit_sha[:12]}.json")
    serialized = json.dumps(report, indent=2, sort_keys=True, allow_nan=False) + "\n"
    if output_path.exists():
        if output_path.read_text(encoding="utf-8") != serialized:
            raise FileExistsError(f"Refusing to overwrite differing immutable audit output: {output_path}")
    else:
        output_path.write_text(serialized, encoding="utf-8")
        output_path.chmod(0o600)
    print(json.dumps({"status": report["status"], "output": str(output_path), "fileCount": report["fileCount"], "rowCount": report["rowCount"], "validRows": report["validRows"], "quarantinedOhlcvRows": report["quarantinedOhlcvRows"], "delistedSuffixRows": report["delistedSuffixRows"], "trainingEligible": False}, indent=2))


if __name__ == "__main__":
    main()
