#!/usr/bin/env python3
"""Cross-check selected Company Facts source observations against SEC FSDS.

This compares two SEC-published representations of the same filings. It is a
consistency check, not an independent vendor/source validation or rights grant.
"""
from __future__ import annotations

import argparse
import gzip
import hashlib
import importlib.util
import json
import zipfile
from collections import Counter, defaultdict
from datetime import date, datetime, timezone
from decimal import Decimal, InvalidOperation
from pathlib import Path

CORE_PATH = Path(__file__).with_name("build-sec-pit-issuer-fundamentals.py")
SPEC = importlib.util.spec_from_file_location("sec_pit_issuer_fundamentals_reconcile", CORE_PATH)
if SPEC is None or SPEC.loader is None:
    raise RuntimeError("Unable to load SEC Company Facts metric rules")
CORE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(CORE)

def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def verified_input(path: Path, manifest_path: Path, valid_status: set[str]) -> dict:
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if manifest.get("status") not in valid_status:
        raise ValueError(f"unexpected source status in {manifest_path}")
    spec = manifest.get("output") or {}
    if path.stat().st_size != spec.get("bytes") or sha256_file(path) != spec.get("sha256"):
        raise ValueError(f"source file hash/size mismatch: {path}")
    return manifest


def fact_key(cik: int, source: dict) -> tuple:
    return (cik, source["taxonomy"], source["tag"], source["unit"], source["form"], source["accession"], source.get("periodStart"), source["periodEnd"], source["filedDate"])


def expected_qtrs(key: tuple) -> int:
    start, end = key[6], key[7]
    if start is None:
        return 0
    days = (date.fromisoformat(end) - date.fromisoformat(start)).days
    if days <= 0:
        raise ValueError("duration source has invalid exact period dates")
    return int(round(days / (365.2425 / 4)))


def read_event_sources(events_path: Path) -> tuple[dict, Counter]:
    sources: dict[tuple, dict] = {}
    event_counts: Counter = Counter()
    with gzip.open(events_path, "rt", encoding="utf-8") as stream:
        for line_number, line in enumerate(stream, 1):
            row = json.loads(line)
            event_counts["eventsRead"] += 1
            for metric, record in row.get("metrics", {}).items():
                if record.get("status") not in {"available", "conflict"}:
                    continue
                for source in record.get("sources", []):
                    key = fact_key(row["cik"], source)
                    item = sources.setdefault(key, {"metrics": set(), "availableUse": False, "conflictUse": False})
                    item["metrics"].add(metric)
                    item["availableUse"] |= record["status"] == "available"
                    item["conflictUse"] |= record["status"] == "conflict"
    return sources, event_counts


def load_companyfact_source_values(archive_path: Path, sources: dict) -> tuple[dict, Counter]:
    keys_by_cik: dict[int, set] = defaultdict(set)
    keys_by_concept: dict[int, dict[tuple[str, str, str], set]] = defaultdict(lambda: defaultdict(set))
    for key in sources:
        cik, taxonomy, tag, unit = key[:4]
        keys_by_cik[cik].add(key)
        keys_by_concept[cik][(taxonomy, tag, unit)].add(key)
    values: dict[tuple, set[Decimal]] = {key: set() for key in sources}
    counters: Counter = Counter()
    with zipfile.ZipFile(archive_path) as archive:
        for info in archive.infolist():
            match = CORE.CIK_MEMBER.fullmatch(Path(info.filename).name)
            if not match:
                continue
            cik = int(match.group(1))
            if cik not in keys_by_cik:
                continue
            payload = json.loads(archive.read(info), parse_float=Decimal)
            facts = payload.get("facts", {}) if isinstance(payload, dict) else {}
            for (taxonomy, tag, unit), keys in keys_by_concept[cik].items():
                observations = (((facts.get(taxonomy) or {}).get(tag) or {}).get("units") or {}).get(unit) or []
                by_identity = {(key[5], key[6], key[7], key[8], key[4]): key for key in keys}
                for row in observations:
                    identity = (row.get("accn"), row.get("start"), row.get("end"), row.get("filed"), row.get("form"))
                    key = by_identity.get(identity)
                    if key is None:
                        continue
                    try:
                        value = Decimal(str(row.get("val")))
                    except (InvalidOperation, ValueError):
                        counters["invalidCompanyFactValues"] += 1
                        continue
                    if value.is_finite():
                        values[key].add(value)
                        counters["companyFactsObservationsFound"] += 1
    for key, candidates in values.items():
        if not candidates:
            counters["selectedCompanyFactsSourcesMissing"] += 1
        elif len(candidates) > 1:
            counters["selectedCompanyFactsSourcesWithMultipleValues"] += 1
            if sources[key]["availableUse"]:
                raise ValueError(f"An available selected source has multiple raw Company Facts values: {key}")
        else:
            counters["selectedCompanyFactsSourcesVerified"] += 1
    missing = [key for key, candidates in values.items() if not candidates]
    if missing:
        raise ValueError(f"Event artifact references {len(missing)} facts absent from the hash-pinned Company Facts archive; first key: {missing[0]}")
    return values, counters


def reconcile(events_path: Path, events_manifest_path: Path, companyfacts_path: Path,
              companyfacts_manifest_path: Path, fsds_path: Path, fsds_manifest_path: Path,
              output_path: Path) -> dict:
    events_manifest = json.loads(events_manifest_path.read_text(encoding="utf-8"))
    if events_manifest.get("status") != "SEC_PIT_ISSUER_FEATURE_EVENTS_BUILT":
        raise ValueError("event manifest is not a completed SEC PIT feature-event build")
    if sha256_file(events_path) != events_manifest.get("output", {}).get("sha256"):
        raise ValueError("event artifact hash does not match its manifest")
    companyfacts_manifest = verified_input(companyfacts_path, companyfacts_manifest_path, {CORE.EXPECTED_ARCHIVE_STATUS})
    if companyfacts_manifest["output"]["sha256"] != events_manifest.get("input", {}).get("sha256"):
        raise ValueError("feature events and Company Facts archive do not share the same input hash")
    fsds_manifest = verified_input(fsds_path, fsds_manifest_path, {"SEC_FSDS_PIT_FACTS_NORMALIZED_WITH_ORPHANS"})
    if not (fsds_manifest.get("coverage") or {}).get("completeWithinRange"):
        raise ValueError("FSDS coverage is incomplete")

    sources, event_counts = read_event_sources(events_path)
    raw_values, company_counts = load_companyfact_source_values(companyfacts_path, sources)
    base_lookup: dict[tuple, set[tuple]] = defaultdict(set)
    accession_lookup: dict[tuple, set[tuple]] = defaultdict(set)
    concept_lookup: dict[tuple, set[tuple]] = defaultdict(set)
    unit_form_lookup: dict[tuple, set[tuple]] = defaultdict(set)
    for key in sources:
        cik, taxonomy, tag, unit, form, accession, start, end, filed = key
        accession_lookup[(cik, accession)].add(key)
        concept_lookup[(cik, accession, taxonomy, tag)].add(key)
        unit_form_lookup[(cik, accession, taxonomy, tag, unit, form)].add(key)
        base_lookup[(cik, taxonomy, tag, unit, form, accession, expected_qtrs(key))].add(key)
    fsds_exact_values: dict[tuple, set[Decimal]] = {key: set() for key in sources}
    fsds_variant_values: dict[tuple, set[Decimal]] = {key: set() for key in sources}
    fsds_variant_ends: dict[tuple, set[str]] = defaultdict(set)
    fsds_ambiguous_exact_period_keys: set[tuple] = set()
    fsds_ambiguous_variant_keys: set[tuple] = set()
    fsds_seen_accession: set[tuple] = set()
    fsds_seen_concept: set[tuple] = set()
    fsds_seen_unit_form: set[tuple] = set()
    fsds_seen_consolidated: set[tuple] = set()
    fsds_seen_duration: set[tuple] = set()
    fsds_filed_dates_by_accession: dict[tuple[int, str], set[str]] = defaultdict(set)
    fsds_invalid_filed_date_accessions: set[tuple[int, str]] = set()
    fsds_counters: Counter = Counter()
    with gzip.open(fsds_path, "rt", encoding="utf-8") as stream:
        for line_number, line in enumerate(stream, 1):
            try:
                row = json.loads(line)
            except json.JSONDecodeError as error:
                raise ValueError(f"invalid FSDS JSON line {line_number}") from error
            version = str(row.get("taxonomyVersion") or "")
            taxonomy = version.split("/", 1)[0]
            try:
                qtrs = int(row.get("quarters"))
                value = Decimal(str(row.get("value")))
            except (TypeError, ValueError, InvalidOperation):
                fsds_counters["invalidCandidateRows"] += 1
                continue
            if not value.is_finite():
                fsds_counters["invalidCandidateRows"] += 1
                continue
            cik, accession = row.get("cik"), row.get("accession")
            if (cik, accession) not in accession_lookup:
                continue
            fsds_seen_accession.add((cik, accession))
            # SUB metadata is accession-level and is the filing date used by
            # the SEC FSDS converter. Capture it before concept/context filters
            # so date parity is checked even when a selected tag has no usable
            # numeric FSDS candidate.
            if row.get("sourceJoinStatus") == "MATCHED_SUB":
                filed_date = row.get("filedDate")
                if isinstance(filed_date, str):
                    try:
                        date.fromisoformat(filed_date)
                    except ValueError:
                        fsds_counters["invalidFiledDates"] += 1
                        fsds_invalid_filed_date_accessions.add((cik, accession))
                    else:
                        fsds_filed_dates_by_accession[(cik, accession)].add(filed_date)
                else:
                    fsds_counters["missingFiledDates"] += 1
                    fsds_invalid_filed_date_accessions.add((cik, accession))
            concept_key = (cik, accession, taxonomy, row.get("tag"))
            if concept_key not in concept_lookup:
                continue
            fsds_seen_concept.add(concept_key)
            unit_form_key = (cik, accession, taxonomy, row.get("tag"), row.get("unit"), row.get("form"))
            if unit_form_key not in unit_form_lookup:
                continue
            fsds_seen_unit_form.add(unit_form_key)
            if row.get("sourceJoinStatus") != "MATCHED_SUB":
                fsds_counters["matchingOrphanRowsExcluded"] += 1
                continue
            if row.get("segments") not in (None, "") or row.get("coRegistrantReference") not in (None, ""):
                fsds_counters["matchingDimensionedRowsExcluded"] += 1
                continue
            fsds_seen_consolidated.add(unit_form_key)
            base_key = (cik, taxonomy, row.get("tag"), row.get("unit"), row.get("form"), accession, qtrs)
            base_candidates = base_lookup.get(base_key, set())
            if not base_candidates:
                continue
            fsds_seen_duration.add(unit_form_key)
            try:
                row_end = date.fromisoformat(row.get("periodEnd"))
            except (TypeError, ValueError):
                fsds_counters["invalidCandidatePeriodEnds"] += 1
                continue
            exact_candidates = [key for key in base_candidates if date.fromisoformat(key[7]) == row_end]
            if len(exact_candidates) > 1:
                fsds_ambiguous_exact_period_keys.update(exact_candidates)
                fsds_counters["ambiguousCandidateRowsAcrossDurationContexts"] += 1
                continue
            if len(exact_candidates) == 1:
                key = exact_candidates[0]
                fsds_exact_values[key].add(value)
                fsds_counters["candidateRowsMatchedToSourceKey"] += 1
                continue
            variant_candidates = [key for key in base_candidates if 0 < abs((row_end - date.fromisoformat(key[7])).days) <= 3]
            if len(variant_candidates) > 1:
                fsds_ambiguous_variant_keys.update(variant_candidates)
                fsds_counters["ambiguousCandidateRowsAcrossDurationContexts"] += 1
                continue
            if len(variant_candidates) == 1:
                key = variant_candidates[0]
                fsds_variant_values[key].add(value)
                fsds_variant_ends[key].add(row_end.isoformat())
                fsds_counters["candidateRowsMatchedToSourceKey"] += 1
                fsds_counters["periodEndVariantRowsFound"] += 1

    filed_date_parity: Counter = Counter()
    filed_date_mismatch_examples = []
    for key in sources:
        cik, _, _, _, _, accession, _, _, company_filed_date = key
        fsds_dates = fsds_filed_dates_by_accession.get((cik, accession), set())
        if (cik, accession) in fsds_invalid_filed_date_accessions:
            filed_date_parity["invalidOrMissingFsdsFilingDateRow"] += 1
            if len(filed_date_mismatch_examples) < 25:
                filed_date_mismatch_examples.append({"cik": cik, "accession": accession, "companyFactsFiledDate": company_filed_date, "fsdsFiledDates": sorted(fsds_dates), "result": "invalid_or_missing_fsds_filing_date_row"})
        elif not fsds_dates:
            filed_date_parity["missingFsdsFilingDate"] += 1
        elif len(fsds_dates) > 1:
            filed_date_parity["ambiguousFsdsFilingDate"] += 1
            if len(filed_date_mismatch_examples) < 25:
                filed_date_mismatch_examples.append({"cik": cik, "accession": accession, "companyFactsFiledDate": company_filed_date, "fsdsFiledDates": sorted(fsds_dates), "result": "ambiguous_fsds_filing_date"})
        elif next(iter(fsds_dates)) != company_filed_date:
            filed_date_parity["mismatchedFiledDate"] += 1
            if len(filed_date_mismatch_examples) < 25:
                filed_date_mismatch_examples.append({"cik": cik, "accession": accession, "companyFactsFiledDate": company_filed_date, "fsdsFiledDate": next(iter(fsds_dates), None), "result": "mismatched_filed_date"})
        else:
            filed_date_parity["matchedFiledDate"] += 1

    by_metric: dict[str, Counter] = defaultdict(Counter)
    by_form: dict[str, Counter] = defaultdict(Counter)
    over_one_pct_examples = []
    other_difference_examples = []
    outcome_counts: Counter = Counter()
    for key in sources:
        values = fsds_exact_values[key] or fsds_variant_values[key]
        period_variant = not fsds_exact_values[key] and bool(fsds_variant_values[key])
        company_values = raw_values[key]
        metrics = sources[key]["metrics"]
        if len(company_values) != 1:
            result = "companyfacts_source_ambiguous"
            outcome_counts[result] += 1
            for metric in metrics:
                by_metric[metric][result] += 1
            by_form[key[4]][result] += 1
            continue
        company_value = next(iter(company_values))
        if key in fsds_ambiguous_exact_period_keys or (not fsds_exact_values[key] and key in fsds_ambiguous_variant_keys):
            result = "ambiguous_companyfacts_duration_context_for_fsds_candidate"
            outcome_counts[result] += 1
            for metric in metrics:
                by_metric[metric][result] += 1
            by_form[key[4]][result] += 1
            continue
        if not values:
            unit_form = (key[0], key[5], key[1], key[2], key[3], key[4])
            if (key[0], key[5]) not in fsds_seen_accession:
                result = "no_fsds_accession"
            elif (key[0], key[5], key[1], key[2]) not in fsds_seen_concept:
                result = "no_fsds_concept_tag"
            elif unit_form not in fsds_seen_unit_form:
                result = "unit_or_form_mismatch"
            elif unit_form not in fsds_seen_consolidated:
                result = "only_dimensioned_or_unmatched_fsds_rows"
            elif unit_form not in fsds_seen_duration:
                result = "duration_context_mismatch"
            else:
                result = "period_end_mismatch_over_3_days"
            outcome_counts[result] += 1
            for metric in metrics:
                by_metric[metric][result] += 1
            by_form[key[4]][result] += 1
            continue
        if len(values) > 1:
            result = "ambiguous_multiple_fsds_values"
            outcome_counts[result] += 1
            for metric in metrics:
                by_metric[metric][result] += 1
            by_form[key[4]][result] += 1
            continue
        fsds_value = next(iter(values))
        denominator = max(abs(company_value), abs(fsds_value))
        difference_pct = Decimal(0) if denominator == 0 else abs(company_value - fsds_value) / denominator * 100
        comparison = "exact" if difference_pct == 0 else "within_1pct" if difference_pct <= 1 else "over_1pct"
        candidate_comparison = {
            "exact": "candidate_value_equal",
            "within_1pct": "candidate_value_within_1pct",
            "over_1pct": "candidate_value_over_1pct",
        }[comparison]
        result = f"period_end_variant_{candidate_comparison}" if period_variant else f"exact_end_{candidate_comparison}"
        outcome_counts[result] += 1
        for metric in metrics:
            by_metric[metric][result] += 1
        by_form[key[4]][result] += 1
        if difference_pct > 0 or period_variant:
            example = {"cik": key[0], "taxonomy": key[1], "tag": key[2], "unit": key[3], "form": key[4], "accession": key[5], "periodStart": key[6], "companyFactsPeriodEnd": key[7], "fsdsPeriodEnd": sorted(fsds_variant_ends[key])[0] if period_variant and fsds_variant_ends[key] else key[7], "companyFactsValue": str(company_value), "fsdsValue": str(fsds_value), "differencePct": str(difference_pct), "periodEndVariant": period_variant}
            if difference_pct > 1 and len(over_one_pct_examples) < 25:
                over_one_pct_examples.append(example)
            elif len(other_difference_examples) < 25:
                other_difference_examples.append(example)

    discrepancy_examples = (over_one_pct_examples + other_difference_examples)[:25]

    output_path = output_path.resolve()
    manifest_path = Path(str(output_path) + ".manifest.json")
    temporary = output_path.with_suffix(output_path.suffix + ".part")
    temporary_manifest = Path(str(manifest_path) + ".part")
    output_path.parent.mkdir(parents=True, exist_ok=True)
    report = {
        "status": "SEC_COMPANYFACTS_FSDS_RECONCILIATION_COMPLETE",
        "generatedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "scope": "Selected source facts in issuer CIK-level Company Facts state events, compared with candidate unsegmented SEC FSDS facts by CIK/accession/taxonomy/tag/unit/form, exact period end or <=3-day variant, and approximate quarters.",
        "sourceRelationship": "Two SEC-published representations of the same filings; this is an internal consistency check, not independent issuer data-source verification or a contemporaneous archive-vintage proof.",
        "interpretation": "FSDS does not contain exact duration start dates. Approximate qtrs plus period end cannot always identify the same XBRL duration context; numeric candidate differences are not confirmed source-fact discrepancies and require filing-context review.",
        "filedDateParity": {
            "status": "passed" if filed_date_parity["matchedFiledDate"] == len(sources) else "failed",
            "pitQualificationBlocked": filed_date_parity["matchedFiledDate"] != len(sources),
            "counts": {**dict(filed_date_parity), "selectedSourceKeys": len(sources)},
            "examples": filed_date_mismatch_examples,
            "policy": "Every selected Company Facts source key must have exactly one matched SEC SUB filedDate for the same CIK/accession, and the dates must agree. Missing, ambiguous, or mismatched dates block point-in-time qualification.",
        },
        "reconciliationBuilder": {"path": str(Path(__file__).resolve()), "sha256": sha256_file(Path(__file__).resolve())},
        "inputs": {
            "eventArtifact": {"path": str(events_path.resolve()), "sha256": events_manifest["output"]["sha256"], "manifestSha256": sha256_file(events_manifest_path)},
            "companyFacts": {"path": str(companyfacts_path.resolve()), "sha256": companyfacts_manifest["output"]["sha256"], "manifestSha256": sha256_file(companyfacts_manifest_path)},
            "fsds": {"path": str(fsds_path.resolve()), "sha256": fsds_manifest["output"]["sha256"], "manifestSha256": sha256_file(fsds_manifest_path)},
        },
        "matchingPolicy": "Exact CIK, accession, taxonomy, tag, unit, form, exact period end or separately reported <=3-day variant, and rounded qtrs candidate from exact Company Facts duration. FSDS qtrs is coarse and never creates a start date or proves an exact duration-context match. Empty segments and no co-registrant only. Candidate value difference percent uses abs(A-B)/max(abs(A),abs(B)); over 1 percent is surfaced for review.",
        "counts": {"uniqueSelectedSourceKeys": len(sources), "eventRowsRead": event_counts["eventsRead"], "outcomes": dict(outcome_counts), "companyFactsLookup": dict(company_counts), "fsdsCandidateScan": dict(fsds_counters)},
        "byMetric": {metric: dict(counts) for metric, counts in sorted(by_metric.items())},
        "byForm": {form: dict(counts) for form, counts in sorted(by_form.items())},
        "numericCandidateDifferenceExamples": discrepancy_examples,
        "limitations": [
            "Company Facts and FSDS both originate from SEC filings; agreement is not independent third-party corroboration.",
            "Numeric value parity does not qualify point-in-time availability unless filedDateParity.status is passed; date mismatches, ambiguous dates, or missing dates explicitly block PIT qualification.",
            "FSDS qtrs is a rounded duration count and is used only to select a comparable candidate, never to create an exact period start.",
            "Only selected standard concepts in unsegmented, non-co-registrant FSDS rows can be compared; no match is not proof the Company Facts observation is wrong.",
            "The check does not validate permanent security identity, historical listing membership, market-data rights, prices, terminal proceeds, or return labels.",
        ],
    }
    if manifest_path.exists():
        raise FileExistsError("Refusing to overwrite an existing reconciliation report")
    if temporary.exists():
        raise FileExistsError("An interrupted report temporary exists; inspect it before retrying")
    if output_path.exists():
        try:
            existing = json.loads(output_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as error:
            raise FileExistsError("An existing output is not a recoverable reconciliation report") from error
        if existing.get("status") != report["status"] or existing.get("inputs") != report["inputs"]:
            raise FileExistsError("Refusing to overwrite an existing reconciliation report with different inputs")
        if temporary_manifest.exists():
            recovery_manifest = json.loads(temporary_manifest.read_text(encoding="utf-8"))
            spec = recovery_manifest.get("output", {})
            if recovery_manifest.get("status") != report["status"] or spec.get("bytes") != output_path.stat().st_size or spec.get("sha256") != sha256_file(output_path):
                raise ValueError("Interrupted reconciliation manifest does not verify the existing output")
            temporary_manifest.replace(manifest_path)
            return existing
        temporary_manifest.write_text(json.dumps({"status": report["status"], "output": {"path": str(output_path), "bytes": output_path.stat().st_size, "sha256": sha256_file(output_path)}}, indent=2) + "\n", encoding="utf-8")
        temporary_manifest.replace(manifest_path)
        return existing
    if temporary_manifest.exists():
        raise FileExistsError("An interrupted manifest temporary exists without its report; inspect it before retrying")
    try:
        temporary.write_text(json.dumps(report, indent=2, ensure_ascii=False, allow_nan=False) + "\n", encoding="utf-8")
        temporary_manifest.write_text(json.dumps({"status": report["status"], "output": {"path": str(output_path), "bytes": temporary.stat().st_size, "sha256": sha256_file(temporary)}}, indent=2) + "\n", encoding="utf-8")
        temporary.replace(output_path)
        temporary_manifest.replace(manifest_path)
    except BaseException:
        temporary.unlink(missing_ok=True)
        temporary_manifest.unlink(missing_ok=True)
        raise
    return report


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--events", required=True, type=Path)
    parser.add_argument("--events-manifest", type=Path)
    parser.add_argument("--companyfacts", required=True, type=Path)
    parser.add_argument("--companyfacts-manifest", type=Path)
    parser.add_argument("--fsds", required=True, type=Path)
    parser.add_argument("--fsds-manifest", type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    result = reconcile(args.events, args.events_manifest or Path(str(args.events) + ".manifest.json"),
                       args.companyfacts, args.companyfacts_manifest or Path(str(args.companyfacts) + ".manifest.json"),
                       args.fsds, args.fsds_manifest or Path(str(args.fsds) + ".manifest.json"), args.output)
    print(json.dumps({"status": result["status"], "counts": result["counts"], "byMetric": result["byMetric"], "output": str(args.output)}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
