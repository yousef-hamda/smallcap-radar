#!/usr/bin/env python3
"""Bind documented KO dividend rows to the quarantined source CSV bytes.

This is a source-integrity pilot for the evaluation-only sample. It does not
create training data or establish permanent security identity, complete
actions, provider authenticity, delisting proceeds, or ML rights.
"""
from __future__ import annotations

import argparse
import csv
import hashlib
import json
from pathlib import Path

from audit_historicaldata_sample import PROJECT_CAPTURE, audit_capture, bind_daily_csv_source_rows

EXPECTED_EVENTS = {"2022-09-15": ("0.44", "CD"), "2022-11-30": ("0.44", "CD")}
SOURCE_RELATIVE_PATH = "day_by_symbol/KO_day.csv"


def build_report(project_root: Path) -> dict:
    capture_path = project_root / PROJECT_CAPTURE
    capture_audit = audit_capture(capture_path, project_root)
    if capture_audit.get("status") != "HISTORICALDATA_SAMPLE_DAILY_PARSER_AUDIT_PASSED":
        raise ValueError("full quarantined sample audit must pass before binding source rows")
    capture = json.loads(capture_path.read_text(encoding="utf-8"))
    manifest_path = project_root / capture["providerManifestPath"]
    manifest_bytes = manifest_path.read_bytes()
    manifest = json.loads(manifest_bytes)
    entry = next((item for item in manifest["files"] if item.get("name") == SOURCE_RELATIVE_PATH), None)
    if not isinstance(entry, dict):
        raise ValueError("pinned provider manifest omits the KO daily CSV")
    source_path = project_root / capture["providerManifestPath"].replace("/manifest.json", "/") / SOURCE_RELATIVE_PATH
    source = source_path.read_bytes()
    text = source.decode("ascii")
    lines = text.splitlines(keepends=True)
    rows = list(csv.DictReader(text.splitlines()))
    bindings = []
    for row_number, row in enumerate(rows, start=2):
        expected = EXPECTED_EVENTS.get(row.get("date"))
        if expected is None:
            continue
        if (row.get("dividend"), row.get("dividend_type")) != expected:
            raise ValueError("KO dividend row differs from pinned sample expectations")
        bindings.append({
            "rowNumber": row_number,
            "rawRowSha256": hashlib.sha256(lines[row_number - 1].encode("ascii")).hexdigest(),
            "date": row["date"],
            "fields": {"date": row["date"], "dividend": expected[0], "dividend_type": expected[1]},
        })
    if {item["date"] for item in bindings} != set(EXPECTED_EVENTS):
        raise ValueError("KO source CSV is missing one or more pinned dividend rows")
    verified = bind_daily_csv_source_rows(source, expected_file_sha256=entry["sha256"], bindings=bindings, symbol="KO")
    return {
        "schemaVersion": "quarantined-csv-source-row-binding-v1",
        "status": "QUARANTINED_RAW_ROW_BINDING_INTEGRITY_PASSED",
        "provider": "HistoricalData.net",
        "captureAuditStatus": capture_audit["status"],
        "archiveSha256": capture_audit["archiveSha256"],
        "providerManifestSha256": capture_audit["providerManifestSha256"],
        "sourceFile": SOURCE_RELATIVE_PATH,
        "sourceFileSha256": entry["sha256"],
        "verifiedRows": [{"date": item["date"], "rowNumber": item["rowNumber"], "rawRowSha256": item["rawRowSha256"]} for item in verified],
        "authenticity": "NOT_ESTABLISHED",
        "rightsStatus": "EVALUATION_ONLY_NOT_TRAINING",
        "trainingEligible": False,
        "scope": "Exact CSV file and selected raw-row integrity only; not an Opportunity training row.",
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True, help="new local JSON report path; existing files are never overwritten")
    args = parser.parse_args()
    project_root = Path(__file__).resolve().parents[1]
    report = build_report(project_root)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with args.output.open("x", encoding="utf-8") as stream:
        json.dump(report, stream, indent=2, sort_keys=True)
        stream.write("\n")
    print(json.dumps({"status": report["status"], "verifiedRows": len(report["verifiedRows"]), "trainingEligible": report["trainingEligible"], "output": str(args.output)}, sort_keys=True))


if __name__ == "__main__":
    main()
