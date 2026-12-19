#!/usr/bin/env python3
"""Build a conservative issuer-level PIT fundamentals sidecar from SEC bulk facts.

The output is keyed only by CIK and as-of date. It contains no ticker, share
class, price, valuation, recommendation, probability, or stock-performance label.
"""
from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import re
import sys
import zipfile
from collections import Counter, defaultdict
from datetime import date, datetime, time, timedelta, timezone
from decimal import Decimal, InvalidOperation
from pathlib import Path

TAXONOMY_PRIORITY = {"us-gaap": 0, "ifrs-full": 1, "dei": 2}
ANNUAL_FORMS = {"10-K", "10-K/A", "20-F", "20-F/A", "40-F", "40-F/A"}
INTERIM_FORMS = {"10-Q", "10-Q/A", "6-K", "6-K/A"}
INSTANT_FORMS = ANNUAL_FORMS | INTERIM_FORMS
FORM_PRECEDENCE = {"10-K/A": 8, "10-K": 7, "20-F/A": 6, "20-F": 5, "40-F/A": 4, "40-F": 3,
                   "10-Q/A": 2, "10-Q": 1, "6-K/A": 0, "6-K": -1}
TAG_CONFIG = {
    "revenue": ("USD", "duration", [
        "RevenueFromContractWithCustomerExcludingAssessedTax",
        "RevenueFromContractWithCustomerIncludingAssessedTax",
        "Revenues", "SalesRevenueNet", "SalesRevenueGoodsNet",
        "Revenue", "RevenueFromContractsWithCustomers",
    ]),
    "netIncome": ("USD", "duration", ["NetIncomeLoss", "ProfitLoss"]),
    "operatingCashFlow": ("USD", "duration", [
        "NetCashProvidedByUsedInOperatingActivities",
        "NetCashFlowsFromUsedInOperatingActivities",
        "CashFlowsFromUsedInOperatingActivities",
    ]),
    "operatingCashFlowContinuingOperations": ("USD", "duration", [
        "NetCashProvidedByUsedInOperatingActivitiesContinuingOperations",
    ]),
    "capitalExpenditure": ("USD", "duration", [
        "PaymentsToAcquirePropertyPlantAndEquipment",
        "PurchaseOfPropertyPlantAndEquipment",
        "PurchaseOfPropertyPlantAndEquipmentClassifiedAsInvestingActivities",
    ]),
    "capitalExpenditureContinuingOperations": ("USD", "duration", [
        "PaymentsToAcquirePropertyPlantAndEquipmentContinuingOperations",
    ]),
    "cash": ("USD", "instant", ["CashAndCashEquivalentsAtCarryingValue", "CashAndCashEquivalents"]),
    "currentBorrowingComponent": ("USD", "instant", ["LongTermDebtCurrent", "ShortTermBorrowings", "BorrowingsCurrent"]),
    "noncurrentBorrowingComponent": ("USD", "instant", ["LongTermDebtNoncurrent", "BorrowingsNoncurrent"]),
    "sharesOutstanding": ("shares", "instant", ["EntityCommonStockSharesOutstanding", "CommonStockSharesOutstanding"]),
}
CIK_MEMBER = re.compile(r"^CIK(\d{10})\.json$", re.IGNORECASE)
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
ACCESSION_RE = re.compile(r"^\d{10}-\d{2}-\d{6}$")
EXPECTED_ARCHIVE_STATUS = "SEC_COMPANYFACTS_ARCHIVE_VERIFIED"


def valid_date(value: object) -> bool:
    if not isinstance(value, str) or not DATE_RE.fullmatch(value):
        return False
    try:
        return date.fromisoformat(value).isoformat() == value
    except ValueError:
        return False


def available_at(filed: str) -> str:
    """Conservative date-only filing policy: next calendar day at noon UTC."""
    return (date.fromisoformat(filed) + timedelta(days=1)).isoformat() + "T12:00:00Z"


def duration_days(row: dict) -> int:
    return (date.fromisoformat(row["end"]) - date.fromisoformat(row["start"])).days


def make_source(cik: int, taxonomy: str, tag: str, unit: str, row: dict) -> dict:
    accession = row.get("accn")
    accession_path = str(accession).replace("-", "") if isinstance(accession, str) else ""
    source_url = f"https://www.sec.gov/Archives/edgar/data/{cik}/{accession_path}/" if accession_path else None
    return {
        "taxonomy": taxonomy,
        "tag": tag,
        "unit": unit,
        "form": row["form"],
        "accession": accession,
        "filedDate": row.get("companyFactsFiledDate", row["filed"]),
        "secFiledDate": row.get("secFiledDate"),
        "secAcceptedDate": row.get("secAcceptedDate"),
        "secAcceptedAt": row.get("secAcceptedAt"),
        "secSubmissionCik": row.get("secSubmissionCik"),
        "secSubmissionMetadataSource": row.get("secSubmissionMetadataSource"),
        "availabilityBoundDate": row.get("availabilityDate", row["filed"]),
        "availableAtConservativeUtc": row.get("availableAt", available_at(row["filed"])),
        "periodStart": row.get("start"),
        "periodEnd": row["end"],
        "sourceUrl": source_url,
        "sourceDataset": "SEC Company Facts nightly bulk archive",
    }


def fact_decimal(value: object) -> Decimal | None:
    if isinstance(value, bool) or not isinstance(value, (int, float, Decimal)):
        return None
    try:
        parsed = Decimal(str(value))
        return parsed if parsed.is_finite() else None
    except (InvalidOperation, ValueError):
        return None


def normalized_rows(cik: int, facts: dict, as_of: date, counters: Counter,
                    submission_dates: dict[str, dict] | None = None) -> dict[str, list[dict]]:
    cutoff = datetime.combine(as_of, time.max, timezone.utc)
    by_metric: dict[str, list[dict]] = defaultdict(list)
    for taxonomy, namespace_facts in facts.items():
        if taxonomy not in TAXONOMY_PRIORITY or not isinstance(namespace_facts, dict):
            continue
        for metric, (unit, kind, tags) in TAG_CONFIG.items():
            for tag_priority, tag in enumerate(tags):
                concept = namespace_facts.get(tag)
                units = concept.get("units") if isinstance(concept, dict) else None
                observations = units.get(unit) if isinstance(units, dict) else None
                if not isinstance(observations, list):
                    continue
                for raw in observations:
                    if not isinstance(raw, dict):
                        counters["invalidFactRows"] += 1
                        continue
                    company_facts_filed, end = raw.get("filed"), raw.get("end")
                    if not valid_date(company_facts_filed) or not valid_date(end):
                        counters["invalidFactDates"] += 1
                        continue
                    accession = raw.get("accn")
                    if not isinstance(accession, str) or not ACCESSION_RE.fullmatch(accession):
                        counters["missingOrInvalidAccessions"] += 1
                        continue
                    filing_dates = submission_dates.get(accession) if submission_dates is not None else None
                    if submission_dates is not None and filing_dates is None:
                        counters["factsWithoutSecSubmissionMetadataQuarantined"] += 1
                        continue
                    sec_filed = filing_dates.get("filedDate") if filing_dates else None
                    sec_accepted = filing_dates.get("acceptedDate") if filing_dates else None
                    if filing_dates is not None and (not valid_date(sec_filed) or not valid_date(sec_accepted)):
                        counters["invalidSecSubmissionDates"] += 1
                        continue
                    availability_date = max(
                        date.fromisoformat(company_facts_filed),
                        date.fromisoformat(sec_filed) if sec_filed else date.min,
                        date.fromisoformat(sec_accepted) if sec_accepted else date.min,
                    ).isoformat()
                    if date.fromisoformat(end) > date.fromisoformat(availability_date):
                        counters["periodEndAfterFilingDateExcluded"] += 1
                        continue
                    if date.fromisoformat(end) > as_of:
                        counters["futurePeriodFactsExcluded"] += 1
                        continue
                    availability = datetime.fromisoformat(available_at(availability_date).replace("Z", "+00:00"))
                    if availability > cutoff:
                        counters["futureFactsExcluded"] += 1
                        continue
                    form = raw.get("form")
                    if not isinstance(form, str):
                        counters["invalidFactRows"] += 1
                        continue
                    is_instant = not raw.get("start")
                    if kind == "duration":
                        if is_instant or form not in ANNUAL_FORMS | INTERIM_FORMS:
                            counters["incompatibleDurationRows"] += 1
                            continue
                        start = raw.get("start")
                        if not valid_date(start) or date.fromisoformat(end) <= date.fromisoformat(start):
                            counters["invalidFactDates"] += 1
                            continue
                    else:
                        if not is_instant or form not in INSTANT_FORMS:
                            counters["incompatibleInstantRows"] += 1
                            continue
                    value = fact_decimal(raw.get("val"))
                    if value is None:
                        counters["invalidFactValues"] += 1
                        continue
                    by_metric[metric].append({
                        "metric": metric,
                        "taxonomy": taxonomy,
                        "tag": tag,
                        "tagPriority": tag_priority,
                        "taxonomyPriority": TAXONOMY_PRIORITY[taxonomy],
                        "unit": unit,
                        "value": value,
                        "start": raw.get("start"),
                        "end": end,
                        "filed": availability_date,
                        "companyFactsFiledDate": company_facts_filed,
                        "secFiledDate": sec_filed,
                        "secAcceptedDate": sec_accepted,
                        "secAcceptedAt": (filing_dates.get("acceptedAtSource") or filing_dates.get("acceptedAtSourceLocalUnknownZone")) if filing_dates else None,
                        "secSubmissionCik": filing_dates.get("cik") if filing_dates else None,
                        "secSubmissionMetadataSource": filing_dates.get("source") if filing_dates else None,
                        "availabilityDate": availability_date,
                        "availableAt": available_at(availability_date),
                        "form": form,
                        "accn": raw.get("accn"),
                        "kind": kind,
                    })
    return by_metric


def resolve_duplicates(rows: list[dict], counters: Counter) -> list[dict]:
    """Withhold same-day same-context disagreement without losing either filing."""
    groups: dict[tuple, list[dict]] = defaultdict(list)
    for row in rows:
        key = (row["taxonomy"], row["tag"], row["unit"], row.get("start"), row["end"], row["filed"])
        groups[key].append(row)
    resolved = []
    for group in groups.values():
        values = {row["value"] for row in group}
        if len(values) > 1:
            counters["sameDayConflictingFactGroups"] += 1
            conflict_sources = [{key: value for key, value in row.items() if key != "conflictSources"} for row in group]
            for row in group:
                conflicted = row.copy()
                conflicted["conflicted"] = True
                conflicted["value"] = None
                conflicted["conflictSources"] = conflict_sources
                resolved.append(conflicted)
        elif len(group) > 1:
            counters["duplicateEqualFactRows"] += len(group) - 1
            resolved.extend(sorted(group, key=lambda row: (FORM_PRECEDENCE.get(row.get("form"), -99), str(row.get("accn") or ""))))
        else:
            resolved.extend(group)
    return resolved


def annual_ttm(rows: list[dict], counters: Counter) -> dict | None:
    """Port the repository's exact-start TTM rule; no qtrs-derived starts."""
    eligible = [row for row in rows if row["kind"] == "duration"]
    annual = [row for row in eligible if row["form"] in ANNUAL_FORMS and 330 <= duration_days(row) <= 380]
    # Select the latest period first, then a fixed taxonomy/tag precedence,
    # then the latest filing of that series. A later low-priority alias must
    # not silently replace the preferred concept for the same period.
    annual.sort(key=lambda row: (row["end"], -row["taxonomyPriority"], -row["tagPriority"], row["filed"], FORM_PRECEDENCE.get(row.get("form"), -99), str(row.get("accn") or "")), reverse=True)
    if not annual:
        return None
    base = annual[0]
    if base.get("conflicted"):
        counters["selectedFactConflicts"] += 1
        return {"status": "conflict", "sources": [base]}
    ytd = [row for row in eligible if row["tag"] == base["tag"] and row["taxonomy"] == base["taxonomy"]
           and row["form"] in INTERIM_FORMS and date.fromisoformat(row["start"]) > date.fromisoformat(base["end"])
           and (date.fromisoformat(row["start"]) - date.fromisoformat(base["end"])).days <= 7
           and 50 < duration_days(row) < 330]
    ytd.sort(key=lambda row: (row["end"], duration_days(row), row["filed"], FORM_PRECEDENCE.get(row.get("form"), -99), str(row.get("accn") or "")), reverse=True)
    if ytd:
        current = ytd[0]
        if current.get("conflicted"):
            counters["selectedFactConflicts"] += 1
            return {"status": "conflict", "sources": [base, current]}
        prior_candidates = [row for row in eligible if row["tag"] == current["tag"] and row["taxonomy"] == current["taxonomy"]
                           and row["form"] in INTERIM_FORMS
                           and abs((date.fromisoformat(current["start"]) - date.fromisoformat(row["start"])).days - 365) <= 3
                           and abs(duration_days(row) - duration_days(current)) <= 7
                           and row["end"] < current["end"]]
        prior_candidates.sort(key=lambda row: (row["filed"], row["end"], FORM_PRECEDENCE.get(row.get("form"), -99), str(row.get("accn") or "")), reverse=True)
        if not prior_candidates:
            counters["unmatchedYtdPeriods"] += 1
            return None
        prior = prior_candidates[0]
        if prior.get("conflicted"):
            counters["selectedFactConflicts"] += 1
            return {"status": "conflict", "sources": [base, current, prior]}
        if base["unit"] != current["unit"] or current["unit"] != prior["unit"]:
            counters["unitMismatch"] += 1
            return None
        return {
            "status": "available",
            "value": base["value"] + current["value"] - prior["value"],
            "unit": base["unit"],
            "periodStart": None,
            "periodEnd": current["end"],
            "method": "annual + current YTD - prior YTD; exact source contexts; no single XBRL context start",
            "sources": [base, current, prior],
        }
    if any(row["form"] in INTERIM_FORMS and row["end"] > base["end"] for row in eligible):
        counters["unmatchedYtdPeriods"] += 1
        return None
    return {"status": "available", "value": base["value"], "unit": base["unit"],
            "periodStart": base["start"], "periodEnd": base["end"],
            "method": "reported annual fact; exact XBRL start and end", "sources": [base]}


def latest_instant(rows: list[dict], counters: Counter) -> dict | None:
    eligible = [row for row in rows if row["kind"] == "instant"]
    eligible.sort(key=lambda row: (row["end"], -row["taxonomyPriority"], -row["tagPriority"], row["filed"], FORM_PRECEDENCE.get(row.get("form"), -99), str(row.get("accn") or "")), reverse=True)
    if not eligible:
        return None
    row = eligible[0]
    if row.get("conflicted"):
        counters["selectedFactConflicts"] += 1
        return {"status": "conflict", "sources": [row]}
    return {"status": "available", "value": row["value"], "unit": row["unit"],
            "periodStart": None, "periodEnd": row["end"], "method": "latest reported instant fact", "sources": [row]}


def external_metric(metric: str, result: dict | None, cik: int) -> dict:
    if not result:
        return {"status": "missing", "value": None, "unit": TAG_CONFIG[metric][0], "sources": []}
    source_rows = []
    for row in result.get("sources", []):
        source_rows.extend(row.get("conflictSources", [row]))
    sources = [make_source(cik, row["taxonomy"], row["tag"], row["unit"], row) for row in source_rows]
    if result["status"] == "conflict":
        return {"status": "conflict", "value": None, "unit": TAG_CONFIG[metric][0], "sources": sources}
    return {"status": "available", "value": str(result["value"]), "unit": result["unit"],
            "periodStart": result.get("periodStart"), "periodEnd": result.get("periodEnd"),
            "method": result["method"], "availableAt": max(source["availableAtConservativeUtc"] for source in sources),
            "sources": sources}


def build_profile_from_normalized_rows(cik: int, as_of: date, raw: dict[str, list[dict]], counters: Counter) -> dict:
    """Select an issuer profile from normalized source rows at one cutoff."""
    cutoff = datetime.combine(as_of, time.max, timezone.utc)
    metrics = {}
    for metric, (_, kind, _) in TAG_CONFIG.items():
        rows = [row for row in raw.get(metric, [])
                if date.fromisoformat(row["end"]) <= as_of
                and datetime.fromisoformat(row["availableAt"].replace("Z", "+00:00")) <= cutoff]
        rows = resolve_duplicates(rows, counters)
        result = annual_ttm(rows, counters) if kind == "duration" else latest_instant(rows, counters)
        metrics[metric] = external_metric(metric, result, cik)
    return {
        "schemaVersion": "sec-pit-issuer-fundamentals-v1",
        "cik": cik,
        "asOf": as_of.isoformat(),
        "metrics": metrics,
        "entityIdentityScope": "issuer CIK only; no listed-security or share-class mapping",
        "availabilityPolicy": "filed date plus one calendar day at noon UTC; filed date has no time-of-day here",
        "periodPolicy": "duration metrics use exact Company Facts start/end; no FSDS qtrs-derived starts",
        "sourceDataset": "SEC Company Facts nightly bulk archive",
    }


def build_profile(payload: dict, as_of: date, counters: Counter) -> dict | None:
    cik = payload.get("cik")
    if isinstance(cik, str) and re.fullmatch(r"\d{1,10}", cik):
        cik = int(cik)
    if not isinstance(cik, int) or cik <= 0:
        raise ValueError("Company Facts CIK must be a positive integer")
    facts = payload.get("facts")
    if not isinstance(facts, dict):
        raise ValueError(f"CIK {cik} is missing its facts object")
    raw = normalized_rows(cik, facts, as_of, counters)
    return build_profile_from_normalized_rows(cik, as_of, raw, counters)


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def materialize(archive_path: Path, archive_manifest_path: Path, as_of_text: str, output_path: Path) -> dict:
    if not valid_date(as_of_text):
        raise ValueError("--as-of must be a real YYYY-MM-DD calendar date")
    as_of = date.fromisoformat(as_of_text)
    manifest = json.loads(archive_manifest_path.read_text(encoding="utf-8"))
    if manifest.get("status") != EXPECTED_ARCHIVE_STATUS:
        raise ValueError("Company Facts archive manifest is not verified")
    expected = manifest.get("output") or {}
    if expected.get("bytes") != archive_path.stat().st_size or sha256_file(archive_path) != expected.get("sha256"):
        raise ValueError("Company Facts archive does not match its verified manifest")

    counters: Counter = Counter()
    metric_counts: dict[str, Counter] = {metric: Counter() for metric in TAG_CONFIG}
    member_count = 0
    json_member_count = 0
    profile_inputs = 0
    profiles_emitted = 0
    output_path.parent.mkdir(parents=True, exist_ok=True)
    temporary = output_path.with_suffix(output_path.suffix + ".part")
    output_manifest_path = Path(str(output_path) + ".manifest.json")
    temporary_manifest_path = output_manifest_path.with_suffix(output_manifest_path.suffix + ".part")
    try:
        with zipfile.ZipFile(archive_path) as archive, temporary.open("wb") as raw_output:
            with gzip.GzipFile(fileobj=raw_output, mode="wb", filename="", compresslevel=1, mtime=0) as output:
                for info in archive.infolist():
                    if not info.filename.lower().endswith(".json"):
                        continue
                    json_member_count += 1
                    match = CIK_MEMBER.fullmatch(Path(info.filename).name)
                    if not match:
                        counters["nonCikJsonMembers"] += 1
                        continue
                    filename_cik = int(match.group(1))
                    try:
                        payload = json.loads(archive.read(info), parse_float=Decimal)
                    except (json.JSONDecodeError, UnicodeDecodeError) as error:
                        raise ValueError(f"Invalid Company Facts JSON member: {info.filename}") from error
                    member_count += 1
                    counters["issuerFilesRead"] += 1
                    if payload == {}:
                        counters["emptyCompanyFactFiles"] += 1
                        continue
                    payload_cik = payload.get("cik")
                    if isinstance(payload_cik, str) and re.fullmatch(r"\d{1,10}", payload_cik):
                        payload_cik = int(payload_cik)
                    if payload_cik is None:
                        payload = {"cik": filename_cik, **payload}
                    elif payload_cik != filename_cik:
                        raise ValueError(f"Company Facts CIK does not match member filename: {info.filename}")
                    if member_count % 1000 == 0:
                        print(f"[sec-pit-fundamentals] issuer files read: {member_count:,}", file=sys.stderr, flush=True)
                    profile_inputs += 1
                    profile = build_profile(payload, as_of, counters)
                    has_metrics = any(record["status"] != "missing" for record in profile["metrics"].values())
                    for metric, record in profile["metrics"].items():
                        metric_counts[metric][record["status"]] += 1
                        if record["status"] == "conflict":
                            counters[f"metricsWithheldConflict:{metric}"] += 1
                    if not has_metrics:
                        counters["issuersWithoutEligibleMetrics"] += 1
                        continue
                    output.write((json.dumps(profile, ensure_ascii=False, allow_nan=False, separators=(",", ":")) + "\n").encode("utf-8"))
                    profiles_emitted += 1
        expected_json_count = (manifest.get("archive") or {}).get("jsonMemberCount")
        if expected_json_count is not None and json_member_count != expected_json_count:
            raise ValueError(f"Archive contains {json_member_count} JSON files; manifest expects {expected_json_count}")
        output_manifest_path.unlink(missing_ok=True)
        temporary.replace(output_path)
    except Exception:
        temporary.unlink(missing_ok=True)
        raise
    output_hash = sha256_file(output_path)
    builder_path = Path(__file__).resolve()
    output_manifest = {
        "status": "SEC_PIT_ISSUER_FUNDAMENTALS_BUILT",
        "generatedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "asOf": as_of.isoformat(),
        "input": {"path": str(archive_path), "bytes": expected["bytes"], "sha256": expected["sha256"], "sourceManifest": str(archive_manifest_path)},
        "builder": {"path": str(builder_path), "sha256": sha256_file(builder_path)},
        "output": {"path": str(output_path), "bytes": output_path.stat().st_size, "sha256": output_hash},
        "counts": {"jsonMembers": json_member_count, "issuerJsonFiles": member_count, "profilesExamined": profile_inputs, "profilesEmitted": profiles_emitted, **dict(counters)},
        "metricCoverage": {
            "denominatorProfilesExamined": profile_inputs,
            "byMetric": {
                metric: {
                    "available": counts["available"],
                    "missing": counts["missing"],
                    "conflict": counts["conflict"],
                    "availablePct": round(100 * counts["available"] / profile_inputs, 3) if profile_inputs else None,
                }
                for metric, counts in metric_counts.items()
            },
        },
        "limitations": [
            "Profiles are keyed only by issuer CIK; they are not stock/share-class records and are not joined to a historical listing universe.",
            "Availability is conservatively set to noon UTC on the day after SEC's date-only filed field; it is not the exact EDGAR acceptance instant.",
            "Only standard SEC taxonomies and explicit USD/share units are used; unsupported custom concepts, units, and issuer-specific accounting remain missing.",
            "This emits researched fundamentals only; it creates no stock score, return outcome, probability, or model artifact.",
        ],
    }
    try:
        temporary_manifest_path.write_text(json.dumps(output_manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        temporary_manifest_path.replace(output_manifest_path)
    except Exception:
        temporary_manifest_path.unlink(missing_ok=True)
        output_manifest_path.unlink(missing_ok=True)
        raise
    return output_manifest


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", required=True, type=Path, help="Verified SEC companyfacts.zip")
    parser.add_argument("--manifest", type=Path, help="Verified download manifest")
    parser.add_argument("--as-of", required=True, help="Signal cutoff, YYYY-MM-DD")
    parser.add_argument("--output", required=True, type=Path, help="Issuer JSONL.GZ output")
    args = parser.parse_args()
    input_manifest = args.manifest or Path(str(args.input) + ".manifest.json")
    result = materialize(args.input, input_manifest, args.as_of, args.output)
    print(json.dumps({"status": result["status"], "asOf": result["asOf"], "issuerFiles": result["counts"]["issuerJsonFiles"], "profilesEmitted": result["counts"]["profilesEmitted"], "output": result["output"]["path"], "metricCoverage": result["metricCoverage"]}, ensure_ascii=False))


if __name__ == "__main__":
    main()
