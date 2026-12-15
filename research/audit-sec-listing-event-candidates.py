#!/usr/bin/env python3
"""Replay and validate the SEC filing-metadata candidate artifact."""
from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import re
import sys
from pathlib import Path

BUILDER_PATH = Path(__file__).with_name("build-sec-listing-event-candidates.py")
SPEC = importlib.util.spec_from_file_location("audit_sec_listing_event_builder", BUILDER_PATH)
BUILDER = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(BUILDER)
ACCESSION = re.compile(r"^\d{10}-\d{2}-\d{6}$")
CIK = re.compile(r"^\d{10}$")


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def audit_artifact(output_path: Path) -> dict:
    manifest_path = Path(str(output_path) + ".manifest.json")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if manifest.get("schemaVersion") != "sec-listing-event-candidate-panel-manifest-v1":
        raise ValueError("Unexpected listing-event candidate manifest schema")
    if manifest.get("semantics", {}).get("trainingEligible") is not False:
        raise ValueError("Candidate artifact must remain training-ineligible")
    if manifest.get("status") not in {"SEC_LISTING_EVENT_CANDIDATE_PANEL_BUILT", "SEC_LISTING_EVENT_CANDIDATE_PANEL_INCOMPLETE"}:
        raise ValueError("Unexpected candidate artifact status")
    archive_path = Path(manifest["input"]["path"])
    if sha256_file(archive_path) != manifest["input"]["sha256"]:
        raise ValueError("Pinned SEC Submissions archive hash mismatch")
    input_manifest_path = Path(str(archive_path) + ".manifest.json")
    if sha256_file(input_manifest_path) != manifest["input"]["manifestSha256"]:
        raise ValueError("Pinned SEC Submissions input-manifest hash mismatch")
    input_manifest = json.loads(input_manifest_path.read_text(encoding="utf-8"))
    if input_manifest.get("output", {}).get("sha256") != manifest["input"]["sha256"]:
        raise ValueError("SEC Submissions input sidecar does not match the pinned archive")
    implementation = manifest["implementation"]
    if sha256_file(Path(implementation["path"])) != implementation["sha256"]:
        raise ValueError("Candidate builder implementation hash mismatch")
    raw = output_path.read_bytes()
    output_hash = hashlib.sha256(raw).hexdigest()
    if output_hash != manifest["output"]["sha256"] or output_hash != manifest["output"]["recordsSha256"]:
        raise ValueError("Candidate JSONL byte hash mismatch")

    rows = []
    seen = set()
    for line_number, line in enumerate(raw.splitlines(), 1):
        try:
            row = json.loads(line)
        except json.JSONDecodeError as error:
            raise ValueError(f"Invalid JSON at candidate row {line_number}") from error
        if not isinstance(row, dict):
            raise ValueError(f"Candidate row {line_number} is not a JSON object")
        accession = row.get("accessionNumber")
        form = row.get("form")
        if row.get("schemaVersion") != "sec-listing-event-filing-candidate-v1" or not isinstance(accession, str) or not ACCESSION.fullmatch(accession):
            raise ValueError(f"Candidate row {line_number} has an invalid schema or accession")
        if accession in seen:
            raise ValueError(f"Duplicate accession in candidate JSONL: {accession}")
        seen.add(accession)
        if form not in BUILDER.REGISTRATION_FORMS | BUILDER.DELISTING_FORMS:
            raise ValueError(f"Unsupported form code in candidate row {line_number}")
        expected_type = "REGISTRATION_STATEMENT_CANDIDATE" if form in BUILDER.REGISTRATION_FORMS else "DELISTING_NOTICE_CANDIDATE"
        if row.get("candidateType") != expected_type:
            raise ValueError(f"Candidate row {line_number} form/type mismatch")
        if any(row.get(field) is not False for field in ("assertsActualListing", "assertsActualDelisting", "assertsTerminalTradeDate", "assertsSecurityIdentity", "trainingEligible")):
            raise ValueError(f"Candidate row {line_number} overstates evidence or eligibility")
        if any(row.get(field) is not None for field in ("issuerCik", "securityId", "shareClassId", "ticker", "classTitle", "exchange", "cusip")):
            raise ValueError(f"Candidate row {line_number} invents an unparsed security identity field")
        prefix = accession.split("-", 1)[0]
        expected_base = f"https://www.sec.gov/Archives/edgar/data/{int(prefix)}/{accession.replace('-', '')}/"
        if row.get("accessionPrefixCik") != prefix or not row.get("archivesIndexUrl", "").startswith(expected_base):
            raise ValueError(f"Candidate row {line_number} accession URL/prefix mismatch")
        source = row.get("source")
        if not isinstance(source, dict) or source.get("archiveSha256") != manifest["input"]["sha256"] or not isinstance(source.get("entries"), list) or not source["entries"]:
            raise ValueError(f"Candidate row {line_number} source lineage is incomplete")
        contexts = row.get("submissionContextCiks")
        if not isinstance(contexts, list) or contexts != sorted(set(contexts)) or any(not isinstance(value, str) or not CIK.fullmatch(value) for value in contexts):
            raise ValueError(f"Candidate row {line_number} submission CIK contexts are invalid")
        expected_id = hashlib.sha256("\n".join((accession, form, manifest["input"]["sha256"])).encode()).hexdigest()
        if row.get("candidateId") != expected_id:
            raise ValueError(f"Candidate row {line_number} candidate ID mismatch")
        rows.append(row)

    if len(rows) != manifest["output"]["count"] or len(rows) != manifest["counts"]["candidateFilings"]:
        raise ValueError("Candidate row count disagrees with manifest")
    keys = [(row["filingDate"], row["accessionPrefixCik"], row["accessionNumber"], row["form"]) for row in rows]
    if keys != sorted(keys):
        raise ValueError("Candidate rows are not in deterministic order")
    replay = BUILDER.build_candidates(archive_path, manifest["input"]["sha256"])
    replay_lines = "".join(json.dumps(row, sort_keys=True, separators=(",", ":")) + "\n" for row in replay["rows"])
    if hashlib.sha256(replay_lines.encode()).hexdigest() != output_hash:
        raise ValueError("Replayed candidates do not match stored JSONL")
    if replay["counts"] != manifest["counts"]:
        raise ValueError("Replayed candidate counts do not match manifest")
    return {
        "status": "PASS",
        "rows": len(rows),
        "counts": replay["counts"],
        "outputSha256": output_hash,
        "archiveSha256": manifest["input"]["sha256"],
        "trainingEligible": False,
        "actualSecurityEventsEstablished": False,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", required=True, type=Path, help="Candidate JSONL file")
    args = parser.parse_args()
    print(json.dumps(audit_artifact(args.input), indent=2))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, json.JSONDecodeError) as error:
        print(str(error), file=sys.stderr)
        raise SystemExit(1)
