#!/usr/bin/env python3
"""Integrity and schema audit for the quarantined Kaggle 2017 U.S. bars.

This verifies the locally retained Kaggle v3 archive and a duplicate-copy
layout, then emits aggregates only. It does not assert historical identity,
membership, realized delisting returns, or model-training rights.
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

EXPECTED_HEADERS = ["Date", "Open", "High", "Low", "Close", "Volume", "OpenInt"]
MAX_ARCHIVE_BYTES = 1_000_000_000
MAX_MEMBER_BYTES = 1_000_000
MAX_TOTAL_BYTES = 2_000_000_000
MAX_ENTRIES = 18_000
MAX_COMPRESSION_RATIO = 100


def sha256(raw: bytes) -> str:
    return hashlib.sha256(raw).hexdigest()


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _safe_name(name: str, *, is_dir: bool = False) -> bool:
    parts = name.rstrip("/").split("/") if is_dir else name.split("/")
    return (bool(name) and not name.startswith("/") and "\\" not in name
            and all(part not in ("", ".", "..") for part in parts))


def _number(value: str, symbol: str, row: int, field: str) -> float:
    try:
        result = float(value)
    except (TypeError, ValueError) as error:
        raise ValueError(f"{symbol} row {row}: {field} is not numeric") from error
    if not math.isfinite(result):
        raise ValueError(f"{symbol} row {row}: {field} is not finite")
    return result


def validate_series(raw: bytes, symbol: str) -> dict[str, Any]:
    if not raw:
        return {"rawRows": 0, "rows": 0, "noTradeZeroPriceRows": 0,
                "invalidNonpositivePriceRows": 0, "invalidOhlcRows": 0,
                "zeroVolumePositivePriceRows": 0, "firstDate": None, "lastDate": None,
                "calendarMonths": 0}
    try:
        text = raw.decode("ascii")
    except UnicodeDecodeError as error:
        raise ValueError(f"{symbol}: series is not ASCII") from error
    reader = csv.reader(io.StringIO(text, newline=""), strict=True)
    try:
        header = next(reader)
    except (StopIteration, csv.Error) as error:
        raise ValueError(f"{symbol}: missing or malformed CSV header") from error
    if header != EXPECTED_HEADERS:
        raise ValueError(f"{symbol}: schema differs from expected seven-column format")
    count, raw_rows, no_trade_rows, invalid_price_rows, invalid_ohlc_rows, zero_volume_rows = 0, 0, 0, 0, 0, 0
    first, last, previous = None, None, None
    for row_number, row in enumerate(reader, start=2):
        raw_rows += 1
        if len(row) != len(EXPECTED_HEADERS):
            raise ValueError(f"{symbol} row {row_number}: incorrect field count")
        day = row[0]
        try:
            parsed = date.fromisoformat(day)
        except ValueError as error:
            raise ValueError(f"{symbol} row {row_number}: invalid date") from error
        if parsed.isoformat() != day or (previous is not None and day <= previous):
            raise ValueError(f"{symbol} row {row_number}: dates are not canonical, unique, increasing")
        opened, high, low, close, volume, open_int = (
            _number(row[index], symbol, row_number, EXPECTED_HEADERS[index])
            for index in range(1, 7)
        )
        if volume < 0 or not volume.is_integer() or open_int < 0:
            raise ValueError(f"{symbol} row {row_number}: nonpositive price or invalid volume/open interest")
        if min(opened, high, low, close) <= 0:
            if volume == 0 and high > 0 and close > 0:
                no_trade_rows += 1
                previous = day
                continue
            invalid_price_rows += 1
            previous = day
            continue
        if volume == 0:
            zero_volume_rows += 1
        if high < max(opened, close, low) or low > min(opened, close, high):
            invalid_ohlc_rows += 1
            previous = day
            continue
        count += 1
        first = first or day
        last = previous = day
    if count == 0:
        return {"rawRows": raw_rows, "rows": 0, "noTradeZeroPriceRows": no_trade_rows,
                "invalidNonpositivePriceRows": invalid_price_rows, "invalidOhlcRows": invalid_ohlc_rows,
                "zeroVolumePositivePriceRows": zero_volume_rows, "firstDate": None, "lastDate": None,
                "calendarMonths": 0}
    first_month = int(first[:4]) * 12 + int(first[5:7])
    last_month = int(last[:4]) * 12 + int(last[5:7])
    return {"rawRows": raw_rows, "rows": count, "noTradeZeroPriceRows": no_trade_rows,
            "invalidNonpositivePriceRows": invalid_price_rows, "invalidOhlcRows": invalid_ohlc_rows,
            "zeroVolumePositivePriceRows": zero_volume_rows,
            "firstDate": first, "lastDate": last, "calendarMonths": last_month - first_month + 1}


def audit_archive(*, archive_path: str, metadata_path: str, capture_path: str) -> dict[str, Any]:
    archive_file, metadata_file, capture_file = map(Path, (archive_path, metadata_path, capture_path))
    capture = json.loads(capture_file.read_text(encoding="utf-8"))
    capture_hash = sha256_file(capture_file)
    metadata_bytes = metadata_file.read_bytes()
    archive_bytes = archive_file.stat().st_size
    if archive_bytes > MAX_ARCHIVE_BYTES:
        raise ValueError("archive exceeds local audit size limit")
    archive_hash, metadata_hash = sha256_file(archive_file), sha256(metadata_bytes)
    if archive_hash != capture.get("archiveSha256") or archive_bytes != capture.get("archiveBytes"):
        raise ValueError("archive bytes or size differ from the capture record")
    if metadata_hash != capture.get("metadataSha256"):
        raise ValueError("Kaggle metadata bytes differ from the capture record")
    metadata = json.loads(metadata_bytes)
    if (metadata.get("ownerRefNullable") != "borismarjanovic"
            or metadata.get("currentVersionNumberNullable") != 3
            or metadata.get("licenseNameNullable") != "CC0: Public Domain"
            or metadata.get("totalBytesNullable") != capture.get("metadataUncompressedBytes")):
        raise ValueError("Kaggle API metadata owner, version, license, or size does not match the capture")
    if capture.get("trainingEligible") is not False:
        raise ValueError("dataset must remain explicitly quarantined from training")

    try:
        archive = zipfile.ZipFile(archive_file)
    except (zipfile.BadZipFile, OSError) as error:
        raise ValueError("captured archive is not a valid ZIP") from error
    series: dict[tuple[str, str], dict[str, Any]] = {}
    hashes: dict[str, str] = {}
    duplicate_hashes: dict[str, str] = {}
    total_uncompressed, entries = 0, 0
    primary_uncompressed = 0
    with archive:
        infos = archive.infolist()
        if len(infos) > MAX_ENTRIES:
            raise ValueError("archive contains too many entries")
        names = [info.filename for info in infos]
        if len(names) != len(set(names)):
            raise ValueError("archive contains duplicate member paths")
        member_names = set(names)
        for info in infos:
            name = info.filename
            mode = info.external_attr >> 16
            if not _safe_name(name, is_dir=info.is_dir()) or stat.S_ISLNK(mode):
                raise ValueError("archive contains an unsafe path or symbolic link")
            if info.is_dir():
                continue
            if info.file_size > MAX_MEMBER_BYTES:
                raise ValueError(f"archive member exceeds size limit: {name}")
            if info.file_size and (info.compress_size == 0 or info.file_size / info.compress_size > MAX_COMPRESSION_RATIO):
                raise ValueError(f"archive member exceeds compression-ratio limit: {name}")
            total_uncompressed += info.file_size
            if total_uncompressed > MAX_TOTAL_BYTES:
                raise ValueError("archive exceeds total uncompressed-size limit")
            match = re.fullmatch(r"(Data/)?(Stocks|ETFs)/([a-z0-9._-]+\.us\.txt)", name)
            if not match:
                raise ValueError(f"archive contains an unrecognized file: {name}")
            data = archive.read(info)
            if len(data) != info.file_size:
                raise ValueError(f"archive member size mismatch: {name}")
            category = match.group(2)
            symbol_file = match.group(3)
            symbol = symbol_file.removesuffix(".us.txt")
            copy = "Data" if match.group(1) else "root"
            key = (category, symbol_file)
            if copy == "Data":
                primary_uncompressed += len(data)
                series[key] = validate_series(data, symbol)
                hashes[f"{category}/{symbol_file}"] = sha256(data)
            else:
                primary_name = f"Data/{category}/{symbol_file}"
                if primary_name not in member_names:
                    raise ValueError(f"duplicate root copy lacks a Data/ source: {name}")
                duplicate_hashes[f"{category}/{symbol_file}"] = sha256(data)
            entries += 1

    if hashes.keys() != duplicate_hashes.keys():
        raise ValueError("Data/ series and duplicate root series do not have matching members")
    if any(hashes[name] != digest for name, digest in duplicate_hashes.items()):
        raise ValueError("root duplicate series do not match Data/ source bytes")
    if primary_uncompressed != metadata.get("totalBytesNullable"):
        raise ValueError("unique Data/ series byte total differs from Kaggle metadata size")

    categories = {}
    all_rows = 0
    no_trade_rows = 0
    invalid_price_rows = 0
    invalid_ohlc_rows = 0
    raw_rows = 0
    zero_volume_rows = 0
    for category in ("Stocks", "ETFs"):
        records = [value for (group, _), value in series.items() if group == category]
        if not records:
            raise ValueError(f"archive has no {category} series")
        rows = sum(item["rows"] for item in records)
        all_rows += rows
        raw_rows += sum(item["rawRows"] for item in records)
        no_trade_rows += sum(item["noTradeZeroPriceRows"] for item in records)
        invalid_price_rows += sum(item["invalidNonpositivePriceRows"] for item in records)
        invalid_ohlc_rows += sum(item["invalidOhlcRows"] for item in records)
        zero_volume_rows += sum(item["zeroVolumePositivePriceRows"] for item in records)
        categories[category] = {
            "series": len(records),
            "rows": rows,
            "seriesWithNoValidPriceRows": sum(item["rows"] == 0 for item in records),
            "firstDate": min((item["firstDate"] for item in records if item["firstDate"]), default=None),
            "lastDate": max((item["lastDate"] for item in records if item["lastDate"]), default=None),
            "seriesAtLeast60CalendarMonths": sum(item["calendarMonths"] >= 60 for item in records),
            "seriesAtLeast66CalendarMonths": sum(item["calendarMonths"] >= 66 for item in records),
        }
    expected_count = capture.get("uniqueSeries")
    if len(series) != expected_count or entries != expected_count * 2:
        raise ValueError("unique series or duplicate archive-entry counts differ from capture")
    return {
        "status": "QUARANTINED_PRICE_ARCHIVE_INTEGRITY_AUDIT_PASSED_NOT_TRAINING_DATA",
        "trainingEligible": False,
        "rightsReview": "review_required_before_training_or_redistribution",
        "archive": {"path": str(archive_file), "bytes": archive_bytes, "sha256": archive_hash,
                    "zipEntries": len(infos), "seriesEntriesRead": entries, "uncompressedSeriesBytes": total_uncompressed},
        "metadata": {"path": str(metadata_file), "bytes": len(metadata_bytes), "sha256": metadata_hash,
                     "owner": metadata.get("ownerNameNullable"), "version": metadata.get("currentVersionNumberNullable"),
                     "licenseClaim": metadata.get("licenseNameNullable"), "declaredBytes": metadata.get("totalBytesNullable")},
        "capture": {"path": str(capture_file), "sha256": capture_hash},
        "auditor": {"path": str(Path(__file__).resolve()), "sha256": sha256_file(Path(__file__).resolve())},
        "counts": {"uniqueSeries": len(series), "rawRows": raw_rows, "validPriceObservations": all_rows,
                   "zeroPriceNoTradeRows": no_trade_rows, "zeroVolumePositivePriceRows": zero_volume_rows,
                   "invalidNonpositivePriceRows": invalid_price_rows, "invalidOhlcRows": invalid_ohlc_rows,
                   "categories": categories},
        "method": {"headers": EXPECTED_HEADERS, "orderedUniqueDates": True, "ohlcAndVolumeValidated": True,
                   "duplicateCopiesByteIdentical": True, "rawPricesIncluded": False,
                   "permanentSecurityIdentity": False, "historicalMembership": False,
                   "corporateActionLedger": False, "terminalProceeds": False,
                   "rightsAuthenticityVerified": False},
        "limitations": [
            "Kaggle declares CC0 and its uploader says the data may be used freely, but the underlying market-data source and the uploader's authority to license it are not identified in the captured metadata.",
            "The series are ticker-keyed and contain no permanent security IDs or historical point-in-time listing universe.",
            "All OHLCV values are described as dividend/split adjusted; the archive has no separate action ledger or adjustment factors, so raw execution prices and actual delisting proceeds cannot be reconstructed.",
            "The archive ends in November 2017 and cannot provide current-market validation.",
            "Zero-volume rows with valid positive OHLC are counted for QA but are not evidence that a historical entry or exit was executable.",
        ],
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--archive", required=True)
    parser.add_argument("--metadata", required=True)
    parser.add_argument("--capture", required=True)
    parser.add_argument("--output", required=True)
    args = parser.parse_args()
    report = audit_archive(archive_path=args.archive, metadata_path=args.metadata, capture_path=args.capture)
    output = Path(args.output)
    if output.exists():
        raise FileExistsError(f"refusing to overwrite audit output: {output}")
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(report, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    print(json.dumps(report, indent=2, sort_keys=True))


if __name__ == "__main__":
    main()
