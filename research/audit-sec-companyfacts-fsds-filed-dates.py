#!/usr/bin/env python3
"""Compare selected Company Facts dates to hash-pinned FSDS SUB filing dates.

This focused audit reads only accession-level SUB metadata from the quarterly
archives. It avoids parsing the 181-million-row normalized NUM fact stream.
"""
from __future__ import annotations

import argparse
import csv
import gzip
import hashlib
import importlib.util
import io
import json
import zipfile
from collections import Counter, defaultdict
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

CORE_PATH = Path(__file__).with_name("sec-fsds-pit.py")
SPEC = importlib.util.spec_from_file_location("sec_fsds_pit_date_audit", CORE_PATH)
if SPEC is None or SPEC.loader is None:
    raise RuntimeError("Unable to load SEC FSDS archive rules")
CORE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(CORE)
DATES_PATH = Path(__file__).with_name("sec-fsds-date-index.py")
DATES_SPEC = importlib.util.spec_from_file_location("sec_fsds_date_audit_index", DATES_PATH)
if DATES_SPEC is None or DATES_SPEC.loader is None:
    raise RuntimeError("Unable to load verified SEC date-index code")
DATES = importlib.util.module_from_spec(DATES_SPEC)
DATES_SPEC.loader.exec_module(DATES)


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def read_selected(events: Path, manifest_path: Path) -> tuple[dict[tuple[int, str], set[str]], dict]:
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if manifest.get("status") != "SEC_PIT_ISSUER_FEATURE_EVENTS_BUILT":
        raise ValueError("event manifest is not a completed SEC PIT event artifact")
    output = manifest.get("output", {})
    if events.stat().st_size != output.get("bytes") or sha256_file(events) != output.get("sha256"):
        raise ValueError("event artifact hash/size does not match its manifest")
    selected: dict[tuple[int, str], dict[str, set[str]]] = defaultdict(lambda: {
        "companyFactsFiledDates": set(), "availabilityBoundDates": set(), "eventAvailabilityTimestamps": set(),
    })
    with gzip.open(events, "rt", encoding="utf-8") as stream:
        for line_number, line in enumerate(stream, 1):
            row = json.loads(line)
            for record in row.get("metrics", {}).values():
                if record.get("status") not in {"available", "conflict"}:
                    continue
                for source in record.get("sources", []):
                    accession, filed = source.get("accession"), source.get("filedDate")
                    if not isinstance(accession, str) or not isinstance(filed, str):
                        raise ValueError(f"selected source lacks accession/filedDate at event line {line_number}")
                    date.fromisoformat(filed)
                    source_dates = selected[(int(row["cik"]), accession)]
                    source_dates["companyFactsFiledDates"].add(filed)
                    if isinstance(source.get("availabilityBoundDate"), str):
                        source_dates["availabilityBoundDates"].add(source["availabilityBoundDate"])
                    if isinstance(source.get("availableAtConservativeUtc"), str):
                        source_dates["eventAvailabilityTimestamps"].add(source["availableAtConservativeUtc"])
    return selected, manifest


def compare(events: Path, events_manifest: Path, archives_dir: Path,
            fsds_manifest_path: Path) -> dict:
    selected, events_manifest_data = read_selected(events, events_manifest)
    normalization = events_manifest_data.get("counts", {}).get("normalizationAndSelection", {})
    quarantined_without_submission = normalization.get("factsWithoutSecSubmissionMetadataQuarantined")
    if not isinstance(quarantined_without_submission, int) or quarantined_without_submission < 0:
        raise ValueError("event manifest lacks a valid upstream factsWithoutSecSubmissionMetadataQuarantined count")
    fsds_manifest = json.loads(fsds_manifest_path.read_text(encoding="utf-8"))
    if fsds_manifest.get("status") != "SEC_FSDS_PIT_FACTS_NORMALIZED_WITH_ORPHANS":
        raise ValueError("FSDS manifest does not identify a complete normalized artifact")
    coverage = fsds_manifest.get("coverage", {})
    if not coverage.get("completeWithinRange") or coverage.get("missingQuarters"):
        raise ValueError("FSDS source-quarter coverage is incomplete")
    selected_by_accession: dict[str, set[int]] = defaultdict(set)
    for cik, accession in selected:
        selected_by_accession[accession].add(cik)

    event_date_source = events_manifest_data.get("fsdsSubmissionDateSource") or {}
    fallback_source = event_date_source.get("secSubmissionsFallback")
    fallback_manifest_path = Path(fallback_source["manifestPath"]) if isinstance(fallback_source, dict) else None
    fallback_audit_source = fallback_source.get("replayAudit") if isinstance(fallback_source, dict) else None
    fallback_audit_path = Path(fallback_audit_source["path"]) if isinstance(fallback_audit_source, dict) else None
    submission_date_index, actual_date_source = DATES.load_date_index(
        archives_dir, fsds_manifest_path, fallback_manifest_path, fallback_audit_path
    )
    if actual_date_source != event_date_source:
        raise ValueError("event artifact SEC submission-date inputs differ from audited inputs")

    filed_dates_by_accession: dict[str, set[str]] = defaultdict(set)
    accepted_dates_by_accession: dict[str, set[str]] = defaultdict(set)
    fsds_accession_records: dict[str, set[tuple[int, str]]] = defaultdict(set)
    cik_mismatch_pairs: set[tuple[int, str]] = set()
    quarter_hashes = []
    quarters = fsds_manifest.get("inputQuarters", [])
    if len(quarters) != 71:
        raise ValueError(f"Expected 71 SEC FSDS source quarters; got {len(quarters)}")
    for spec in quarters:
        path = archives_dir / spec["file"]
        if path.stat().st_size != spec["bytes"] or sha256_file(path) != spec["sha256"]:
            raise ValueError(f"source quarter hash/size mismatch: {path}")
        quarter_hashes.append({"file": spec["file"], "bytes": spec["bytes"], "sha256": spec["sha256"]})
        with zipfile.ZipFile(path) as archive:
            members = CORE.archive_members(archive)
            with archive.open(members["sub.txt"], "r") as raw, io.TextIOWrapper(raw, encoding="utf-8-sig", newline="") as stream:
                reader = csv.DictReader(stream, delimiter="\t")
                fields = {field.lower() for field in (reader.fieldnames or [])}
                missing = sorted(CORE.SUB_REQUIRED - fields)
                if missing:
                    raise ValueError(f"{path.name} SUB is missing columns: {', '.join(missing)}")
                for row in reader:
                    accession = (row.get("adsh") or "").strip()
                    expected_ciks = selected_by_accession.get(accession)
                    if not expected_ciks:
                        continue
                    cik_raw = (row.get("cik") or "").strip()
                    if not cik_raw.isdigit() or len(cik_raw) > 10:
                        raise ValueError(f"malformed SUB CIK for selected accession {accession}")
                    cik = int(cik_raw)
                    filed_raw = (row.get("filed") or "").strip()
                    filed = datetime.strptime(filed_raw, "%Y%m%d").date().isoformat()
                    fsds_accession_records[accession].add((cik, filed))
                    filed_dates_by_accession[accession].add(filed)
                    accepted_raw = (row.get("accepted") or "").strip()
                    try:
                        accepted = datetime.strptime(accepted_raw, "%Y-%m-%d %H:%M:%S.%f").date().isoformat()
                    except ValueError:
                        accepted = datetime.strptime(accepted_raw, "%Y-%m-%d %H:%M:%S").date().isoformat()
                    accepted_dates_by_accession[accession].add(accepted)
                    if cik not in expected_ciks:
                        continue

    fallback_accessions = 0
    for accession in selected_by_accession:
        if filed_dates_by_accession.get(accession) or accepted_dates_by_accession.get(accession):
            continue
        fallback = submission_date_index.get(accession)
        if not fallback or fallback.get("source") != "SEC Company Submissions API current metadata capture":
            continue
        filed_dates_by_accession[accession].add(fallback["filedDate"])
        accepted_dates_by_accession[accession].add(fallback["acceptedDate"])
        fsds_accession_records[accession].add((int(fallback["cik"]), fallback["filedDate"]))
        fallback_accessions += 1

    counts: Counter = Counter()
    diagnostics: Counter = Counter()
    delta_days: Counter = Counter()
    missing_by_month: Counter = Counter()
    examples: list[dict] = []
    large_delta_examples: list[dict] = []
    non_primary_cik_examples: list[dict] = []
    missing_examples: list[dict] = []
    for key, source_date_fields in selected.items():
        cik, accession = key
        company_dates = source_date_fields["companyFactsFiledDates"]
        bound_dates = source_date_fields["availabilityBoundDates"]
        event_times = source_date_fields["eventAvailabilityTimestamps"]
        fsds_dates = filed_dates_by_accession.get(accession, set())
        accepted_dates = accepted_dates_by_accession.get(accession, set())
        accession_ciks = {sub_cik for sub_cik, _ in fsds_accession_records.get(accession, set())}
        if accession_ciks and cik not in accession_ciks:
            diagnostics["companyFactsCikNotInFsdsPrimarySubmissionCik"] += 1
        if len(company_dates) != 1:
            result = "ambiguous_companyfacts_filed_date"
        elif not fsds_dates or not accepted_dates:
            result = "missing_fsds_submission"
            for company_date in company_dates:
                missing_by_month[company_date[:7]] += 1
            if len(missing_examples) < 25:
                missing_examples.append({"cik": cik, "accession": accession, "companyFactsFiledDates": sorted(company_dates), "result": result})
        elif len(fsds_dates) != 1 or len(accepted_dates) != 1:
            result = "ambiguous_fsds_submission_dates"
        else:
            company_date = date.fromisoformat(next(iter(company_dates)))
            sec_file_date = date.fromisoformat(next(iter(fsds_dates)))
            sec_accept_date = date.fromisoformat(next(iter(accepted_dates)))
            safe_date = max(sec_file_date, sec_accept_date)
            delta = (safe_date - company_date).days
            delta_days[str(delta)] += 1
            expected_bound = max(company_date, safe_date)
            required_cutoff = datetime.combine(expected_bound + timedelta(days=1), datetime.min.time(), timezone.utc).replace(hour=12)
            declared_bounds_valid = bound_dates == {expected_bound.isoformat()}
            try:
                event_cutoffs = {datetime.fromisoformat(value.replace("Z", "+00:00")) for value in event_times}
            except ValueError:
                event_cutoffs = set()
            event_cutoff_valid = bool(event_cutoffs) and all(value >= required_cutoff for value in event_cutoffs)
            if not declared_bounds_valid or not event_cutoff_valid:
                result = "event_availability_too_early_or_invalid_bound"
            elif delta > 0:
                result = "event_availability_corrected_to_sec_bound"
            else:
                result = "event_availability_safe"
        counts[result] += 1
        if result != "event_availability_safe" and len(examples) < 100:
            example = {"cik": cik, "accession": accession, "companyFactsFiledDates": sorted(company_dates), "fsdsFiledDates": sorted(fsds_dates), "fsdsAcceptedDates": sorted(accepted_dates), "availabilityBoundDates": sorted(bound_dates), "eventAvailabilityTimestamps": sorted(event_times), "result": result}
            if len(company_dates) == len(fsds_dates) == len(accepted_dates) == 1:
                safe_date = max(date.fromisoformat(next(iter(fsds_dates))), date.fromisoformat(next(iter(accepted_dates))))
                example["secAvailabilityBoundDate"] = safe_date.isoformat()
                example["secBoundMinusCompanyFactsDays"] = (safe_date - date.fromisoformat(next(iter(company_dates)))).days
            examples.append(example)
        if accession_ciks and cik not in accession_ciks and len(non_primary_cik_examples) < 25:
            non_primary_cik_examples.append({"cik": cik, "accession": accession, "companyFactsFiledDates": sorted(company_dates), "fsdsPrimarySubmissionCiks": sorted(accession_ciks), "fsdsFiledDates": sorted(fsds_dates), "result": "companyfacts_cik_not_primary_submission_cik", "dateParityResult": result})
        if len(company_dates) == len(fsds_dates) == len(accepted_dates) == 1:
            safe_date = max(date.fromisoformat(next(iter(fsds_dates))), date.fromisoformat(next(iter(accepted_dates))))
            delta = (safe_date - date.fromisoformat(next(iter(company_dates)))).days
            if abs(delta) > 3 and len(large_delta_examples) < 25:
                large_delta_examples.append({"cik": cik, "accession": accession, "companyFactsFiledDates": sorted(company_dates), "fsdsFiledDates": sorted(fsds_dates), "fsdsAcceptedDates": sorted(accepted_dates), "secAvailabilityBoundDate": safe_date.isoformat(), "secBoundMinusCompanyFactsDays": delta, "result": result})

    safe_count = counts["event_availability_safe"] + counts["event_availability_corrected_to_sec_bound"]
    complete = safe_count == len(selected)
    report = {
        "status": "SEC_COMPANYFACTS_FSDS_FILED_DATE_AUDIT_COMPLETE",
        "generatedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "auditBuilder": {"path": str(Path(__file__).resolve()), "sha256": sha256_file(Path(__file__))},
        "scope": "Accession-level verification that selected feature event source availability bounds are no earlier than SEC FSDS SUB filed/accepted dates.",
        "dateSemantics": "FSDS SUB carries both filed date and accepted timestamp date. SEC filing date may preserve the original intended filing date even when acceptance happened later; therefore the conservative source-availability bound is the later of filed and acceptance calendar dates, combined with the Company Facts filed date. Event eligibility separately applies the later of that source-availability timestamp and the fact period end. An acceptance timestamp alone does not prove first public availability. Accession-level dates apply to co-filers sharing one accession, so the SUB primary CIK need not equal every Company Facts CIK that references that accession.",
        "fsdsCoverageThroughQuarter": coverage.get("lastQuarter"),
        "secSubmissionsFallbackAccessionCount": fallback_accessions,
        "trainingEligible": False,
        "pitQualification": {"status": "passed" if complete else "blocked", "blocked": not complete, "qualifiedScope": "emitted selected sources only; upstream quarantined facts are excluded", "policy": "Every selected accession must have one Company Facts date plus exactly one SEC SUB filed date and accepted date. Each emitted source must declare availabilityBoundDate=max(Company Facts filed date, SEC filed date, SEC accepted calendar date), and its conservative source timestamp must be no earlier than the following day at noon UTC. Missing/ambiguous submission metadata or an early/invalid event timestamp blocks PIT qualification. Accession identity is used because filings may have co-filers; a SUB primary-CIK difference is diagnostic only."},
        "counts": {"selectedCikAccessions": len(selected), "upstreamFactsWithoutSecSubmissionMetadataQuarantined": quarantined_without_submission, "results": dict(counts), "diagnostics": dict(diagnostics), "secAvailabilityBoundMinusCompanyFactsDays": dict(delta_days), "missingFsdsSubmissionByCompanyFactsFiledMonth": dict(sorted(missing_by_month.items()))},
        "examples": examples,
        "largeDateDeltaExamples": large_delta_examples,
        "nonPrimaryCikExamples": non_primary_cik_examples,
        "missingSubmissionExamples": missing_examples,
        "inputs": {
            "eventArtifact": {"path": str(events.resolve()), "sha256": events_manifest_data["output"]["sha256"], "manifestSha256": sha256_file(events_manifest)},
            "fsdsSourceQuarters": {"manifestPath": str(fsds_manifest_path.resolve()), "manifestSha256": sha256_file(fsds_manifest_path), "quarterCount": len(quarter_hashes), "quarters": quarter_hashes},
        },
        "limitations": [
            "The PIT pass is scoped only to emitted selected sources. The upstream event builder quarantined facts without SEC submission metadata; the report carries that count but does not treat those facts as date-qualified.",
            "Company Facts and FSDS are SEC-derived sources; parity does not establish an independent contemporaneous archive vintage.",
            "This accession audit does not reread each fact's periodEnd; it relies on the hash-pinned upstream event artifact's period guard, which must remain separately replay-audited.",
            "This audit checks issuer filing dates only. It does not resolve permanent security identity, listed universe history, prices, corporate actions, terminal proceeds, or outcome labels.",
        ],
    }
    return report


def write_immutable(report: dict, output: Path) -> None:
    output = output.resolve()
    manifest_path = Path(str(output) + ".manifest.json")
    temporary = Path(str(output) + ".part")
    temporary_manifest = Path(str(manifest_path) + ".part")
    for path in (output, manifest_path, temporary, temporary_manifest):
        if path.exists():
            raise FileExistsError(f"Refusing to overwrite existing date-audit artifact: {path}")
    output.parent.mkdir(parents=True, exist_ok=True)
    try:
        temporary.write_text(json.dumps(report, indent=2, ensure_ascii=False, allow_nan=False) + "\n", encoding="utf-8")
        temporary_manifest.write_text(json.dumps({"status": report["status"], "output": {"path": str(output), "bytes": temporary.stat().st_size, "sha256": sha256_file(temporary)}}, indent=2) + "\n", encoding="utf-8")
        temporary.replace(output)
        temporary_manifest.replace(manifest_path)
    except BaseException:
        temporary.unlink(missing_ok=True)
        temporary_manifest.unlink(missing_ok=True)
        raise


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--events", required=True, type=Path)
    parser.add_argument("--events-manifest", type=Path)
    parser.add_argument("--fsds-archives", required=True, type=Path)
    parser.add_argument("--fsds-manifest", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    report = compare(args.events, args.events_manifest or Path(str(args.events) + ".manifest.json"), args.fsds_archives, args.fsds_manifest)
    write_immutable(report, args.output)
    print(json.dumps({"status": report["status"], "counts": report["counts"], "pitQualification": report["pitQualification"], "output": str(args.output)}, indent=2))


if __name__ == "__main__":
    main()
