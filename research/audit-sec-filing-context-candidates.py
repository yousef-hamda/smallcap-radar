#!/usr/bin/env python3
"""Compare reconciliation examples with their filed XBRL contexts offline."""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import xml.etree.ElementTree as ET
from datetime import date
from decimal import Decimal, InvalidOperation
from pathlib import Path


ACCESSION = re.compile(r"^\d{10}-\d{2}-\d{6}$")


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def local_name(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


def decimal(value) -> Decimal | None:
    try:
        return Decimal(str(value))
    except (InvalidOperation, ValueError, TypeError):
        return None


def contexts_and_units(root: ET.Element) -> tuple[dict, dict]:
    contexts = {}
    units = {}
    for element in root.iter():
        kind = local_name(element.tag)
        if kind == "context":
            period = next((child for child in element if local_name(child.tag) == "period"), None)
            if period is None:
                continue
            dates = {local_name(child.tag): (child.text or "").strip() for child in period}
            if not dates.get("instant") and not dates.get("endDate"):
                continue
            dimensions = [
                node for node in element.iter()
                if local_name(node.tag) in {"explicitMember", "typedMember"}
            ]
            contexts[element.attrib.get("id", "")] = {
                "start": dates.get("startDate") or None,
                "end": dates.get("endDate") or dates.get("instant"),
                "instant": dates.get("instant") or None,
                "dimensioned": bool(dimensions),
            }
        elif kind == "unit":
            measures = [
                (node.text or "").strip().rsplit("}", 1)[-1].rsplit(":", 1)[-1]
                for node in element.iter() if local_name(node.tag) == "measure"
            ]
            if measures:
                units[element.attrib.get("id", "")] = "/".join(measures)
    return contexts, units


def xbrl_facts(instance_path: Path) -> list[dict]:
    root = ET.parse(instance_path).getroot()
    if local_name(root.tag).lower() != "xbrl":
        raise ValueError(f"Not an XBRL instance: {instance_path}")
    contexts, units = contexts_and_units(root)
    facts = []
    for node in root.iter():
        context_id = node.attrib.get("contextRef")
        unit_id = node.attrib.get("unitRef")
        if not context_id or not unit_id or context_id not in contexts or unit_id not in units:
            continue
        value = decimal((node.text or "").strip())
        if value is None:
            continue
        facts.append({
            "tag": local_name(node.tag),
            "unit": units[unit_id],
            "value": value,
            "contextId": context_id,
            **contexts[context_id],
        })
    return facts


def _unit_matches(source_unit: str, xbrl_unit: str) -> bool:
    return source_unit.upper() == xbrl_unit.upper()


def review_example(example: dict, facts: list[dict]) -> dict:
    source_value = decimal(example.get("companyFactsValue"))
    candidate_value = decimal(example.get("fsdsValue"))
    period_start = example.get("periodStart")
    period_end = example.get("companyFactsPeriodEnd")
    fsds_end = example.get("fsdsPeriodEnd") or period_end
    candidates = [
        fact for fact in facts
        if fact["tag"] == example.get("tag")
        and _unit_matches(str(example.get("unit", "")), fact["unit"])
        and not fact["dimensioned"]
    ]
    source_context = [
        fact for fact in candidates
        if fact["start"] == period_start and fact["end"] == period_end
        and fact["value"] == source_value
    ]
    fsds_end_value = [
        fact for fact in candidates
        if fact["end"] == fsds_end and fact["value"] == candidate_value
    ]
    same_context_candidate = [
        fact for fact in source_context
        if fact["value"] == candidate_value and fact["end"] == fsds_end
    ]
    alternate_duration = [
        fact for fact in fsds_end_value
        if fact["contextId"] not in {source["contextId"] for source in source_context}
        and fact["start"] != period_start
    ]
    nearby_candidate = []
    for fact in candidates:
        if fact["value"] != candidate_value:
            continue
        try:
            distance_days = abs((date.fromisoformat(fact["end"]) - date.fromisoformat(period_end)).days)
        except (TypeError, ValueError):
            continue
        if distance_days <= 7 and fact["end"] != period_end:
            try:
                distance_from_fsds = abs((date.fromisoformat(fact["end"]) - date.fromisoformat(fsds_end)).days)
            except (TypeError, ValueError):
                distance_from_fsds = None
            nearby_candidate.append({**fact, "distanceFromCompanyFactsEndDays": distance_days, "distanceFromFsdsEndDays": distance_from_fsds})
    if source_context and same_context_candidate:
        status = "candidate_value_matches_exact_source_context"
    elif source_context and alternate_duration:
        status = "duration_context_collision_confirmed_in_filing"
    elif source_context and nearby_candidate:
        status = "candidate_value_found_in_nearby_different_date_context"
    elif source_context:
        status = "source_context_confirmed_candidate_value_unresolved"
    else:
        status = "companyfacts_source_context_not_found_in_instance"
    evidence = {
        "status": status,
        "sourceContextMatchCount": len(source_context),
        "fsdsCandidateAtReportedEndMatchCount": len(fsds_end_value),
        "sameContextCandidateMatchCount": len(same_context_candidate),
        "alternateDurationCandidateMatchCount": len(alternate_duration),
        "nearbyDifferentDateCandidateMatchCount": len(nearby_candidate),
        "companyFactsContexts": [
            {"contextId": row["contextId"], "start": row["start"], "end": row["end"], "value": str(row["value"])}
            for row in source_context
        ],
        "fsdsCandidateContexts": [
            {"contextId": row["contextId"], "start": row["start"], "end": row["end"], "value": str(row["value"])}
            for row in fsds_end_value
        ],
        "nearbyDifferentDateCandidateContexts": [
            {"contextId": row["contextId"], "start": row["start"], "end": row["end"], "distanceFromCompanyFactsEndDays": row["distanceFromCompanyFactsEndDays"], "distanceFromFsdsEndDays": row["distanceFromFsdsEndDays"], "value": str(row["value"])}
            for row in nearby_candidate
        ],
    }
    return {**example, "filingContextReview": evidence}


def audit(report_path: Path, capture_dir: Path) -> dict:
    report_bytes = report_path.read_bytes()
    report = json.loads(report_bytes)
    capture_manifest_path = capture_dir / "manifest.json"
    capture_manifest = json.loads(capture_manifest_path.read_text(encoding="utf-8"))
    if capture_manifest.get("status") != "SEC_FILING_XBRL_REVIEW_CAPTURE_COMPLETE":
        raise ValueError("Capture manifest is not complete")
    if capture_manifest["sourceReport"]["sha256"] != hashlib.sha256(report_bytes).hexdigest():
        raise ValueError("Capture was made from a different reconciliation report")
    by_accession = {}
    for accession_row in capture_manifest["accessions"]:
        accession = accession_row["accession"]
        if not ACCESSION.fullmatch(accession):
            raise ValueError("Capture manifest has an invalid accession")
        folder = capture_dir / f"cik-{accession_row['cik']}" / accession
        instances = []
        for item in accession_row["files"]:
            file_path = folder / item["name"]
            if not file_path.is_file() or sha256_file(file_path) != item["sha256"]:
                raise ValueError(f"Missing or changed captured file: {file_path}")
            if not file_path.name.lower().endswith(".xml"):
                continue
            try:
                root = ET.parse(file_path).getroot()
            except ET.ParseError:
                continue
            if local_name(root.tag).lower() == "xbrl":
                instances.append((file_path, xbrl_facts(file_path)))
        if len(instances) != 1:
            raise ValueError(f"Expected one verified XBRL instance for {accession}, found {len(instances)}")
        by_accession[accession] = instances[0]

    reviewed = []
    for example in report.get("numericCandidateDifferenceExamples", []):
        accession = str(example["accession"])
        if accession not in by_accession:
            raise ValueError(f"No captured filing for report accession {accession}")
        instance_path, facts = by_accession[accession]
        review = review_example(example, facts)
        review["filingInstance"] = instance_path.name
        review["filingInstanceSha256"] = sha256_file(instance_path)
        reviewed.append(review)
    result = {
        "status": "SEC_FILING_CONTEXT_CANDIDATE_AUDIT_COMPLETE",
        "auditor": {"path": str(Path(__file__).resolve()), "sha256": sha256_file(Path(__file__).resolve())},
        "sourceReport": {"path": str(report_path.resolve()), "sha256": hashlib.sha256(report_bytes).hexdigest()},
        "captureManifest": {"path": str(capture_manifest_path.resolve()), "sha256": sha256_file(capture_manifest_path)},
        "filingInstancesVerified": len(by_accession),
        "candidateRowsReviewed": len(reviewed),
        "interpretation": "This checks candidate values against exact unsegmented contexts in the captured filed XBRL instances. A confirmed duration collision explains a pairing ambiguity; other outcomes remain review evidence and do not by themselves establish a source error.",
        "outcomes": {},
        "examples": reviewed,
    }
    for row in reviewed:
        status = row["filingContextReview"]["status"]
        result["outcomes"][status] = result["outcomes"].get(status, 0) + 1
    return result


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", type=Path, required=True)
    parser.add_argument("--capture", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    manifest_path = Path(str(args.output) + ".manifest.json")
    if args.output.exists() or manifest_path.exists():
        parser.error(f"Refusing to overwrite existing report or manifest: {args.output}")
    try:
        result = audit(args.report, args.capture)
    except (OSError, ValueError, ET.ParseError, KeyError) as error:
        parser.error(str(error))
    args.output.parent.mkdir(parents=True, exist_ok=True)
    output_bytes = (json.dumps(result, indent=2) + "\n").encode("utf-8")
    args.output.write_bytes(output_bytes)
    manifest = {
        "status": result["status"],
        "output": {"path": str(args.output.resolve()), "bytes": len(output_bytes), "sha256": hashlib.sha256(output_bytes).hexdigest()},
        "auditorSha256": result["auditor"]["sha256"],
        "sourceReportSha256": result["sourceReport"]["sha256"],
        "captureManifestSha256": result["captureManifest"]["sha256"],
    }
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"status": result["status"], "instances": result["filingInstancesVerified"], "rows": result["candidateRowsReviewed"], "outcomes": result["outcomes"], "output": str(args.output.resolve())}, indent=2))


if __name__ == "__main__":
    main()
