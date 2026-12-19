#!/usr/bin/env python3
"""Independently audit emitted SEC PIT issuer feature-state events."""
from __future__ import annotations

import argparse
import gzip
import hashlib
import importlib.util
import json
from collections import Counter
from datetime import date, datetime
from decimal import Decimal, InvalidOperation
from pathlib import Path
import zipfile

CORE_PATH = Path(__file__).with_name("build-sec-pit-issuer-fundamentals.py")
SPEC = importlib.util.spec_from_file_location("sec_pit_issuer_fundamentals_audit", CORE_PATH)
if SPEC is None or SPEC.loader is None:
    raise RuntimeError("Unable to load SEC PIT metric schema")
CORE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(CORE)
DATES_PATH = Path(__file__).with_name("sec-fsds-date-index.py")
DATES_SPEC = importlib.util.spec_from_file_location("sec_fsds_date_index_auditor", DATES_PATH)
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


def timestamp(value: object) -> datetime:
    if not isinstance(value, str) or not value.endswith("Z"):
        raise ValueError("timestamp must be an explicit UTC Z timestamp")
    try:
        parsed = datetime.fromisoformat(value[:-1] + "+00:00")
    except ValueError as error:
        raise ValueError("invalid UTC timestamp") from error
    return parsed


def eligibility_timestamp(row: dict) -> str:
    return max(row["availableAt"], CORE.available_at(row["end"]))


def replay_events(archive_path: Path, stats: dict, submission_dates: dict[str, dict]):
    """Rebuild every state transition from the pinned source archive."""
    candidate_count = emitted = unchanged = initial_unavailable = quarantined_without_submission = 0
    ciks_with_events: set[int] = set()
    with zipfile.ZipFile(archive_path) as archive:
        infos = sorted((info for info in archive.infolist() if info.filename.lower().endswith(".json")), key=lambda info: info.filename)
        for info in infos:
            match = CORE.CIK_MEMBER.fullmatch(Path(info.filename).name)
            if not match:
                continue
            cik = int(match.group(1))
            payload = json.loads(archive.read(info), parse_float=CORE.Decimal)
            if payload == {}:
                continue
            payload_cik = payload.get("cik")
            if isinstance(payload_cik, str) and payload_cik.isdigit():
                payload_cik = int(payload_cik)
            if payload_cik is None:
                payload = {"cik": cik, **payload}
            elif payload_cik != cik:
                raise ValueError(f"source CIK mismatch during replay: {info.filename}")
            normalization_counters: Counter = Counter()
            normalized = CORE.normalized_rows(cik, payload.get("facts", {}), date.max, normalization_counters, submission_dates)
            quarantined_without_submission += normalization_counters["factsWithoutSecSubmissionMetadataQuarantined"]
            triggers: dict[str, list[dict]] = {}
            for rows in normalized.values():
                for fact in rows:
                    triggers.setdefault(eligibility_timestamp(fact), []).append(fact)
            for rows in triggers.values():
                rows.sort(key=lambda row: (row["taxonomy"], row["tag"], row["unit"], row.get("start") or "", row["end"], row["filed"], row["form"], row["accn"]))
            candidate_count += len(triggers)
            previous_signature = None
            for as_of in sorted(triggers):
                profile = CORE.build_profile_from_normalized_rows(cik, date.fromisoformat(as_of[:10]), normalized, Counter())
                metrics = profile["metrics"]
                signature = json.dumps(metrics, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False)
                if signature == previous_signature:
                    unchanged += 1
                    previous_signature = signature
                    continue
                has_metric = any(metric["status"] != "missing" for metric in metrics.values())
                if not has_metric and previous_signature is None:
                    initial_unavailable += 1
                    previous_signature = signature
                    continue
                profile.update({
                    "schemaVersion": "sec-pit-issuer-feature-state-v1",
                    "cik": cik,
                    "asOf": as_of,
                    "eventType": "selected_metric_state_change" if has_metric else "all_metrics_unavailable",
                    "availabilityPolicy": "Event time is the day after noon UTC following max(Company Facts filed date, SEC SUB filed date, SEC SUB accepted calendar date, period end); SEC acceptance is not proof of first public availability",
                    "triggerSources": [CORE.make_source(cik, fact["taxonomy"], fact["tag"], fact["unit"], fact) for fact in triggers[as_of]],
                })
                previous_signature = signature
                emitted += 1
                ciks_with_events.add(cik)
                yield profile
    stats.update({"candidateEvents": candidate_count, "emittedEvents": emitted,
                  "unchangedWithheld": unchanged, "initialUnavailableWithheld": initial_unavailable,
                  "ciksWithEvents": len(ciks_with_events),
                  "factsWithoutSecSubmissionMetadataQuarantined": quarantined_without_submission})


def audit(artifact: Path) -> dict:
    manifest_path = Path(str(artifact) + ".manifest.json")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if manifest.get("status") != "SEC_PIT_ISSUER_FEATURE_EVENTS_BUILT":
        raise ValueError("unexpected PIT feature-event manifest status")
    if manifest.get("trainingEligible") is not False:
        raise ValueError("issuer feature events must remain training-ineligible")
    output_spec = manifest.get("output") or {}
    if artifact.stat().st_size != output_spec.get("bytes") or sha256_file(artifact) != output_spec.get("sha256"):
        raise ValueError("output gzip byte count or hash does not match manifest")

    input_spec = manifest.get("input") or {}
    source_path = Path(input_spec["path"])
    source_manifest_path = Path(input_spec["sourceManifest"])
    if source_path.stat().st_size != input_spec.get("bytes") or sha256_file(source_path) != input_spec.get("sha256"):
        raise ValueError("verified Company Facts source archive changed")
    if sha256_file(source_manifest_path) != manifest.get("inputManifestSha256"):
        raise ValueError("Company Facts source manifest changed")
    source_manifest = json.loads(source_manifest_path.read_text(encoding="utf-8"))
    if source_manifest.get("status") != CORE.EXPECTED_ARCHIVE_STATUS or source_manifest.get("output", {}).get("sha256") != input_spec["sha256"]:
        raise ValueError("Company Facts input does not match verified acquisition manifest")
    for key in ("historyBuilder", "selectionBuilder"):
        builder = manifest.get("builders", {}).get(key) or {}
        builder_path = Path(builder.get("path", ""))
        if not builder_path.is_file() or sha256_file(builder_path) != builder.get("sha256"):
            raise ValueError(f"{key} source hash mismatch")
    fsds_source = manifest.get("fsdsSubmissionDateSource") or {}
    fsds_manifest_path = Path(fsds_source.get("manifestPath", ""))
    fsds_archives_dir = Path(fsds_source.get("archivesDirectory", ""))
    if not fsds_manifest_path.is_file() or not fsds_archives_dir.is_dir():
        raise ValueError("hash-pinned SEC FSDS submission date inputs are missing")
    fallback_spec = fsds_source.get("secSubmissionsFallback")
    fallback_manifest_path = Path(fallback_spec["manifestPath"]) if isinstance(fallback_spec, dict) else None
    fallback_audit_spec = fallback_spec.get("replayAudit") if isinstance(fallback_spec, dict) else None
    fallback_audit_path = Path(fallback_audit_spec["path"]) if isinstance(fallback_audit_spec, dict) else None
    submission_dates, actual_fsds_source = DATES.load_date_index(
        fsds_archives_dir, fsds_manifest_path, fallback_manifest_path, fallback_audit_path
    )
    if actual_fsds_source != fsds_source:
        raise ValueError("SEC FSDS submission date source metadata changed")
    rights = manifest.get("rights") or {}
    if rights.get("source") != "https://www.sec.gov/about/webmaster-frequently-asked-questions" or rights.get("status") != "sec_edgar_public_reuse_guidance_applies_with_exceptions_and_embedded_content_review":
        raise ValueError("qualified SEC reuse guidance is missing")

    content_hash = hashlib.sha256()
    rows_count = 0
    states_by_year: Counter = Counter()
    statuses: dict[str, Counter] = {metric: Counter() for metric in CORE.TAG_CONFIG}
    previous_key = None
    previous_states: dict[int, str] = {}
    first_as_of = last_as_of = None
    replay_stats: dict = {}
    expected_events = iter(replay_events(source_path, replay_stats, submission_dates))
    with gzip.open(artifact, "rb") as stream:
        for line_number, line in enumerate(stream, 1):
            content_hash.update(line)
            try:
                row = json.loads(line)
            except (json.JSONDecodeError, UnicodeDecodeError) as error:
                raise ValueError(f"invalid JSON at output line {line_number}") from error
            if not isinstance(row, dict) or row.get("schemaVersion") != "sec-pit-issuer-feature-state-v1":
                raise ValueError(f"invalid schema at output line {line_number}")
            if row.get("eventType") not in {"selected_metric_state_change", "all_metrics_unavailable"}:
                raise ValueError(f"invalid event kind at output line {line_number}")
            if any(key in row for key in ("ticker", "symbol", "entityName", "securityId", "score", "outcome")):
                raise ValueError(f"non-issuer feature field leaked into line {line_number}")
            cik = row.get("cik")
            if isinstance(cik, bool) or not isinstance(cik, int) or cik <= 0:
                raise ValueError(f"invalid CIK at line {line_number}")
            as_of = timestamp(row.get("asOf"))
            if (as_of.hour, as_of.minute, as_of.second, as_of.microsecond) != (12, 0, 0, 0):
                raise ValueError(f"PIT event timestamp is not conservative noon UTC at line {line_number}")
            event_date = as_of.date()
            key = (cik, as_of.isoformat())
            if previous_key is not None and key <= previous_key:
                raise ValueError(f"events are duplicated or not ordered at line {line_number}")
            previous_key = key
            metrics = row.get("metrics")
            if not isinstance(metrics, dict) or set(metrics) != set(CORE.TAG_CONFIG):
                raise ValueError(f"metric schema mismatch at line {line_number}")
            for metric, expected in CORE.TAG_CONFIG.items():
                record = metrics[metric]
                if not isinstance(record, dict) or record.get("status") not in {"available", "missing", "conflict"}:
                    raise ValueError(f"invalid {metric} status at line {line_number}")
                if record.get("unit") != expected[0]:
                    raise ValueError(f"invalid {metric} unit at line {line_number}")
                sources = record.get("sources")
                if not isinstance(sources, list):
                    raise ValueError(f"invalid {metric} source list at line {line_number}")
                if record["status"] == "missing":
                    if record.get("value") is not None or sources:
                        raise ValueError(f"missing {metric} must have null value and no sources at line {line_number}")
                    statuses[metric]["missing"] += 1
                    continue
                if not sources:
                    raise ValueError(f"sourced {metric} has no lineage at line {line_number}")
                if record["status"] == "available":
                    try:
                        value = Decimal(str(record.get("value")))
                    except (InvalidOperation, ValueError) as error:
                        raise ValueError(f"invalid numeric {metric} value at line {line_number}") from error
                    if not value.is_finite():
                        raise ValueError(f"non-finite {metric} value at line {line_number}")
                    available = timestamp(record.get("availableAt"))
                    if available > as_of:
                        raise ValueError(f"future {metric} availability at line {line_number}")
                    period_end = record.get("periodEnd")
                    if not CORE.valid_date(period_end) or date.fromisoformat(period_end) > event_date:
                        raise ValueError(f"future/invalid {metric} period end at line {line_number}")
                    if record.get("periodStart") is not None and (not CORE.valid_date(record["periodStart"]) or record["periodStart"] > period_end):
                        raise ValueError(f"invalid {metric} period start at line {line_number}")
                    if record.get("method") is None:
                        raise ValueError(f"available {metric} lacks selection method at line {line_number}")
                    statuses[metric]["available"] += 1
                else:
                    if record.get("value") is not None or len(sources) < 2:
                        raise ValueError(f"conflicted {metric} must be null with all conflicting sources at line {line_number}")
                    statuses[metric]["conflict"] += 1
                for source in sources:
                    if not isinstance(source, dict) or not CORE.ACCESSION_RE.fullmatch(str(source.get("accession", ""))):
                        raise ValueError(f"invalid {metric} source accession at line {line_number}")
                    if source.get("unit") != expected[0] or not CORE.valid_date(source.get("filedDate")):
                        raise ValueError(f"invalid {metric} source unit/filed date at line {line_number}")
                    if source.get("taxonomy") not in CORE.TAXONOMY_PRIORITY or source.get("tag") not in expected[2]:
                        raise ValueError(f"unsupported {metric} taxonomy/tag at line {line_number}")
                    allowed_forms = CORE.ANNUAL_FORMS | CORE.INTERIM_FORMS if expected[1] == "duration" else CORE.INSTANT_FORMS
                    if source.get("form") not in allowed_forms:
                        raise ValueError(f"invalid {metric} source form at line {line_number}")
                    source_available = timestamp(source.get("availableAtConservativeUtc"))
                    if source_available > as_of or not CORE.valid_date(source.get("availabilityBoundDate")) or source.get("availableAtConservativeUtc") != CORE.available_at(source["availabilityBoundDate"]):
                        raise ValueError(f"future source availability in {metric} at line {line_number}")
                    sec_filed = source.get("secFiledDate")
                    sec_accepted = source.get("secAcceptedDate")
                    if not CORE.valid_date(sec_filed) or not CORE.valid_date(sec_accepted):
                        raise ValueError(f"missing SEC submission dates in {metric} at line {line_number}")
                    expected_bound = max(source["filedDate"], sec_filed, sec_accepted)
                    if source["availabilityBoundDate"] != expected_bound:
                        raise ValueError(f"source availability bound is not the max input date in {metric} at line {line_number}")
                    source_end = source.get("periodEnd")
                    if not CORE.valid_date(source_end) or date.fromisoformat(source_end) > event_date:
                        raise ValueError(f"future source period end in {metric} at line {line_number}")
                    if source.get("periodStart") is not None and (not CORE.valid_date(source["periodStart"]) or source["periodStart"] > source_end):
                        raise ValueError(f"invalid source period start in {metric} at line {line_number}")
                    if expected[1] == "duration" and (source.get("periodStart") is None or source["periodStart"] >= source_end):
                        raise ValueError(f"duration source lacks an exact nonempty period in {metric} at line {line_number}")
                    if expected[1] == "instant" and source.get("periodStart") is not None:
                        raise ValueError(f"instant source contains a duration start in {metric} at line {line_number}")
                    if source.get("sourceUrl") != f"https://www.sec.gov/Archives/edgar/data/{cik}/{source['accession'].replace('-', '')}/":
                        raise ValueError(f"source URL does not match CIK/accession in {metric} at line {line_number}")
                if record["status"] == "available":
                    if record.get("availableAt") != max(source["availableAtConservativeUtc"] for source in sources):
                        raise ValueError(f"available {metric} timestamp disagrees with source lineage at line {line_number}")
                    if record.get("periodEnd") != max(source["periodEnd"] for source in sources):
                        raise ValueError(f"available {metric} period end disagrees with source lineage at line {line_number}")
            trigger_sources = row.get("triggerSources")
            if not isinstance(trigger_sources, list) or not trigger_sources:
                raise ValueError(f"event trigger lineage is missing at line {line_number}")
            trigger_times = set()
            valid_tags = {tag for _, _, tags in CORE.TAG_CONFIG.values() for tag in tags}
            for source in trigger_sources:
                if not isinstance(source, dict) or not CORE.ACCESSION_RE.fullmatch(str(source.get("accession", ""))):
                    raise ValueError(f"invalid trigger accession at line {line_number}")
                if source.get("taxonomy") not in CORE.TAXONOMY_PRIORITY or source.get("tag") not in valid_tags:
                    raise ValueError(f"invalid trigger taxonomy/tag at line {line_number}")
                if not CORE.valid_date(source.get("filedDate")) or source.get("availableAtConservativeUtc") != CORE.available_at(source.get("availabilityBoundDate", "")):
                    raise ValueError(f"invalid trigger availability at line {line_number}")
                if not CORE.valid_date(source.get("secFiledDate")) or not CORE.valid_date(source.get("secAcceptedDate")) or source.get("availabilityBoundDate") != max(source["filedDate"], source["secFiledDate"], source["secAcceptedDate"]):
                    raise ValueError(f"invalid trigger SEC date lineage at line {line_number}")
                if source.get("sourceUrl") != f"https://www.sec.gov/Archives/edgar/data/{cik}/{source['accession'].replace('-', '')}/":
                    raise ValueError(f"trigger URL does not match CIK/accession at line {line_number}")
                trigger_available = timestamp(source["availableAtConservativeUtc"])
                trigger_end = source.get("periodEnd")
                if trigger_available > as_of or not CORE.valid_date(trigger_end) or date.fromisoformat(trigger_end) > event_date:
                    raise ValueError(f"future trigger availability/period at line {line_number}")
                trigger_times.add(max(trigger_available, timestamp(CORE.available_at(trigger_end))))
            if as_of not in trigger_times:
                raise ValueError(f"event time is not an eligible trigger fact cutoff at line {line_number}")
            has_metric = any(metric["status"] != "missing" for metric in metrics.values())
            expected_kind = "selected_metric_state_change" if has_metric else "all_metrics_unavailable"
            if row["eventType"] != expected_kind:
                raise ValueError(f"event kind does not match metric state at line {line_number}")
            state_signature = json.dumps(metrics, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False)
            if previous_states.get(cik) == state_signature:
                raise ValueError(f"redundant unchanged issuer state at line {line_number}")
            previous_states[cik] = state_signature
            replayed_row = next(expected_events, None)
            if replayed_row != row:
                raise ValueError(f"line {line_number} differs from a full replay of the pinned archive")
            rows_count += 1
            states_by_year[event_date.year] += 1
            first_as_of = row["asOf"] if first_as_of is None else min(first_as_of, row["asOf"])
            last_as_of = row["asOf"] if last_as_of is None else max(last_as_of, row["asOf"])
    if next(expected_events, None) is not None:
        raise ValueError("output omits state events found during source-archive replay")
    if content_hash.hexdigest() != output_spec.get("recordsSha256"):
        raise ValueError("uncompressed record hash mismatch")
    if rows_count != (manifest.get("counts") or {}).get("emittedStateEvents"):
        raise ValueError("emitted event count does not match manifest")
    expected_range = manifest.get("dateRange") or {}
    if first_as_of != expected_range.get("firstAsOf") or last_as_of != expected_range.get("lastAsOf"):
        raise ValueError("event date range does not match manifest")
    expected_years = {str(year): count for year, count in states_by_year.items()}
    if expected_years != expected_range.get("eventsByYear"):
        raise ValueError("events by year do not match manifest")
    if len(previous_states) != (manifest.get("counts") or {}).get("issuerCiksWithStateEvents"):
        raise ValueError("issuer CIK count does not match manifest")
    for key, expected_count in {
        "candidateAvailabilityEvents": replay_stats.get("candidateEvents"),
        "emittedStateEvents": replay_stats.get("emittedEvents"),
        "unchangedTransitionsWithheld": replay_stats.get("unchangedWithheld"),
        "initialUnavailableTransitionsWithheld": replay_stats.get("initialUnavailableWithheld"),
        "issuerCiksWithStateEvents": replay_stats.get("ciksWithEvents"),
        "factsWithoutSecSubmissionMetadataQuarantined": replay_stats.get("factsWithoutSecSubmissionMetadataQuarantined"),
    }.items():
        stored_count = manifest.get("counts", {}).get("normalizationAndSelection", {}).get(key, 0) if key == "factsWithoutSecSubmissionMetadataQuarantined" else manifest.get("counts", {}).get(key)
        if stored_count != expected_count:
            raise ValueError(f"replayed {key} differs from manifest: {expected_count} != {stored_count}")
    coverage_manifest = manifest.get("metricStatusCoverageOverEmittedEvents") or {}
    for metric, counts in statuses.items():
        actual = {status: counts[status] for status in ("available", "missing", "conflict")}
        if actual != coverage_manifest.get(metric):
            raise ValueError(f"{metric} status coverage does not match manifest")
    return {"status": "SEC_PIT_ISSUER_FEATURE_EVENTS_REPLAY_AUDIT_PASSED", "events": rows_count,
            "issuerCiks": len(previous_states), "firstAsOf": first_as_of, "lastAsOf": last_as_of,
            "eventsByYear": dict(sorted(states_by_year.items())),
            "outputSha256": output_spec["sha256"],
            "metricStatusCoverageOverEmittedEvents": {metric: dict(counts) for metric, counts in statuses.items()}}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", required=True, type=Path, help="Issuer feature-event JSONL.GZ")
    args = parser.parse_args()
    print(json.dumps(audit(args.input.resolve()), ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
