#!/usr/bin/env python3
"""Stream an issuer- and filing-time coverage audit over normalized SEC FSDS facts.

This reports whether candidate statement concepts exist by CIK and availability
year. It does not build investment features, map CIKs to listed securities, or
establish research rights for embedded third-party information.
"""
from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import re
import sys
from collections import Counter, defaultdict
from datetime import datetime
from pathlib import Path

CONCEPTS = {
    "revenue": {"RevenueFromContractWithCustomerExcludingAssessedTax", "RevenueFromContractWithCustomerIncludingAssessedTax", "Revenues", "SalesRevenueNet", "SalesRevenueGoodsNet", "Revenue", "RevenueFromContractsWithCustomers"},
    "netIncome": {"NetIncomeLoss", "ProfitLoss"},
    "operatingCashFlow": {"NetCashProvidedByUsedInOperatingActivities", "NetCashProvidedByUsedInOperatingActivitiesContinuingOperations", "NetCashFlowsFromUsedInOperatingActivities", "CashFlowsFromUsedInOperatingActivities"},
    "capitalExpenditure": {"PaymentsToAcquirePropertyPlantAndEquipment", "PaymentsToAcquirePropertyPlantAndEquipmentContinuingOperations", "PurchaseOfPropertyPlantAndEquipment", "PurchaseOfPropertyPlantAndEquipmentClassifiedAsInvestingActivities"},
    "cash": {"CashAndCashEquivalentsAtCarryingValue", "CashAndCashEquivalents"},
    "currentDebt": {"LongTermDebtCurrent", "ShortTermBorrowings", "BorrowingsCurrent"},
    "noncurrentDebt": {"LongTermDebtNoncurrent", "LongTermDebt", "BorrowingsNoncurrent", "Borrowings"},
    "sharesOutstanding": {"EntityCommonStockSharesOutstanding", "CommonStockSharesOutstanding"},
}
DATE_PREFIX = re.compile(r"^\d{4}-\d{2}-\d{2}")
EXPECTED_STATUS = "SEC_FSDS_PIT_FACTS_NORMALIZED_WITH_ORPHANS"
STANDARD_TAXONOMIES = {"us-gaap", "ifrs", "dei"}


def audit(input_path: Path, manifest_path: Path, progress: bool = False) -> dict:
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if manifest.get("status") != EXPECTED_STATUS:
        raise ValueError("Input manifest is not a completed SEC FSDS normalized-facts manifest")
    output = manifest.get("output") or {}
    if output.get("bytes") != input_path.stat().st_size or not re.fullmatch(r"[0-9a-f]{64}", str(output.get("sha256", ""))):
        raise ValueError("Input size or SHA-256 metadata does not match the supplied manifest")
    digest = hashlib.sha256()
    if progress:
        print("[sec-pit-audit] verifying input SHA-256", file=sys.stderr, flush=True)
    with input_path.open("rb") as compressed:
        for chunk in iter(lambda: compressed.read(1024 * 1024), b""):
            digest.update(chunk)
    if digest.hexdigest() != output["sha256"]:
        raise ValueError("Input SHA-256 does not match the supplied manifest")
    coverage = manifest.get("coverage") or {}
    if not coverage.get("completeWithinRange") or coverage.get("missingQuarters"):
        raise ValueError("Refusing coverage audit over an incomplete SEC quarter range")

    issuer_sets = {key: set() for key in CONCEPTS}
    matched_issuers: set[int] = set()
    taxonomy_limit = 20
    form_rows: Counter[str] = Counter()
    year_rows: Counter[str] = Counter()
    year_issuers: dict[str, set[int]] = defaultdict(set)
    taxonomy_rows: Counter[str] = Counter()
    counters: Counter[str] = Counter()
    availability_min: str | None = None
    availability_max: str | None = None

    with gzip.open(input_path, "rt", encoding="utf-8", newline="") as stream:
        for line_number, line in enumerate(stream, 1):
            if not line.strip():
                continue
            try:
                row = json.loads(line)
            except json.JSONDecodeError as error:
                raise ValueError(f"Invalid JSON at decompressed line {line_number}") from error
            counters["factsRead"] += 1
            if progress and counters["factsRead"] % 5_000_000 == 0:
                print(f"[sec-pit-audit] facts read: {counters['factsRead']:,}", file=sys.stderr, flush=True)
            if row.get("sourceJoinStatus") != "MATCHED_SUB":
                counters["factsWithoutSubmissionExcluded"] += 1
                continue
            if row.get("value") is None or not str(row.get("value", "")).strip():
                counters["emptyOrMissingValues"] += 1
                continue
            cik = row.get("cik")
            if not isinstance(cik, int) or cik <= 0:
                counters["invalidMatchedCik"] += 1
                continue
            available = row.get("availableAtConservativeUtc")
            if not isinstance(available, str) or not DATE_PREFIX.match(available):
                counters["matchedFactsWithoutAvailability"] += 1
                continue
            try:
                datetime.fromisoformat(available.replace("Z", "+00:00"))
            except ValueError as error:
                raise ValueError(f"Invalid filing availability timestamp at line {line_number}") from error
            year = available[:4]
            form = str(row.get("form") or "UNKNOWN")
            tag = str(row.get("tag") or "")
            taxonomy = str(row.get("taxonomyVersion") or "UNKNOWN").split("/", 1)[0]
            counters["matchedFactsWithAvailability"] += 1
            matched_issuers.add(cik)
            form_rows[form] += 1
            year_rows[year] += 1
            year_issuers[year].add(cik)
            taxonomy_rows[taxonomy] += 1
            availability_min = min(availability_min, available) if availability_min else available
            availability_max = max(availability_max, available) if availability_max else available
            for concept, tags in CONCEPTS.items():
                if taxonomy in STANDARD_TAXONOMIES and tag in tags:
                    issuer_sets[concept].add(cik)
                    counters[f"conceptFacts:{concept}"] += 1

    result = {
        "status": "SEC_FSDS_PIT_COVERAGE_AUDIT",
        "generatedAt": datetime.now().astimezone().isoformat(),
        "input": {"path": str(input_path), "bytes": output["bytes"], "sha256": output["sha256"], "sourceManifest": str(manifest_path)},
        "sourceCoverage": coverage,
        "counts": dict(counters),
        "availability": {"earliestConservativeUtc": availability_min, "latestConservativeUtc": availability_max},
        "matchedIssuerCount": len(matched_issuers),
        "conceptCoverageByIssuer": {
            concept: {"issuerCount": len(issuers), "tagNames": sorted(tags), "unitScopes": "not filtered; inspect facts before feature construction"}
            for concept, (tags, issuers) in ((name, (CONCEPTS[name], issuer_sets[name])) for name in CONCEPTS)
        },
        "factsByForm": dict(sorted(form_rows.items())),
        "factsByAvailabilityYear": {
            year: {"facts": year_rows[year], "issuerCount": len(year_issuers[year])}
            for year in sorted(year_rows)
        },
        "factsByTaxonomyOrExtension": {
            "distinctKeys": len(taxonomy_rows),
            "topKeys": [{"key": key, "facts": count} for key, count in sorted(taxonomy_rows.items(), key=lambda item: (-item[1], item[0]))[:taxonomy_limit]],
            "remainingKeys": max(0, len(taxonomy_rows) - taxonomy_limit),
            "remainingFacts": sum(count for _, count in sorted(taxonomy_rows.items(), key=lambda item: (-item[1], item[0]))[taxonomy_limit:]),
        },
        "limitations": [
            "This is tag/issuer coverage only; it does not calculate feature values or select compatible units, periods, durations, segments, or accessions.",
            "CIK is an issuer identifier, not a permanent listed-security ID or proof of point-in-time listing membership.",
            "SEC FSDS has no security prices, total returns, corporate-action ledger, or delisting shareholder proceeds.",
            "Matched rows use the converter's conservative next-day availability policy; unresolved orphan facts are excluded.",
        ],
    }
    return result


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", required=True, type=Path, help="Normalized SEC facts .jsonl.gz")
    parser.add_argument("--manifest", type=Path, help="Converter manifest; defaults to INPUT.manifest.json")
    parser.add_argument("--output", required=True, type=Path, help="Coverage report JSON")
    args = parser.parse_args()
    manifest = args.manifest or Path(str(args.input) + ".manifest.json")
    report = audit(args.input, manifest, progress=True)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    temporary = args.output.with_suffix(args.output.suffix + ".part")
    temporary.write_text(json.dumps(report, indent=2, ensure_ascii=False, allow_nan=False) + "\n", encoding="utf-8")
    temporary.replace(args.output)
    print(json.dumps({"status": report["status"], "factsRead": report["counts"].get("factsRead", 0), "matchedIssuerCount": report["matchedIssuerCount"], "output": str(args.output)}, ensure_ascii=False))


if __name__ == "__main__":
    main()
