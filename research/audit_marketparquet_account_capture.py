#!/usr/bin/env python3
"""Independently replay a private, bounded MarketParquet account capture.

This checks the local artifact, schema, row keys and basic OHLCV values. It
cannot establish provider accuracy, source rights, total returns, historical
identity, terminal proceeds or eligibility for the production learner.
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
MAX_FILES = 260
MAX_FILE_BYTES = 5 * 1024 * 1024
MAX_CAPTURE_BYTES = 200 * 1024 * 1024
MAX_MANIFEST_BYTES = 8 * 1024 * 1024
EXPECTED_RIGHTS_STATUS = "CONFIRMED_BY_PINNED_PROVIDER_WRITTEN_SCOPE_REVIEW"
EXPECTED_RIGHTS_SOURCE = "MarketParquet free-account stock_daily"


def _validate_rights_assertion(rights: Any, snapshot_root: Path) -> None:
    """Validate capture-time rights evidence metadata, not the legal conclusion.

    The audit can check that a reviewed assertion and pinned evidence reference
    are present and well-formed. It cannot establish that the provider made the
    statement, that the license grants the stated rights, or that the review is
    legally correct.
    """
    if not isinstance(rights, dict) or rights.get("status") != EXPECTED_RIGHTS_STATUS:
        raise ValueError("Capture lacks the required pinned provider written-scope review status")
    if rights.get("providerWrittenConfirmation") is not True:
        raise ValueError("Capture does not record a provider-written confirmation assertion")
    permissions = rights.get("permissions")
    if not isinstance(permissions, dict) or any(permissions.get(key) is not True for key in (
        "localModelTraining", "persistentLocalStorage", "retentionOfDerivedWeights",
    )) or permissions.get("rawRedistribution") is not False:
        raise ValueError("Capture rights assertion does not match the required local-only scope")
    if rights.get("source") != EXPECTED_RIGHTS_SOURCE:
        raise ValueError("Capture rights assertion is not bound to the MarketParquet free-account source")
    if not isinstance(rights.get("scope"), str) or not rights["scope"].strip():
        raise ValueError("Capture rights assertion has no reviewed scope")
    if not isinstance(rights.get("reviewer"), str) or not rights["reviewer"].strip():
        raise ValueError("Capture rights assertion has no reviewer")
    if not isinstance(rights.get("license"), str) or not rights["license"].strip():
        raise ValueError("Capture rights assertion has no identified license")
    if not _real_utc_timestamp(rights.get("reviewedAt")):
        raise ValueError("Capture rights review time must be a real UTC ISO instant")
    evidence = rights.get("licenseEvidence")
    if not isinstance(evidence, dict):
        raise ValueError("Capture rights assertion has no pinned license evidence")
    if evidence.get("url") != "https://marketparquet.com/license":
        raise ValueError("Capture rights evidence does not point to the reviewed provider license")
    snapshot_ref = evidence.get("snapshotRef")
    if (not isinstance(snapshot_ref, str) or not snapshot_ref
            or snapshot_ref.startswith("/") or "\\" in snapshot_ref
            or any(part in ("", ".", "..") for part in snapshot_ref.split("/"))):
        raise ValueError("Capture rights evidence has an unsafe snapshot reference")
    if not isinstance(evidence.get("snapshotSha256"), str) or not re.fullmatch(r"[a-fA-F0-9]{64}", evidence["snapshotSha256"]):
        raise ValueError("Capture rights evidence has an invalid snapshot SHA-256")
    if not _real_utc_timestamp(evidence.get("capturedAt")):
        raise ValueError("Capture rights snapshot time must be a real UTC ISO instant")
    if datetime.strptime(evidence["capturedAt"], "%Y-%m-%dT%H:%M:%S.%fZ") > datetime.strptime(rights["reviewedAt"], "%Y-%m-%dT%H:%M:%S.%fZ"):
        raise ValueError("Capture rights review predates the pinned license snapshot")
    provider_evidence = rights.get("providerConfirmationEvidence")
    if not isinstance(provider_evidence, dict) or not isinstance(provider_evidence.get("source"), str) or not provider_evidence["source"].strip():
        raise ValueError("Capture lacks a separately pinned provider-written confirmation artifact")
    if not snapshot_root.exists() or snapshot_root.is_symlink() or not snapshot_root.is_dir():
        raise ValueError("Rights snapshot root must be an existing directory, not a symlink")
    snapshot_root = snapshot_root.resolve()

    def verify_snapshot(snapshot: Any, *, label: str) -> None:
        if not isinstance(snapshot, dict):
            raise ValueError(f"{label} evidence is missing")
        reference = snapshot.get("snapshotRef")
        expected_hash = snapshot.get("snapshotSha256")
        if (not isinstance(reference, str) or not reference or reference.startswith("/")
                or "\\" in reference or any(part in ("", ".", "..") for part in reference.split("/"))):
            raise ValueError(f"{label} evidence has an unsafe snapshot reference")
        if not isinstance(expected_hash, str) or not re.fullmatch(r"[a-fA-F0-9]{64}", expected_hash):
            raise ValueError(f"{label} evidence has an invalid snapshot SHA-256")
        snapshot_path = snapshot_root.joinpath(*reference.split("/"))
        try:
            current = snapshot_root
            for segment in reference.split("/"):
                current = current / segment
                if current.is_symlink():
                    raise ValueError("snapshot path must not contain symlinks")
            resolved_snapshot = snapshot_path.resolve(strict=True)
            resolved_snapshot.relative_to(snapshot_root)
            snapshot_info = snapshot_path.stat()
            if not snapshot_path.is_file() or snapshot_info.st_size > 10 * 1024 * 1024:
                raise ValueError("snapshot must be a regular file no larger than 10 MiB")
            if stat.S_IMODE(snapshot_info.st_mode) & 0o077:
                raise ValueError("snapshot is not private (expected mode 0600)")
            snapshot_bytes = snapshot_path.read_bytes()
        except (OSError, RuntimeError) as error:
            raise ValueError(f"Pinned {label} snapshot cannot be safely read: {error}") from error
        if sha256(snapshot_bytes) != expected_hash.lower():
            raise ValueError(f"Pinned {label} snapshot bytes do not match the recorded SHA-256")

    verify_snapshot(evidence, label="license")
    verify_snapshot(provider_evidence, label="provider confirmation")
    if not _real_utc_timestamp(provider_evidence.get("capturedAt")):
        raise ValueError("Provider confirmation capture time must be a real UTC ISO instant")
    if datetime.strptime(provider_evidence["capturedAt"], "%Y-%m-%dT%H:%M:%S.%fZ") > datetime.strptime(rights["reviewedAt"], "%Y-%m-%dT%H:%M:%S.%fZ"):
        raise ValueError("Rights review predates the pinned provider confirmation")


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _real_iso_date(value: Any) -> bool:
    if not isinstance(value, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", value):
        return False
    try:
        return date.fromisoformat(value).isoformat() == value
    except ValueError:
        return False


def _real_utc_timestamp(value: Any) -> bool:
    if not isinstance(value, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z", value):
        return False
    try:
        parsed = datetime.strptime(value, "%Y-%m-%dT%H:%M:%S.%fZ").replace(tzinfo=timezone.utc)
        return parsed.strftime("%Y-%m-%dT%H:%M:%S.%f")[:23] + "Z" == value
    except ValueError:
        return False


def audit_capture(manifest_path: Path, rights_snapshot_root: Path | None = None) -> dict[str, Any]:
    if manifest_path.is_symlink():
        raise ValueError("Capture manifest must not be a symlink")
    manifest_path = manifest_path.resolve()
    manifest_info = manifest_path.stat()
    if not manifest_path.is_file() or manifest_info.st_size <= 0 or manifest_info.st_size > MAX_MANIFEST_BYTES:
        raise ValueError("Capture manifest must be a regular file no larger than 8 MiB")
    if stat.S_IMODE(manifest_info.st_mode) & 0o077:
        raise ValueError("Capture manifest is not private (expected mode 0600)")
    raw_manifest = manifest_path.read_bytes()
    manifest = json.loads(raw_manifest)
    if manifest.get("status") != "CAPTURED_FREE_SAMPLE_QUARANTINED" or manifest.get("provider") != "MarketParquet":
        raise ValueError("Input is not a quarantined MarketParquet account capture")
    if manifest.get("admission", {}).get("trainingEligible") is not False or manifest.get("admission", {}).get("productionEligible") is not False:
        raise ValueError("Account capture must remain training- and production-ineligible")
    if rights_snapshot_root is None:
        rights_snapshot_root = Path(__file__).resolve().parents[1] / ".local-data" / "research" / "source-rights"
    _validate_rights_assertion(manifest.get("rights"), rights_snapshot_root)
    source = manifest.get("source", {})
    if source != {
        "api": "https://marketparquet.com/api/v1/manifest/stock_daily",
        "license": "https://marketparquet.com/license",
        "terms": "https://marketparquet.com/terms",
    }:
        raise ValueError("Account capture source metadata is invalid")
    captured_at = manifest.get("capturedAt")
    if not _real_utc_timestamp(captured_at):
        raise ValueError("Capture timestamp must be a real UTC ISO instant")
    capture_id = captured_at.replace(":", "-").replace(".", "-")
    if manifest.get("captureId") != capture_id or manifest_path.parent.name != capture_id:
        raise ValueError("Capture ID does not match timestamp and containing directory")
    if stat.S_IMODE(manifest_path.parent.stat().st_mode) & 0o077:
        raise ValueError("Capture directory is not private (expected mode 0700)")

    query = manifest.get("query", {})
    start, end = query.get("start"), query.get("end")
    if query.get("assetType") != "stock_daily" or not _real_iso_date(start) or not _real_iso_date(end) or start > end:
        raise ValueError("Capture query window is invalid")
    if (date.fromisoformat(end) - date.fromisoformat(start)).days >= 365:
        raise ValueError("Capture query exceeds the maximum 365-day interval")
    if date.fromisoformat(end) > datetime.strptime(captured_at, "%Y-%m-%dT%H:%M:%S.%fZ").date():
        raise ValueError("Capture query includes future data")

    records = manifest.get("files")
    if not isinstance(records, list) or not 1 <= len(records) <= MAX_FILES or query.get("providerReturnedFiles") != len(records):
        raise ValueError(f"Capture manifest must contain 1 to {MAX_FILES} counted files")
    dates = [record.get("date") if isinstance(record, dict) else None for record in records]
    if any(any(key.casefold() in {"downloadurl", "signedurl", "authorization", "apikey"} for key in record) for record in records if isinstance(record, dict)):
        raise ValueError("Capture manifest contains a credential or signed download URL")
    if any(not _real_iso_date(value) or value < start or value > end for value in dates):
        raise ValueError("Capture file date is invalid or outside the requested window")
    if dates != sorted(dates) or len(set(dates)) != len(dates):
        raise ValueError("Capture file dates must be sorted and unique")

    files_report = []
    all_symbols: set[str] = set()
    total_bytes = 0
    for record in records:
        date_key = record["date"]
        filename = record.get("file")
        if filename != f"{date_key}.parquet" or Path(filename).name != filename:
            raise ValueError(f"{date_key}: file path must be a local date-only Parquet filename")
        file_path = manifest_path.parent / filename
        if file_path.is_symlink() or not file_path.is_file():
            raise ValueError(f"{date_key}: Parquet source is missing or a symlink")
        info = file_path.stat()
        if stat.S_IMODE(info.st_mode) & 0o077:
            raise ValueError(f"{date_key}: Parquet file is not private (expected mode 0600)")
        if info.st_size <= 0 or info.st_size > MAX_FILE_BYTES:
            raise ValueError(f"{date_key}: Parquet file size is invalid")
        total_bytes += info.st_size
        if total_bytes > MAX_CAPTURE_BYTES:
            raise ValueError("Capture exceeds the 200-MiB total size limit")
        raw = file_path.read_bytes()
        digest = sha256(raw)
        if len(raw) != record.get("bytes") or digest != record.get("sha256"):
            raise ValueError(f"{date_key}: byte count or SHA-256 mismatch")
        parquet = pq.ParquetFile(pa.BufferReader(raw))
        schema = parquet.schema_arrow
        if schema.names != list(EXPECTED_SCHEMA):
            raise ValueError(f"{date_key}: Parquet columns differ from the expected stock_daily schema")
        for name, expected in EXPECTED_SCHEMA.items():
            if schema.field(name).type != expected:
                raise ValueError(f"{date_key}: column {name} has type {schema.field(name).type}, expected {expected}")

        counts = {"rows": 0, "validRows": 0, "delistedSuffixRows": 0, "duplicateKeys": 0, "invalidOhlcv": 0, "nullRequired": 0}
        symbols: set[str] = set()
        examples = []
        keys: set[tuple[str, str]] = set()
        for batch in parquet.iter_batches(batch_size=65_536):
            columns = {name: batch.column(batch.schema.get_field_index(name)).to_pylist() for name in EXPECTED_SCHEMA}
            for index, symbol_value in enumerate(columns["symbol"]):
                counts["rows"] += 1
                row_date, asset_type = columns["date"][index], columns["asset_type"][index]
                if symbol_value is None or not str(symbol_value).strip() or row_date is None or asset_type is None:
                    counts["nullRequired"] += 1
                    continue
                symbol = str(symbol_value).strip()
                if row_date.isoformat() != date_key or asset_type != "Stock":
                    raise ValueError(f"{date_key}: row has unexpected date or asset type")
                key = (date_key, symbol)
                if key in keys:
                    counts["duplicateKeys"] += 1
                keys.add(key)
                symbols.add(symbol)
                counts["delistedSuffixRows"] += symbol.endswith("-DELISTED")
                values = [columns[name][index] for name in ("open", "high", "low", "close", "volume")]
                reasons = []
                if any(value is None or not isinstance(value, (int, float)) or not math.isfinite(value) for value in values):
                    reasons.append("missing_or_nonfinite_numeric")
                else:
                    opening, high, low, close, volume = values
                    if min(opening, high, low, close) <= 0: reasons.append("nonpositive_price")
                    if volume < 0: reasons.append("negative_volume")
                    if high < max(opening, close, low): reasons.append("high_below_ohlc")
                    if low > min(opening, close, high): reasons.append("low_above_ohlc")
                if reasons:
                    counts["invalidOhlcv"] += 1
                    if len(examples) < 100:
                        examples.append({"symbol": symbol, "issues": reasons})
                else:
                    counts["validRows"] += 1
        if counts["rows"] == 0:
            raise ValueError(f"{date_key}: Parquet file contains no rows")
        if counts["duplicateKeys"] or counts["nullRequired"]:
            raise ValueError(f"{date_key}: row identity/key integrity checks failed")
        all_symbols.update(symbols)
        files_report.append({"date": date_key, **counts, "uniqueSymbols": len(symbols), "quarantinedOhlcvExamples": examples, "sha256": digest})

    if total_bytes != manifest.get("bytes"):
        raise ValueError("Capture total byte count does not match manifest")
    return {
        "status": "MARKETPARQUET_ACCOUNT_CAPTURE_AUDITED_WITH_QUARANTINE" if sum(item["invalidOhlcv"] for item in files_report) else "MARKETPARQUET_ACCOUNT_CAPTURE_STRUCTURAL_AUDIT_PASSED",
        "provider": "MarketParquet",
        "captureId": capture_id,
        "manifestSha256": sha256(raw_manifest),
        "fileCount": len(files_report),
        "files": files_report,
        "rowCount": sum(item["rows"] for item in files_report),
        "validRows": sum(item["validRows"] for item in files_report),
        "quarantinedOhlcvRows": sum(item["invalidOhlcv"] for item in files_report),
        "uniqueSymbolsAcrossCapture": len(all_symbols),
        "delistedSuffixRows": sum(item["delistedSuffixRows"] for item in files_report),
        "trainingEligible": False,
        "scope": "Local Parquet/manifest integrity and basic OHLCV audit only. Rights fields are human-reviewed assertions with pinned-byte references; this audit does not authenticate the provider statement or interpret the license. Vendor accuracy, permanent identity, PIT listing history, corporate actions, cash dividends, terminal proceeds and main-model eligibility remain unresolved.",
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifest", type=Path)
    parser.add_argument("--rights-snapshot-root", type=Path, default=Path(__file__).resolve().parents[1] / ".local-data" / "research" / "source-rights")
    args = parser.parse_args()
    report = audit_capture(args.manifest, args.rights_snapshot_root)
    output_path = args.manifest.with_name("account-structural-audit.json")
    serialized = json.dumps(report, indent=2, sort_keys=True, allow_nan=False) + "\n"
    if output_path.exists() and output_path.read_text(encoding="utf-8") != serialized:
        raise FileExistsError(f"Refusing to overwrite differing audit output: {output_path}")
    if not output_path.exists():
        output_path.write_text(serialized, encoding="utf-8")
        output_path.chmod(0o600)
    print(json.dumps({"status": report["status"], "output": str(output_path), "files": report["fileCount"], "rows": report["rowCount"], "validRows": report["validRows"], "trainingEligible": False}, indent=2))


if __name__ == "__main__":
    main()
