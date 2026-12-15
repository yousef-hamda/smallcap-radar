#!/usr/bin/env python3
"""Convert SEC Financial Statement Data Set ZIPs to accession-level PIT JSONL.

This is an offline converter. It performs no network requests. Each source NUM
fact is preserved as filed and joined to the SUB accession metadata, rather
than replacing prior facts with a later restatement.
"""
from __future__ import annotations

import argparse
import csv
import gzip
import hashlib
import io
import json
import os
import re
import tempfile
import zipfile
from collections import Counter
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation
from pathlib import Path

QUARTER_FILE = re.compile(r"^(20\d{2})q([1-4])\.zip$", re.IGNORECASE)
ACCESSION = re.compile(r"^\d{10}-\d{2}-\d{6}$")
SUB_REQUIRED = {"adsh", "cik", "form", "period", "filed", "accepted", "prevrpt"}
NUM_REQUIRED = {"adsh", "tag", "version", "ddate", "qtrs", "uom", "coreg", "value", "footnote"}


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def safe_available_at(accepted: str) -> str:
    """Return a conservative UTC cutoff after the date-only-zone SEC clock.

    FSDS documents accepted as YYYY-MM-DD HH:MM:SS but do not declare a zone.
    Keep the raw value; only make the fact usable at noon UTC on the following
    calendar day. This can delay use but avoids interpreting a local clock as
    UTC or admitting a same-day feature.
    """
    try:
        parsed = datetime.strptime(accepted, "%Y-%m-%d %H:%M:%S.%f")
    except ValueError:
        parsed = datetime.strptime(accepted, "%Y-%m-%d %H:%M:%S")
    return datetime.combine(parsed.date() + timedelta(days=1), datetime.min.time(), tzinfo=timezone.utc).replace(hour=12).isoformat().replace("+00:00", "Z")


def date_yyyymmdd(value: str, field: str) -> str:
    parsed = datetime.strptime(value, "%Y%m%d").date()
    return parsed.isoformat()


def archive_members(archive: zipfile.ZipFile) -> dict[str, str]:
    members = {}
    for name in archive.namelist():
        basename = Path(name).name.lower()
        if basename in {"sub.txt", "num.txt"}:
            if basename in members:
                raise ValueError(f"ZIP contains multiple {basename} files")
            members[basename] = name
    if not {"sub.txt", "num.txt"}.issubset(members):
        raise ValueError("ZIP must contain sub.txt and num.txt")
    return members


def read_submissions(archive: zipfile.ZipFile, member: str) -> dict[str, dict]:
    result = {}
    with archive.open(member, "r") as raw, io.TextIOWrapper(raw, encoding="utf-8-sig", newline="") as stream:
        reader = csv.DictReader(stream, delimiter="\t")
        fields = {field.lower() for field in (reader.fieldnames or [])}
        missing = sorted(SUB_REQUIRED - fields)
        if missing:
            raise ValueError("SUB is missing required columns: " + ", ".join(missing))
        for raw_row in reader:
            row = {str(key).lower(): value for key, value in raw_row.items() if key is not None}
            adsh = (row.get("adsh") or "").strip()
            cik_raw = (row.get("cik") or "").strip()
            if not ACCESSION.fullmatch(adsh) or not cik_raw.isdigit() or len(cik_raw) > 10:
                raise ValueError("SUB contains malformed accession or CIK")
            if adsh in result:
                raise ValueError(f"SUB has duplicate accession {adsh}")
            filed = date_yyyymmdd(row.get("filed", ""), "filed")
            period_raw = (row.get("period") or "").strip()
            period = date_yyyymmdd(period_raw, "period") if period_raw else None
            accepted_raw = (row.get("accepted") or "").strip()
            available_at = safe_available_at(accepted_raw)
            result[adsh] = {
                "cik": int(cik_raw),
                "cik10": cik_raw.zfill(10),
                "registrantName": (row.get("name") or "").strip(),
                "form": (row.get("form") or "").strip(),
                "period": period,
                "filedDate": filed,
                "acceptedAtSourceLocalUnknownZone": accepted_raw,
                "availableAtConservativeUtc": available_at,
                # This flag is about later amendments to an earlier report and
                # can reflect information learned after this accession. Keep
                # it for diagnostics, never treat it as an as-filed feature.
                "sourceRevisionFlagCurrentSnapshot": (row.get("prevrpt") or "0").strip() == "1",
                "fiscalYear": (row.get("fy") or "").strip() or None,
                "fiscalPeriod": (row.get("fp") or "").strip() or None,
                "filerStatusAtFiling": (row.get("afs") or "").strip() or None,
                "sicAtFiling": (row.get("sic") or "").strip() or None,
            }
    return result


def iter_facts(archive: zipfile.ZipFile, member: str, submissions: dict[str, dict], counters: Counter):
    with archive.open(member, "r") as raw, io.TextIOWrapper(raw, encoding="utf-8-sig", newline="") as stream:
        reader = csv.DictReader(stream, delimiter="\t")
        fields = {field.lower() for field in (reader.fieldnames or [])}
        missing = sorted(NUM_REQUIRED - fields)
        if missing:
            raise ValueError("NUM is missing required columns: " + ", ".join(missing))
        has_segments = "segments" in fields
        for raw_row in reader:
            row = {str(key).lower(): value for key, value in raw_row.items() if key is not None}
            counters["numericRowsRead"] += 1
            adsh = (row.get("adsh") or "").strip()
            submission = submissions.get(adsh)
            if submission is None:
                counters["factsWithoutSubmission"] += 1
                # Preserve the raw fact for audit, but leave all filing/PIT
                # metadata empty so downstream code cannot use it as a dated
                # feature until the source-table mismatch is resolved.
                submission = {}
            value = (row.get("value") or "").strip()
            if not value:
                counters["emptyValues"] += 1
                continue
            try:
                # Parse for validity but retain the exact source string because
                # SEC values are not scaled and are supplied at 4 decimals.
                parsed_value = Decimal(value)
                if not parsed_value.is_finite():
                    raise ValueError("non-finite numeric value")
            except (InvalidOperation, ValueError) as error:
                counters["invalidValues"] += 1
                raise ValueError(f"NUM has non-numeric value for accession {adsh}") from error
            tag = (row.get("tag") or "").strip()
            version = (row.get("version") or "").strip()
            unit = (row.get("uom") or "").strip()
            if not tag or not version or not unit:
                raise ValueError(f"NUM has a blank tag, version, or unit for accession {adsh}")
            try:
                quarters = int(row.get("qtrs") or "0")
            except ValueError as error:
                raise ValueError(f"NUM has invalid qtrs for accession {adsh}") from error
            if quarters < 0:
                raise ValueError(f"NUM qtrs is negative for accession {adsh}")
            counters["factsEmitted"] += 1
            accession_cik = int(adsh[:10])
            yield {
                **submission,
                "cik": submission.get("cik"),
                "cik10": submission.get("cik10"),
                "registrantName": submission.get("registrantName"),
                "form": submission.get("form"),
                "period": submission.get("period"),
                "filedDate": submission.get("filedDate"),
                "acceptedAtSourceLocalUnknownZone": submission.get("acceptedAtSourceLocalUnknownZone"),
                "availableAtConservativeUtc": submission.get("availableAtConservativeUtc"),
                "sourceRevisionFlagCurrentSnapshot": submission.get("sourceRevisionFlagCurrentSnapshot"),
                "sourceJoinStatus": "MATCHED_SUB" if submission else "NUM_WITHOUT_SUB",
                "accession": adsh,
                "tag": tag,
                "taxonomyVersion": version,
                "periodEnd": date_yyyymmdd((row.get("ddate") or "").strip(), "ddate"),
                "quarters": quarters,
                "unit": unit,
                "segments": (row.get("segments") or "").strip() if has_segments else "",
                "coRegistrantReference": (row.get("coreg") or "").strip() or None,
                "value": value,
                "footnote": (row.get("footnote") or "").strip() or None,
                "sourceUrl": f"https://www.sec.gov/Archives/edgar/data/{submission.get('cik', accession_cik)}/{adsh.replace('-', '')}/",
                "sourceDataset": "SEC Financial Statement Data Sets",
                "rightsEvidence": "SEC identifies government-created FSDS data and EDGAR access as reusable; review embedded third-party material and redistribution terms separately",
            }


def parse_quarter_path(path: Path) -> tuple[int, int]:
    match = QUARTER_FILE.fullmatch(path.name)
    if not match:
        raise ValueError(f"Unexpected FSDS archive filename: {path.name}; expected YYYYqN.zip")
    year, quarter = int(match.group(1)), int(match.group(2))
    if year < 2009:
        raise ValueError(f"SEC FSDS begins in 2009: {path.name}")
    return year, quarter


def convert(input_dir: Path, output: Path) -> dict:
    archives = sorted(input_dir.glob("*.zip"), key=parse_quarter_path)
    if not archives:
        raise ValueError("No SEC FSDS quarterly ZIPs found")
    keys = [parse_quarter_path(path) for path in archives]
    if len(keys) != len(set(keys)):
        raise ValueError("Duplicate SEC FSDS quarter archive names")
    expected_keys = [(year, quarter) for year in range(keys[0][0], keys[-1][0] + 1) for quarter in range(1, 5) if keys[0] <= (year, quarter) <= keys[-1]]
    missing_keys = sorted(set(expected_keys) - set(keys))

    output.parent.mkdir(parents=True, exist_ok=True)
    fd, temp_name = tempfile.mkstemp(prefix=output.name + ".", suffix=".tmp", dir=output.parent)
    os.close(fd)
    temp_path = Path(temp_name)
    counters = Counter()
    input_manifest = []
    seen_accessions = set()
    try:
        if output.name.lower().endswith(".gz"):
            target_context = gzip.open(temp_path, "wt", encoding="utf-8", newline="\n", compresslevel=1)
        else:
            target_context = open(temp_path, "wt", encoding="utf-8", newline="\n")
        with target_context as target:
            for archive_path in archives:
                year, quarter = parse_quarter_path(archive_path)
                quarter_stats = Counter()
                with zipfile.ZipFile(archive_path) as archive:
                    members = archive_members(archive)
                    submissions = read_submissions(archive, members["sub.txt"])
                    quarter_stats["submissionsMissingPeriod"] += sum(1 for submission in submissions.values() if submission["period"] is None)
                    duplicate_accessions = seen_accessions.intersection(submissions)
                    if duplicate_accessions:
                        raise ValueError("Accession appears in multiple quarter archives: " + sorted(duplicate_accessions)[0])
                    seen_accessions.update(submissions)
                    for fact in iter_facts(archive, members["num.txt"], submissions, quarter_stats):
                        target.write(json.dumps(fact, separators=(",", ":"), ensure_ascii=False, allow_nan=False) + "\n")
                counters.update(quarter_stats)
                input_manifest.append({"file": archive_path.name, "year": year, "quarter": quarter, "sha256": sha256_file(archive_path), "bytes": archive_path.stat().st_size, "submissions": len(submissions), **dict(quarter_stats)})
            target.flush()
            os.fsync(target.fileno())
        os.replace(temp_path, output)
    except Exception:
        temp_path.unlink(missing_ok=True)
        raise

    manifest = {
        "status": (
            "SEC_FSDS_PIT_FACTS_NORMALIZED_WITH_ORPHANS_AND_INCOMPLETE_COVERAGE"
            if counters["factsWithoutSubmission"] and missing_keys
            else "SEC_FSDS_PIT_FACTS_NORMALIZED_WITH_ORPHANS"
            if counters["factsWithoutSubmission"]
            else "SEC_FSDS_PIT_FACTS_NORMALIZED_INCOMPLETE_COVERAGE"
            if missing_keys
            else "SEC_FSDS_PIT_FACTS_NORMALIZED"
        ),
        "generatedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "inputQuarters": input_manifest,
        "coverage": {
            "firstQuarter": f"{keys[0][0]}q{keys[0][1]}",
            "lastQuarter": f"{keys[-1][0]}q{keys[-1][1]}",
            "completeWithinRange": not missing_keys,
            "missingQuarters": [f"{year}q{quarter}" for year, quarter in missing_keys],
        },
        "output": {"path": str(output), "bytes": output.stat().st_size, "sha256": sha256_file(output)},
        "compression": "gzip-level-1" if output.name.lower().endswith(".gz") else "none",
        "counts": dict(counters),
        "sourceJoinIntegrity": {
            "orphanFactCount": counters["factsWithoutSubmission"],
            "allFactAccessionsMatchedToSubmissions": counters["factsWithoutSubmission"] == 0,
            "orphanFactsArePITUsable": False,
        },
        "availabilityPolicy": "accepted source timestamp has no declared timezone in the dataset documentation; availableAtConservativeUtc is noon UTC on the following calendar day",
        "scopeLimitations": [
            "Issuer CIK is not a permanent listed-security identifier or historical exchange membership record.",
            "NUM includes rendered primary-statement facts and may omit footnote/custom detail not rendered there.",
            "Facts remain separate by accession, taxonomy, date, duration, unit, segment and co-registrant; downstream feature selection and duplicate handling are required.",
            "An accession-level filing and its amendments are preserved as separate events; no latest-value overwrite is performed.",
            "sourceRevisionFlagCurrentSnapshot is diagnostic only and must not be used as a feature because it may reflect later amendment activity.",
            "This data does not contain prices, delisting shareholder proceeds, or a survivorship-safe listed universe.",
        ],
    }
    manifest_path = output.with_suffix(output.suffix + ".manifest.json")
    manifest_path.write_text(json.dumps(manifest, indent=2, allow_nan=False) + "\n", encoding="utf-8")
    return manifest


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input-dir", required=True, type=Path, help="Directory containing official SEC YYYYqN.zip FSDS archives")
    parser.add_argument("--output", required=True, type=Path, help="Local JSONL output path, preferably under ignored .local-data")
    args = parser.parse_args()
    report = convert(args.input_dir, args.output)
    print(json.dumps({"status": report["status"], "output": report["output"], "counts": report["counts"]}, indent=2))


if __name__ == "__main__":
    main()
