#!/usr/bin/env python3
"""Replay conservative SEC Company Facts issuer feature states by filing time.

Rows are CIK-level snapshots emitted only when the selected, sourced metric
state changes. They are not listed-security features or an ML training panel.
"""
from __future__ import annotations

import argparse
import gzip
import hashlib
import importlib.util
import json
import os
import re
import sys
import zipfile
from collections import Counter
from datetime import date, datetime, timezone
from pathlib import Path

CORE_PATH = Path(__file__).with_name("build-sec-pit-issuer-fundamentals.py")
CORE_SPEC = importlib.util.spec_from_file_location("sec_pit_issuer_fundamentals", CORE_PATH)
if CORE_SPEC is None or CORE_SPEC.loader is None:
    raise RuntimeError("Unable to load the verified SEC Company Facts selection code")
CORE = importlib.util.module_from_spec(CORE_SPEC)
CORE_SPEC.loader.exec_module(CORE)
DATES_PATH = Path(__file__).with_name("sec-fsds-date-index.py")
DATES_SPEC = importlib.util.spec_from_file_location("sec_fsds_date_index_builder", DATES_PATH)
if DATES_SPEC is None or DATES_SPEC.loader is None:
    raise RuntimeError("Unable to load verified SEC FSDS date-index code")
DATES = importlib.util.module_from_spec(DATES_SPEC)
DATES_SPEC.loader.exec_module(DATES)


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def load_company_payload(archive: zipfile.ZipFile, info: zipfile.ZipInfo) -> tuple[int, dict] | None:
    match = CORE.CIK_MEMBER.fullmatch(Path(info.filename).name)
    if not match:
        return None
    filename_cik = int(match.group(1))
    try:
        payload = json.loads(archive.read(info), parse_float=CORE.Decimal)
    except (json.JSONDecodeError, UnicodeDecodeError) as error:
        raise ValueError(f"Invalid Company Facts JSON member: {info.filename}") from error
    if payload == {}:
        return filename_cik, {}
    payload_cik = payload.get("cik")
    if isinstance(payload_cik, str) and re.fullmatch(r"\d{1,10}", payload_cik):
        payload_cik = int(payload_cik)
    if payload_cik is None:
        payload = {"cik": filename_cik, **payload}
    elif payload_cik != filename_cik:
        raise ValueError(f"Company Facts CIK does not match member filename: {info.filename}")
    if not isinstance(payload.get("facts"), dict):
        raise ValueError(f"CIK {filename_cik} is missing its facts object")
    return filename_cik, payload


def eligibility_timestamp(row: dict) -> str:
    period_eligible = CORE.available_at(row["end"])
    return max(row["availableAt"], period_eligible)


def feature_state(cik: int, as_of: date, timestamp: str, raw_rows: dict, counters: Counter, trigger_rows: list[dict], invalidation: bool) -> dict:
    profile = CORE.build_profile_from_normalized_rows(cik, as_of, raw_rows, counters)
    profile["schemaVersion"] = "sec-pit-issuer-feature-state-v1"
    profile["asOf"] = timestamp
    profile["eventType"] = "all_metrics_unavailable" if invalidation else "selected_metric_state_change"
    profile["availabilityPolicy"] = "Event time is the day after noon UTC following max(Company Facts filed date, SEC SUB filed date, SEC SUB accepted calendar date, period end); SEC acceptance is not proof of first public availability"
    profile["triggerSources"] = [CORE.make_source(cik, row["taxonomy"], row["tag"], row["unit"], row) for row in trigger_rows]
    return profile


def _materialize_locked(archive_path: Path, archive_manifest_path: Path, output_path: Path,
                        submission_dates: dict[str, dict], fsds_date_source: dict) -> dict:
    if output_path.suffix.lower() != ".gz":
        raise ValueError("Output path must end in .gz")
    output_path = output_path.resolve()
    output_manifest_path = Path(str(output_path) + ".manifest.json")
    temporary = output_path.with_suffix(output_path.suffix + ".part")
    temporary_manifest = Path(str(output_manifest_path) + ".part")
    source_manifest = json.loads(archive_manifest_path.read_text(encoding="utf-8"))
    if source_manifest.get("status") != CORE.EXPECTED_ARCHIVE_STATUS:
        raise ValueError("Company Facts archive manifest is not verified")
    source_output = source_manifest.get("output") or {}
    if source_output.get("bytes") != archive_path.stat().st_size or sha256_file(archive_path) != source_output.get("sha256"):
        raise ValueError("Company Facts archive does not match its verified manifest")

    counters: Counter = Counter()
    metric_status_counts: dict[str, Counter] = {metric: Counter() for metric in CORE.TAG_CONFIG}
    emitted_by_year: Counter = Counter()
    member_count = 0
    json_member_count = 0
    profiles_examined = 0
    empty_profiles = 0
    candidate_events = 0
    emitted_events = 0
    issuer_ciks: set[int] = set()
    issuer_ciks_with_events: set[int] = set()
    first_as_of = None
    last_as_of = None
    unchanged_transitions_withheld = 0
    initial_unavailable_transitions_withheld = 0
    content_hash = hashlib.sha256()
    output_path.parent.mkdir(parents=True, exist_ok=True)

    try:
        with zipfile.ZipFile(archive_path) as archive, temporary.open("wb") as raw_output:
            with gzip.GzipFile(fileobj=raw_output, mode="wb", filename="", compresslevel=1, mtime=0) as compressed:
                expected_members = (source_manifest.get("archive") or {}).get("memberCount")
                if expected_members is not None and len(archive.infolist()) != expected_members:
                    raise ValueError(f"Archive contains {len(archive.infolist())} ZIP members; manifest expects {expected_members}")
                infos = sorted((info for info in archive.infolist() if info.filename.lower().endswith(".json")), key=lambda info: info.filename)
                for info in infos:
                    json_member_count += 1
                    loaded = load_company_payload(archive, info)
                    if loaded is None:
                        counters["nonCikJsonMembers"] += 1
                        continue
                    cik, payload = loaded
                    member_count += 1
                    counters["issuerJsonFiles"] += 1
                    if payload == {}:
                        empty_profiles += 1
                        counters["emptyCompanyFactFiles"] += 1
                        continue
                    profiles_examined += 1
                    issuer_ciks.add(cik)
                    if profiles_examined % 1000 == 0:
                        print(f"[sec-pit-feature-events] issuer files read: {profiles_examined:,}", file=sys.stderr, flush=True)

                    normalized = CORE.normalized_rows(cik, payload["facts"], date.max, counters, submission_dates)
                    rows_by_event: dict[str, list[dict]] = {}
                    for rows in normalized.values():
                        for fact in rows:
                            event_time = eligibility_timestamp(fact)
                            rows_by_event.setdefault(event_time, []).append(fact)
                    for triggered_rows in rows_by_event.values():
                        triggered_rows.sort(key=lambda row: (row["taxonomy"], row["tag"], row["unit"], row.get("start") or "", row["end"], row["filed"], row["form"], row["accn"]))
                    event_times = sorted(rows_by_event)
                    candidate_events += len(event_times)
                    previous_state = None
                    for timestamp in event_times:
                        as_of = date.fromisoformat(timestamp[:10])
                        profile_counters: Counter = Counter()
                        state = feature_state(cik, as_of, timestamp, normalized, profile_counters, rows_by_event[timestamp], False)
                        signature = json.dumps(state["metrics"], sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False)
                        has_metric = any(metric["status"] != "missing" for metric in state["metrics"].values())
                        if signature == previous_state:
                            unchanged_transitions_withheld += 1
                            previous_state = signature
                            continue
                        if not has_metric and previous_state is None:
                            initial_unavailable_transitions_withheld += 1
                            previous_state = signature
                            continue
                        if not has_metric:
                            state["eventType"] = "all_metrics_unavailable"
                        line = (json.dumps(state, ensure_ascii=False, allow_nan=False, separators=(",", ":")) + "\n").encode("utf-8")
                        compressed.write(line)
                        content_hash.update(line)
                        emitted_events += 1
                        issuer_ciks_with_events.add(cik)
                        emitted_by_year[as_of.year] += 1
                        for metric, record in state["metrics"].items():
                            metric_status_counts[metric][record["status"]] += 1
                        counters.update(profile_counters)
                        first_as_of = timestamp if first_as_of is None else min(first_as_of, timestamp)
                        last_as_of = timestamp if last_as_of is None else max(last_as_of, timestamp)
                        previous_state = signature
        expected_json_count = (source_manifest.get("archive") or {}).get("jsonMemberCount")
        if expected_json_count is not None and json_member_count != expected_json_count:
            raise ValueError(f"Archive contains {json_member_count} JSON files; manifest expects {expected_json_count}")
        output_manifest = {
            "status": "SEC_PIT_ISSUER_FEATURE_EVENTS_BUILT",
            "generatedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
            "schemaVersion": "sec-pit-issuer-feature-state-v1",
            "grain": "issuer CIK × conservative availability timestamp; full metric state emitted only when selected metric values/status/provenance change",
            "input": {"path": str(archive_path.resolve()), "bytes": source_output["bytes"], "sha256": source_output["sha256"], "sourceManifest": str(archive_manifest_path.resolve())},
            "inputManifestSha256": sha256_file(archive_manifest_path),
            "fsdsSubmissionDateSource": fsds_date_source,
            "trainingEligible": False,
            "builders": {
                "historyBuilder": {"path": str(Path(__file__).resolve()), "sha256": sha256_file(Path(__file__))},
                "selectionBuilder": {"path": str(CORE_PATH.resolve()), "sha256": sha256_file(CORE_PATH)},
            },
            "output": {"path": str(output_path), "bytes": temporary.stat().st_size, "sha256": sha256_file(temporary), "recordsSha256": content_hash.hexdigest()},
            "counts": {"jsonMembers": json_member_count, "issuerJsonFiles": member_count, "profilesExamined": profiles_examined, "emptyCompanyFactFiles": empty_profiles, "issuerCiksWithFacts": len(issuer_ciks), "issuerCiksWithStateEvents": len(issuer_ciks_with_events), "candidateAvailabilityEvents": candidate_events, "emittedStateEvents": emitted_events, "unchangedTransitionsWithheld": unchanged_transitions_withheld, "initialUnavailableTransitionsWithheld": initial_unavailable_transitions_withheld, "normalizationAndSelection": dict(counters)},
            "dateRange": {"firstAsOf": first_as_of, "lastAsOf": last_as_of, "eventsByYear": {str(year): emitted_by_year[year] for year in sorted(emitted_by_year)}},
            "metricStatusCoverageOverEmittedEvents": {metric: {"available": count["available"], "missing": count["missing"], "conflict": count["conflict"]} for metric, count in metric_status_counts.items()},
            "availabilityPolicy": "Each included feature fact is usable only after the day following max(Company Facts filed date, verified SEC filing date, SEC acceptance calendar date, and period end), at noon UTC. FSDS SUB is the preferred source; a separately hash-pinned current SEC Company Submissions capture may fill an exact missing accession. Facts without one unique verified submission record remain quarantined. SEC acceptance is not proof of first public availability.",
            "rights": {"status": "sec_edgar_public_reuse_guidance_applies_with_exceptions_and_embedded_content_review", "source": "https://www.sec.gov/about/webmaster-frequently-asked-questions", "scope": "SEC Company Facts standard-tag feature research only; review embedded third-party filing content and intended redistribution separately"},
            "limitations": [
                "The Company Facts archive is a single current bulk snapshot containing historical accession observations, not preserved contemporaneous archive vintages; selected historical accessions need source-document/cross-dataset verification.",
                "Rows are issuer-level CIK states only. They do not establish historical listed-security identity, class-level shares, exchange membership, prices, corporate actions, terminal proceeds, or survivorship-safe stock outcomes.",
                "Only selected standard-taxonomy tags and explicit USD/share units are represented; unsupported tags, custom concepts, currencies, contexts, and conflicts remain unavailable.",
                "The event snapshots are raw issuer fundamentals, not Opportunity factor grades, normalized model features, scores, labels, or training-ready stock observations.",
                "SEC Company Facts is one data source. Cross-check key financial values against a second independent source before using them as research conclusions or production features.",
            ],
        }
        temporary_manifest.write_text(json.dumps(output_manifest, indent=2, ensure_ascii=False, allow_nan=False) + "\n", encoding="utf-8")
        temporary.replace(output_path)
        temporary_manifest.replace(output_manifest_path)
    except BaseException:
        temporary.unlink(missing_ok=True)
        temporary_manifest.unlink(missing_ok=True)
        raise
    return output_manifest


def acquire_lock(lock_path: Path) -> int:
    for _ in range(2):
        try:
            descriptor = os.open(lock_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            os.write(descriptor, json.dumps({"pid": os.getpid(), "startedAt": datetime.now(timezone.utc).isoformat()}).encode("utf-8"))
            os.fsync(descriptor)
            return descriptor
        except FileExistsError:
            try:
                lock = json.loads(lock_path.read_text(encoding="utf-8"))
                pid = int(lock["pid"])
            except Exception as error:
                raise RuntimeError(f"Feature-event build lock is unreadable; inspect {lock_path}") from error
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                lock_path.unlink(missing_ok=True)
                continue
            except PermissionError:
                raise RuntimeError(f"Feature-event build is owned by another process (PID {pid})")
            raise RuntimeError(f"Feature-event build is already running (PID {pid})")
    raise RuntimeError("Could not acquire feature-event build lock")


def materialize(archive_path: Path, archive_manifest_path: Path, output_path: Path,
                submission_dates: dict[str, dict] | None = None,
                fsds_date_source: dict | None = None) -> dict:
    if submission_dates is None or fsds_date_source is None:
        raise ValueError("A hash-verified SEC FSDS submission-date index is required")
    output_path = output_path.resolve()
    output_path.parent.mkdir(parents=True, exist_ok=True)
    lock_path = Path(str(output_path) + ".lock")
    lock_fd = acquire_lock(lock_path)
    os.close(lock_fd)
    try:
        manifest_path = Path(str(output_path) + ".manifest.json")
        temporary = output_path.with_suffix(output_path.suffix + ".part")
        temporary_manifest = Path(str(manifest_path) + ".part")
        if manifest_path.exists() and not output_path.exists():
            raise RuntimeError("A final manifest exists without its output; inspect the artifact pair before retrying")
        if output_path.exists() and manifest_path.exists():
            raise FileExistsError("Refusing to overwrite an existing feature-event artifact")
        if output_path.exists() and temporary_manifest.exists():
            try:
                interrupted_manifest = json.loads(temporary_manifest.read_text(encoding="utf-8"))
                output_info = interrupted_manifest.get("output") or {}
                if output_path.stat().st_size != output_info.get("bytes") or sha256_file(output_path) != output_info.get("sha256"):
                    raise ValueError("recovered output hash mismatch")
                if output_info.get("path") != str(output_path):
                    raise ValueError("recovered output path mismatch")
                temporary_manifest.replace(manifest_path)
                raise FileExistsError("Recovered the complete interrupted artifact manifest; audit the artifact before use")
            except FileExistsError:
                raise
            except Exception:
                output_path.unlink(missing_ok=True)
                temporary_manifest.unlink(missing_ok=True)
        elif output_path.exists():
            print("[sec-pit-feature-events] removing an unmanifested interrupted output before rebuild", file=sys.stderr, flush=True)
            output_path.unlink()
        # A stale partial is discarded only after taking the exclusive build lock.
        temporary.unlink(missing_ok=True)
        temporary_manifest.unlink(missing_ok=True)
        return _materialize_locked(archive_path, archive_manifest_path, output_path, submission_dates, fsds_date_source)
    finally:
        lock_path.unlink(missing_ok=True)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", required=True, type=Path, help="Verified SEC companyfacts.zip")
    parser.add_argument("--manifest", type=Path, help="Verified Company Facts download manifest")
    parser.add_argument("--fsds-archives", required=True, type=Path, help="Directory with hash-pinned SEC FSDS quarterly ZIPs")
    parser.add_argument("--fsds-manifest", required=True, type=Path, help="Manifest for the converted SEC FSDS archive")
    parser.add_argument("--sec-submissions-fallback", type=Path, help="Optional hash-pinned SEC Submissions date capture manifest for FSDS-missing accessions")
    parser.add_argument("--sec-submissions-audit", type=Path, help="Independent offline replay report required when using --sec-submissions-fallback")
    parser.add_argument("--output", required=True, type=Path, help="Immutable JSONL.GZ event history output")
    args = parser.parse_args()
    input_manifest = args.manifest or Path(str(args.input) + ".manifest.json")
    submission_dates, date_source = DATES.load_date_index(args.fsds_archives, args.fsds_manifest,
                                                          args.sec_submissions_fallback, args.sec_submissions_audit)
    result = materialize(args.input, input_manifest, args.output, submission_dates, date_source)
    print(json.dumps({"status": result["status"], "counts": result["counts"], "dateRange": result["dateRange"], "output": result["output"]}, ensure_ascii=False))


if __name__ == "__main__":
    main()
