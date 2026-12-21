#!/usr/bin/env python3
"""Audit the quarantined HistoricalData.net sample without admitting it to ML.

This is a local schema/action parsing audit. It reads daily CSV members directly
from the ZIP, checks capture and vendor-manifest hashes, and emits aggregate
metadata only. Raw prices and adjusted prices are never written to the report.
"""
from __future__ import annotations

import argparse
import csv
import hashlib
import io
import json
import math
import re
import stat
import zipfile
from datetime import date
from pathlib import Path
from typing import Any

DAILY_COLUMNS = ["date", "open", "high", "low", "close", "volume", "vwap", "transactions", "adj_open", "adj_high", "adj_low", "adj_close", "adj_volume", "adj_vwap", "dividend", "dividend_type", "split"]
EXPECTED_DAILY = {
    "day_by_symbol/TSLA_day.csv": ("TSLA", 127, "2022-07-01", "2022-12-30"),
    "day_by_symbol/KO_day.csv": ("KO", 127, "2022-07-01", "2022-12-30"),
    "day_by_symbol/SPY_day.csv": ("SPY", 127, "2022-07-01", "2022-12-30"),
    "day_by_symbol/TWTR_day_delisted_2022-10-31.csv": ("TWTR", 83, "2022-07-01", "2022-10-27"),
}
EXPECTED_ZIP_SUPPORT = {"README.md", "LICENSE.txt", "verify.py", "manifest.json"}
MAX_ARCHIVE_BYTES = 9_000_000
MAX_MEMBER_BYTES = 20_000_000
MAX_TOTAL_UNCOMPRESSED = 40_000_000
MAX_ZIP_ENTRIES = 16
MAX_COMPRESSION_RATIO = 100
PROJECT_CAPTURE = ".local-data/market/historicaldata-free-sample-20261028/capture.json"
CAPTURE_PATHS = {
    "archivePath": ".local-data/market/historicaldata-free-sample-20261028/stocks_sample_2022H2.zip",
    "providerManifestPath": ".local-data/market/historicaldata-free-sample-20261028/extracted/manifest.json",
    "bundledLicensePath": ".local-data/market/historicaldata-free-sample-20261028/extracted/LICENSE.txt",
    "providerVerifierPath": ".local-data/market/historicaldata-free-sample-20261028/extracted/verify.py",
}
EXPECTED_CAPTURE_SCOPE = {
    "period": "2022-07-01 through 2022-12-31",
    "securities": ["TSLA", "KO", "SPY", "TWTR"],
    "dailyBars": 464,
    "minuteBars": 318827,
    "events": ["TSLA 3-for-1 split", "KO cash dividends", "SPY fund distributions", "TWTR delisted series"],
    "terminalProceedsIncluded": False,
    "pointInTimeUniverseIncluded": False,
    "pointInTimeFundamentalsIncluded": False,
    "trainingEligible": False,
}


def sha256(raw: bytes) -> str:
    return hashlib.sha256(raw).hexdigest()


def safe_zip_members(raw: bytes) -> dict[str, bytes]:
    """Read a small ZIP defensively, rejecting unsafe or ambiguous members."""
    if len(raw) > MAX_ARCHIVE_BYTES:
        raise ValueError("archive exceeds the approved sample size bound")
    try:
        archive = zipfile.ZipFile(io.BytesIO(raw))
    except (zipfile.BadZipFile, OSError) as error:
        raise ValueError("archive is not a valid ZIP") from error
    with archive:
        infos = archive.infolist()
        if len(infos) > MAX_ZIP_ENTRIES:
            raise ValueError("ZIP has too many entries")
        names = [info.filename for info in infos]
        if len(names) != len(set(names)):
            raise ValueError("ZIP contains duplicate member names")
        result: dict[str, bytes] = {}
        total = 0
        for info in infos:
            name = info.filename
            mode = info.external_attr >> 16
            if (not name or name.startswith(("/", "\\")) or "\\" in name or
                    any(part in ("", ".", "..") for part in name.rstrip("/").split("/")) or
                    (stat.S_ISLNK(mode))):
                raise ValueError("ZIP contains an unsafe path or symlink")
            if info.is_dir():
                continue
            if info.file_size > MAX_MEMBER_BYTES:
                raise ValueError("ZIP member exceeds the approved size bound")
            if info.file_size and (info.compress_size == 0 or info.file_size / info.compress_size > MAX_COMPRESSION_RATIO):
                raise ValueError("ZIP member exceeds the approved compression ratio")
            total += info.file_size
            if total > MAX_TOTAL_UNCOMPRESSED:
                raise ValueError("ZIP exceeds the approved total uncompressed size")
            chunks, actual = [], 0
            with archive.open(info, "r") as member:
                while chunk := member.read(64 * 1024):
                    actual += len(chunk)
                    if actual > MAX_MEMBER_BYTES or actual > info.file_size or total - info.file_size + actual > MAX_TOTAL_UNCOMPRESSED:
                        raise ValueError("ZIP member exceeds declared or approved actual size")
                    chunks.append(chunk)
            data = b"".join(chunks)
            if actual != info.file_size:
                raise ValueError("ZIP member size does not match its directory entry")
            result[name] = data
    return result


def _number(value: str, field: str, row_number: int, *, allow_blank: bool = False) -> float | None:
    if value == "" and allow_blank:
        return None
    try:
        number = float(value)
    except (TypeError, ValueError) as error:
        raise ValueError(f"row {row_number}: {field} is not numeric") from error
    if not math.isfinite(number):
        raise ValueError(f"row {row_number}: {field} is not finite")
    return number


def _strict_csv_rows(reader: csv.DictReader):
    try:
        yield from reader
    except csv.Error as error:
        raise ValueError(f"malformed CSV: {error}") from error


def parse_daily_csv(raw: bytes, symbol: str) -> dict[str, Any]:
    """Validate a single raw daily series; return counts/events, never prices."""
    try:
        text = raw.decode("ascii")
    except UnicodeDecodeError as error:
        raise ValueError(f"{symbol}: CSV must be ASCII") from error
    reader = csv.DictReader(io.StringIO(text, newline=""), strict=True)
    if reader.fieldnames != DAILY_COLUMNS:
        raise ValueError(f"{symbol}: daily CSV columns differ from the approved schema")
    dates: list[str] = []
    split_events: list[dict[str, Any]] = []
    dividend_events: list[dict[str, Any]] = []
    records: list[dict[str, Any]] = []
    previous = ""
    for row_number, row in enumerate(_strict_csv_rows(reader), start=2):
        if None in row or any(row.get(column) is None for column in DAILY_COLUMNS):
            raise ValueError(f"{symbol}: row {row_number} has missing or extra fields")
        day = row["date"]
        try:
            parsed = date.fromisoformat(day)
        except ValueError as error:
            raise ValueError(f"{symbol}: row {row_number} has invalid date") from error
        if parsed.isoformat() != day or (previous and day <= previous):
            raise ValueError(f"{symbol}: dates must be canonical, unique, and strictly increasing")
        previous = day
        values = {key: _number(row[key], key, row_number) for key in ("open", "high", "low", "close", "volume")}
        op, high, low, close, volume = (values[key] for key in ("open", "high", "low", "close", "volume"))
        if min(op, high, low, close) <= 0 or volume < 0 or not volume.is_integer() or high < max(op, close, low) or low > min(op, close, high):
            raise ValueError(f"{symbol}: row {row_number} violates raw OHLCV constraints")
        extra = {key: _number(row[key], key, row_number) for key in ("vwap", "adj_open", "adj_high", "adj_low", "adj_close", "adj_volume", "adj_vwap", "transactions")}
        if min(extra[key] for key in ("vwap", "adj_open", "adj_high", "adj_low", "adj_close", "adj_vwap")) <= 0:
            raise ValueError(f"{symbol}: row {row_number} has a nonpositive raw or adjusted price")
        if extra["adj_high"] < max(extra["adj_open"], extra["adj_close"], extra["adj_low"]) or extra["adj_low"] > min(extra["adj_open"], extra["adj_close"], extra["adj_high"]):
            raise ValueError(f"{symbol}: row {row_number} violates adjusted OHLC constraints")
        if extra["adj_volume"] < 0 or extra["transactions"] < 0 or not extra["transactions"].is_integer():
            raise ValueError(f"{symbol}: row {row_number} has invalid adjusted volume or transaction count")
        # The provider's sample uses empty cells to mean no event on a row.
        dividend = _number(row["dividend"], "dividend", row_number, allow_blank=True)
        dividend_type = row["dividend_type"]
        if dividend is not None and dividend < 0:
            raise ValueError(f"{symbol}: row {row_number} has invalid dividend")
        if dividend is not None and dividend > 0:
            if not dividend_type:
                raise ValueError(f"{symbol}: row {row_number} has a dividend without a type")
            dividend_events.append({"date": day, "amount": dividend, "type": dividend_type})
        elif dividend_type:
            raise ValueError(f"{symbol}: row {row_number} has a dividend type without a dividend")
        split = row["split"]
        if split:
            match = re.fullmatch(r"(\d+):(\d+)", split)
            if not match:
                raise ValueError(f"{symbol}: row {row_number} has malformed split ratio")
            old_shares, new_shares = map(int, match.groups())
            if old_shares <= 0 or new_shares <= 0:
                raise ValueError(f"{symbol}: row {row_number} has nonpositive split ratio")
            split_events.append({"date": day, "providerRatio": split, "newSharesPerOldShare": new_shares / old_shares})
        records.append({"date": day, **values, **extra, "dividend": dividend, "split": split})
        dates.append(day)
    if not dates:
        raise ValueError(f"{symbol}: daily CSV has no data rows")
    previous_close: dict[str, float] = {}
    for index, record in enumerate(records):
        if index:
            previous_close[record["date"]] = records[index - 1]["close"]
    factors: dict[str, float] = {}
    for event in split_events:
        old_shares, new_shares = map(int, event["providerRatio"].split(":"))
        factors[event["date"]] = factors.get(event["date"], 1.0) * old_shares / new_shares
    for event in dividend_events:
        prior_close = previous_close.get(event["date"])
        if prior_close is None or event["amount"] >= prior_close:
            raise ValueError(f"{symbol}: distribution adjustment cannot be reconciled to a prior positive close")
        factors[event["date"]] = factors.get(event["date"], 1.0) * (prior_close - event["amount"]) / prior_close
    by_date = {record["date"]: (index, record) for index, record in enumerate(records)}
    adjustment_checks = []
    for event_date, expected_factor in sorted(factors.items()):
        index, event_row = by_date[event_date]
        if index == 0:
            raise ValueError(f"{symbol}: action has no preceding daily row for adjustment-boundary QA")
        prior = records[index - 1]
        observed_factor = (prior["adj_close"] / prior["close"]) / (event_row["adj_close"] / event_row["close"])
        if abs(observed_factor - expected_factor) > 0.0002:
            raise ValueError(f"{symbol}: adjusted-close boundary does not reconcile with the documented action on {event_date}")
        adjustment_checks.append({"date": event_date, "boundaryReconciled": True})
    final_record = records[-1]
    post_window_adjustment_detected = abs(final_record["adj_close"] / final_record["close"] - 1) > 0.0001
    return {"symbol": symbol, "rows": len(dates), "firstDate": dates[0], "lastDate": dates[-1], "splitEvents": split_events, "dividendEvents": dividend_events, "inSampleAdjustmentBoundaryChecks": adjustment_checks, "postWindowAdjustmentDetected": post_window_adjustment_detected}


def bind_daily_csv_source_rows(
    raw: bytes, *, expected_file_sha256: str, bindings: list[dict[str, Any]], symbol: str = "SOURCE"
) -> list[dict[str, Any]]:
    """Verify selected parsed values against exact rows in a pinned source CSV.

    This proves value-to-byte consistency only. The expected file digest must
    come from a separately reviewed source manifest; this helper does not
    establish provider authenticity, licensing, security identity or training
    eligibility.
    """
    if not re.fullmatch(r"[a-f0-9]{64}", expected_file_sha256 or ""):
        raise ValueError("expected source-file SHA-256 must be a lowercase digest")
    if sha256(raw) != expected_file_sha256:
        raise ValueError("source CSV bytes do not match the trusted file digest")
    parse_daily_csv(raw, symbol)  # Strict schema and whole-file row validation.
    if not isinstance(bindings, list) or not bindings:
        raise ValueError("at least one source-row binding is required")
    try:
        text = raw.decode("ascii")
    except UnicodeDecodeError as error:
        raise ValueError("source CSV must be ASCII") from error
    lines = text.splitlines(keepends=True)
    if not lines or lines[0].rstrip("\r\n") != ",".join(DAILY_COLUMNS):
        raise ValueError("source CSV header does not match the approved schema")
    parsed_rows = list(csv.DictReader(io.StringIO(text, newline=""), strict=True))
    if len(lines) != len(parsed_rows) + 1:
        raise ValueError("source CSV must contain exactly one physical line per record")
    output, seen = [], set()
    allowed_fields = {"date", "open", "high", "low", "close", "volume", "dividend", "dividend_type", "split"}
    for binding in bindings:
        row_number = binding.get("rowNumber") if isinstance(binding, dict) else None
        if not isinstance(row_number, int) or row_number < 2 or row_number > len(lines) or row_number in seen:
            raise ValueError("source-row binding has an invalid or duplicate physical row number")
        seen.add(row_number)
        raw_line = lines[row_number - 1].encode("ascii")
        if sha256(raw_line) != binding.get("rawRowSha256"):
            raise ValueError(f"source CSV physical row {row_number} does not match its pinned row digest")
        parsed = parsed_rows[row_number - 2]
        if binding.get("date") != parsed.get("date"):
            raise ValueError(f"source CSV physical row {row_number} does not match its bound date")
        expected_fields = binding.get("fields")
        if not isinstance(expected_fields, dict) or not expected_fields or set(expected_fields) - allowed_fields:
            raise ValueError("source-row binding fields are empty or outside the approved raw-field set")
        if any(expected_fields[key] != parsed.get(key) for key in expected_fields):
            raise ValueError(f"source CSV physical row {row_number} does not match its bound raw field values")
        output.append({
            "sourceFileSha256": expected_file_sha256,
            "rowNumber": row_number,
            "rawRowSha256": binding["rawRowSha256"],
            "date": binding["date"],
            "fields": {key: parsed[key] for key in sorted(expected_fields)},
        })
    return output


def entry_share_equivalent_return(rows: list[dict[str, Any]], entry_date: str, exit_date: str) -> dict[str, float]:
    """Reconcile a raw-price holding path with splits and ex-date cash dividends.

    This research helper needs exact executable daily rows at both endpoints.
    It assumes an entry at that session's open, excludes distributions on the
    entry date, applies later splits before that date's dividend, and returns
    arithmetic only. It does not infer terminal proceeds, costs, benchmark
    return, point-in-time availability, or an admissible training label.
    """
    if not isinstance(entry_date, str) or not isinstance(exit_date, str) or exit_date < entry_date:
        raise ValueError("entry and exit dates must be ordered ISO dates")
    by_date = {}
    previous = ""
    for row in rows:
        day = row.get("date")
        try:
            canonical = date.fromisoformat(day)
        except (TypeError, ValueError) as error:
            raise ValueError("return path contains an invalid date") from error
        if canonical.isoformat() != day or (previous and day <= previous) or day in by_date:
            raise ValueError("return path dates must be canonical, unique, and increasing")
        previous = day
        by_date[day] = row
    if entry_date not in by_date or exit_date not in by_date:
        raise ValueError("return path requires exact entry and exit session rows")
    included = [by_date[day] for day in sorted(by_date) if entry_date <= day <= exit_date]
    if not included or included[0]["date"] != entry_date or included[-1]["date"] != exit_date:
        raise ValueError("return path endpoint rows are incomplete")
    entry_price = float(by_date[entry_date]["open"])
    if not math.isfinite(entry_price) or entry_price <= 0:
        raise ValueError("entry open must be a positive finite price")
    shares, dividends = 1.0, 0.0
    for row in included[1:]:
        split_text = row.get("split") or ""
        if split_text:
            match = re.fullmatch(r"(\d+):(\d+)", split_text)
            if not match:
                raise ValueError("return path contains an unsupported split ratio")
            old_shares, new_shares = map(int, match.groups())
            if old_shares <= 0 or new_shares <= 0:
                raise ValueError("return path contains a nonpositive split ratio")
            shares *= new_shares / old_shares
        raw_dividend = row.get("dividend")
        dividend = 0.0 if raw_dividend in (None, "") else float(raw_dividend)
        if not math.isfinite(dividend) or dividend < 0:
            raise ValueError("return path contains an invalid cash dividend")
        dividends += dividend * shares
    exit_price = float(by_date[exit_date]["close"])
    if not math.isfinite(exit_price) or exit_price <= 0:
        raise ValueError("exit close must be a positive finite price")
    exit_value = exit_price * shares
    return {"entryPrice": entry_price, "sharesAtExit": shares, "exitValuePerEntryShare": exit_value,
            "cashDividendsPerEntryShare": dividends, "grossReturn": (exit_value + dividends) / entry_price - 1}


def _pinned_file(root: Path, relative: str) -> Path:
    path = root / relative
    current = root
    for part in Path(relative).parts:
        current = current / part
        if current.is_symlink():
            raise ValueError("quarantine paths must not traverse symlinks")
    if not path.is_file():
        raise ValueError(f"quarantined file is missing: {relative}")
    return path


def _capture_file(root: Path, capture: dict[str, Any], field: str) -> Path:
    expected = CAPTURE_PATHS[field]
    if capture.get(field) != expected:
        raise ValueError(f"capture {field} must match the pinned quarantine-relative path")
    return _pinned_file(root, expected)


def audit_capture(capture_path: Path, project_root: Path | None = None) -> dict[str, Any]:
    root = (project_root or Path(__file__).resolve().parents[1]).resolve()
    if capture_path.is_symlink():
        raise ValueError("capture metadata must not be a symlink")
    expected_capture = _pinned_file(root, PROJECT_CAPTURE)
    if capture_path.resolve() != expected_capture.resolve():
        raise ValueError("capture metadata path must match the pinned quarantine location")
    capture_path = expected_capture
    capture = json.loads(capture_path.read_text(encoding="utf-8"))
    if capture.get("schema") != "quarantined-market-data-sample-v1" or capture.get("provider") != "HistoricalData.net":
        raise ValueError("capture metadata does not identify the quarantined HistoricalData.net sample")
    if capture.get("sourceUrl") != "https://historicaldata.net/file/stocks_sample_2022H2.zip" or capture.get("sampleDocs") != "https://historicaldata.net/samples.html" or capture.get("licenseEvidence") != "https://historicaldata.net/terms.html#license":
        raise ValueError("capture source and license-evidence references do not match the audited sample")
    if capture.get("scope") != EXPECTED_CAPTURE_SCOPE:
        raise ValueError("capture scope does not match the audited sample or training quarantine")
    archive_path = _capture_file(root, capture, "archivePath")
    raw = archive_path.read_bytes()
    if len(raw) != capture.get("archiveBytes") or sha256(raw) != capture.get("archiveSha256"):
        raise ValueError("captured ZIP byte count or SHA-256 mismatch")
    members = safe_zip_members(raw)
    if "manifest.json" not in members:
        raise ValueError("ZIP has no provider manifest")
    manifest = json.loads(members["manifest.json"])
    manifest_path = _capture_file(root, capture, "providerManifestPath")
    if sha256(manifest_path.read_bytes()) != capture.get("providerManifestSha256"):
        raise ValueError("captured provider manifest file or SHA-256 mismatch")
    if members["manifest.json"] != manifest_path.read_bytes():
        raise ValueError("embedded and captured provider manifests differ")
    listed = manifest.get("files")
    if not isinstance(listed, list) or len(listed) != 8:
        raise ValueError("provider manifest file list is invalid")
    names = [item.get("name") for item in listed if isinstance(item, dict)]
    required_data_names = {"day_by_symbol/TSLA_day.csv", "day_by_symbol/KO_day.csv", "day_by_symbol/SPY_day.csv", "day_by_symbol/TWTR_day_delisted_2022-10-31.csv", "minute_by_symbol/TSLA_minute.csv", "minute_by_symbol/KO_minute.csv", "minute_by_symbol/SPY_minute.csv", "minute_by_symbol/TWTR_minute_delisted_2022-10-31.csv"}
    if len(names) != 8 or len(set(names)) != 8 or set(names) != required_data_names:
        raise ValueError("provider manifest has missing or duplicate file names")
    if any(set(item) != {"name", "bytes", "sha256"} or not isinstance(item["bytes"], int) or isinstance(item["bytes"], bool) or item["bytes"] <= 0 or not isinstance(item["sha256"], str) or not re.fullmatch(r"[a-f0-9]{64}", item["sha256"]) for item in listed):
        raise ValueError("provider manifest contains invalid file-entry fields")
    expected_names = EXPECTED_ZIP_SUPPORT | {item["name"] for item in listed}
    if set(members) != expected_names:
        raise ValueError("ZIP members differ from the provider manifest and expected support files")
    by_name = {item["name"]: item for item in listed}
    for name, item in by_name.items():
        content = members.get(name)
        if content is None or len(content) != item.get("bytes") or sha256(content) != item.get("sha256"):
            raise ValueError(f"{name}: provider-manifest byte count or SHA-256 mismatch")
    license_path = _capture_file(root, capture, "bundledLicensePath")
    if sha256(license_path.read_bytes()) != capture.get("sampleLicenseSha256"):
        raise ValueError("captured license file or SHA-256 mismatch")
    if members.get("LICENSE.txt") != license_path.read_bytes():
        raise ValueError("embedded and captured sample licenses differ")
    verifier_path = _capture_file(root, capture, "providerVerifierPath")
    if sha256(verifier_path.read_bytes()) != capture.get("providerVerifierSha256"):
        raise ValueError("captured provider verifier file or SHA-256 mismatch")
    if members.get("verify.py") != verifier_path.read_bytes():
        raise ValueError("embedded and captured provider verifiers differ")
    daily = []
    for name, (symbol, expected_rows, start, end) in EXPECTED_DAILY.items():
        item = by_name.get(name)
        if not item:
            raise ValueError(f"provider manifest omits expected daily file {name}")
        content = members[name]
        report = parse_daily_csv(content, symbol)
        if (report["rows"], report["firstDate"], report["lastDate"]) != (expected_rows, start, end):
            raise ValueError(f"{name}: row count or sample date window differs from documented sample")
        daily.append(report)
    action_summary = {
        "TSLA_split": next((event for report in daily for event in report["splitEvents"] if report["symbol"] == "TSLA"), None),
        "KO_dividendDates": [event["date"] for report in daily if report["symbol"] == "KO" for event in report["dividendEvents"]],
        "SPY_distributionDates": [event["date"] for report in daily if report["symbol"] == "SPY" for event in report["dividendEvents"]],
    }
    if action_summary["TSLA_split"] != {"date": "2022-08-25", "providerRatio": "1:3", "newSharesPerOldShare": 3.0}:
        raise ValueError("TSLA split event differs from the documented 3-for-1 action")
    if action_summary["KO_dividendDates"] != ["2022-09-15", "2022-11-30"]:
        raise ValueError("KO sample dividend dates differ from the documented sample")
    if action_summary["SPY_distributionDates"] != ["2022-09-16", "2022-12-16"]:
        raise ValueError("SPY sample distribution dates differ from the documented sample")
    return {
        "status": "HISTORICALDATA_SAMPLE_DAILY_PARSER_AUDIT_PASSED",
        "provider": "HistoricalData.net",
        "archiveSha256": sha256(raw),
        "captureMetadataSha256": sha256(capture_path.read_bytes()),
        "providerManifestSha256": sha256(members["manifest.json"]),
        "auditScriptSha256": sha256(Path(__file__).read_bytes()),
        "dailyFiles": daily,
        "dailyRows": sum(item["rows"] for item in daily),
        "actionSummary": action_summary,
        "twtrLastTradingDate": "2022-10-27",
        "twtrFilenameDelistingDate": "2022-10-31",
        "terminalPayoffObserved": False,
        "pointInTimeUniverseObserved": False,
        "pointInTimeFundamentalsObserved": False,
        "trainingEligible": False,
        "scope": "Local daily-CSV parser and relative adjusted-close action-boundary checks only. Prices and adjusted fields are used transiently and are not exported. The sample contains adjustment data that may include actions after its sample window; it does not establish complete action history, permanent security identity, PIT universe/features, independent price accuracy, delisting proceeds, or archive-wide rights.",
    }


def audit_retained_ko_source_binding(capture_path: Path, project_root: Path | None = None) -> dict[str, Any]:
    """Bind actual retained KO dividend rows to their exact captured CSV bytes.

    The rows and prices stay in memory. The returned report contains only
    aggregate hashes/counts and explicitly does not establish authenticity,
    rights for training, or training eligibility.
    """
    root = (project_root or Path(__file__).resolve().parents[1]).resolve()
    capture_path = Path(capture_path)
    audit = audit_capture(capture_path, root)
    capture = json.loads(capture_path.read_text(encoding="utf-8"))
    archive_path = _capture_file(root, capture, "archivePath")
    archive_bytes = archive_path.read_bytes()
    members = safe_zip_members(archive_bytes)
    provider_manifest_bytes = members.get("manifest.json")
    if provider_manifest_bytes is None or sha256(provider_manifest_bytes) != audit["providerManifestSha256"]:
        raise ValueError("retained provider manifest differs from the verified capture")
    provider_manifest = json.loads(provider_manifest_bytes)
    entries = [item for item in provider_manifest.get("files", []) if item.get("name") == "day_by_symbol/KO_day.csv"]
    if len(entries) != 1:
        raise ValueError("provider manifest must contain exactly one KO daily file")
    entry = entries[0]
    source_bytes = members.get(entry["name"])
    if source_bytes is None or len(source_bytes) != entry["bytes"] or sha256(source_bytes) != entry["sha256"]:
        raise ValueError("KO source bytes differ from the retained provider manifest")

    text = source_bytes.decode("ascii")
    lines = text.splitlines(keepends=True)
    rows = list(csv.DictReader(io.StringIO(text, newline=""), strict=True))
    if len(lines) != len(rows) + 1:
        raise ValueError("KO source CSV does not have exactly one physical line per record")
    selected = []
    for index, row in enumerate(rows, start=2):
        if row.get("dividend") not in (None, "") and float(row["dividend"]) > 0:
            raw_line = lines[index - 1].encode("ascii")
            selected.append({
                "rowNumber": index,
                "rawRowSha256": sha256(raw_line),
                "date": row["date"],
                "fields": {key: row[key] for key in ("close", "dividend", "dividend_type")},
            })
    if len(selected) != 2:
        raise ValueError("retained KO source must contain exactly two sample dividend rows")

    verified = bind_daily_csv_source_rows(
        source_bytes,
        expected_file_sha256=entry["sha256"],
        bindings=selected,
        symbol="KO",
    )
    projection = [{"date": item["date"], **item["fields"]} for item in verified]
    tampered = [dict(item) for item in selected]
    tampered[0] = {**tampered[0], "fields": {**tampered[0]["fields"], "close": "__tampered_projection__"}}
    try:
        bind_daily_csv_source_rows(
            source_bytes,
            expected_file_sha256=entry["sha256"],
            bindings=tampered,
            symbol="KO",
        )
    except ValueError as error:
        if "bound raw field values" not in str(error):
            raise
    else:
        raise ValueError("modified KO panel projection unexpectedly matched the retained CSV")

    projection_digest = sha256(json.dumps(projection, sort_keys=True, separators=(",", ":")).encode("utf-8"))
    return {
        "schema": "historicaldata-ko-source-binding-audit-v1",
        "status": "VERIFIED_INTEGRITY_ONLY",
        "integrity": "VERIFIED_AGAINST_RETAINED_CAPTURE_HASH_CHAIN",
        "authenticity": "NOT_ESTABLISHED",
        "rights": "NOT_ASSESSED",
        "trainingEligible": False,
        "trustAnchorBasis": "EXISTING_CAPTURE_AND_PROVIDER_MANIFEST_HASHES; NO_EXTERNAL_SIGNATURE",
        "provider": "HistoricalData.net sample; evaluation scope only",
        "captureArchiveSha256": audit["archiveSha256"],
        "captureMetadataSha256": audit["captureMetadataSha256"],
        "providerManifestSha256": audit["providerManifestSha256"],
        "sourceFileSha256": entry["sha256"],
        "projectionSha256": projection_digest,
        "boundRows": len(verified),
        "dividendRows": len(selected),
        "modifiedProjectionRejected": True,
        "persistedPriceRows": 0,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("capture", type=Path, help="path to local capture.json")
    parser.add_argument("--output", type=Path, required=True, help="aggregate-only JSON output path")
    args = parser.parse_args()
    report = audit_capture(args.capture)
    serialized = json.dumps(report, indent=2, sort_keys=True, allow_nan=False) + "\n"
    if args.output.exists() and args.output.read_text(encoding="utf-8") != serialized:
        raise FileExistsError(f"Refusing to overwrite differing audit output: {args.output}")
    if not args.output.exists():
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(serialized, encoding="utf-8")
        args.output.chmod(0o600)
    print(json.dumps({"status": report["status"], "dailyFiles": len(report["dailyFiles"]), "dailyRows": report["dailyRows"], "trainingEligible": False, "output": str(args.output)}))


if __name__ == "__main__":
    main()
