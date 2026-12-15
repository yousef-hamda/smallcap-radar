#!/usr/bin/env python3
"""Offline replay audit for SEC terminal-filing evidence captures."""
from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import os
import re
import stat
import urllib.parse
from datetime import datetime
from pathlib import Path

_CAPTURE_SPEC = importlib.util.spec_from_file_location("sec_terminal_filing_capture", Path(__file__).with_name("capture-sec-terminal-filings.py"))
if _CAPTURE_SPEC is None or _CAPTURE_SPEC.loader is None:
    raise RuntimeError("Could not load SEC terminal-filing capture verifier")
_CAPTURE_MODULE = importlib.util.module_from_spec(_CAPTURE_SPEC)
_CAPTURE_SPEC.loader.exec_module(_CAPTURE_MODULE)

sha256 = lambda value: hashlib.sha256(value).hexdigest()


def same_sec_path(final_url: str, requested_url: str) -> bool:
    final = urllib.parse.urlparse(final_url)
    requested = urllib.parse.urlparse(requested_url)
    return (final.scheme == requested.scheme == "https" and final.hostname in _CAPTURE_MODULE.SEC_HOSTS
            and requested.hostname in _CAPTURE_MODULE.SEC_HOSTS and final.path == requested.path
            and not final.query and not final.fragment and not final.username and not final.password)


def audit_capture(capture_dir: Path, review_snapshot: Path) -> dict:
    capture_dir = Path(os.path.abspath(capture_dir))
    _CAPTURE_MODULE.reject_symlink_path(capture_dir)
    if not capture_dir.is_dir():
        raise ValueError("capture path must be a directory")
    review_snapshot = Path(os.path.abspath(review_snapshot))
    source_manifest, queue_bytes, queue_rows = _CAPTURE_MODULE.read_review_queue(review_snapshot)
    candidates, excluded = _CAPTURE_MODULE.accession_candidates(queue_rows)

    manifest_path = capture_dir / "manifest.json"
    if manifest_path.is_symlink() or not manifest_path.is_file():
        raise ValueError("capture manifest is absent or not a regular file")
    manifest_bytes = manifest_path.read_bytes()
    manifest = json.loads(manifest_bytes)
    if manifest.get("schemaVersion") != 1 or manifest.get("status") != "SEC_TERMINAL_COMPLETE_SUBMISSION_CAPTURE_COMPLETE":
        raise ValueError("capture manifest status/schema is invalid")
    if manifest.get("captureId") != capture_dir.name:
        raise ValueError("capture id does not match its directory")
    if manifest.get("trainingEligible") is not False or manifest.get("eventVerified") is not False:
        raise ValueError("capture must remain explicitly unverified and training-ineligible")
    if manifest.get("requestPolicy", {}).get("maxRequestsPerSecond") != 2 or manifest.get("requestPolicy", {}).get("contactStored") is not False:
        raise ValueError("capture request-policy metadata is invalid")
    notes = manifest.get("scopeNotes", [])
    if (not any("do not generally establish" in note for note in notes)
            or not any("exact TYPE matches" in note for note in notes)
            or not any("complete submission" in note for note in notes)):
        raise ValueError("capture scope must distinguish delisting notices from payout evidence")
    source = manifest.get("sourceReviewSnapshot", {})
    if (source.get("snapshotId") != source_manifest.get("snapshotId")
            or source.get("queueSha256") != sha256(queue_bytes)
            or source.get("queueBytes") != len(queue_bytes)):
        raise ValueError("capture does not reference the supplied immutable review queue")
    if manifest.get("candidateCount") != len(candidates) or manifest.get("eligibleQueueRowCount") != sum((row.get("bucket") or "").lower() in _CAPTURE_MODULE.BUCKETS for row in queue_rows):
        raise ValueError("capture candidate coverage counts do not match the pinned queue")
    if manifest.get("excludedCases") != excluded:
        raise ValueError("capture exclusions do not replay from the pinned queue")
    expected_forms = {form: sum(row["form"] == form for row in candidates) for form in sorted({row["form"] for row in candidates})}
    if manifest.get("formCounts") != expected_forms:
        raise ValueError("manifest form counts do not replay from the pinned queue")
    records = manifest.get("records")
    if not isinstance(records, list) or len(records) != len(candidates):
        raise ValueError("capture record count does not match unique valid accession count")
    if [row.get("accession") for row in records] != [row.get("accession") for row in candidates]:
        raise ValueError("captured accession list/order differs from the frozen review queue")

    expected_files = {"manifest.json"}
    captured_submissions = validated_headers = unique_matches = unresolved_count = total_requests = 0
    for record, expected in zip(records, candidates):
        for key in ("cik", "form", "bucket", "eventId", "sourceRowHash", "sourceCases"):
            if record.get(key) != expected.get(key):
                raise ValueError(f"record {record.get('accession')} does not preserve queue field {key}")
        if record.get("eventVerified") is not False or record.get("trainingEligible") is not False:
            raise ValueError("per-event capture must remain unverified and training-ineligible")
        accession = record["accession"]
        base = _CAPTURE_MODULE.archive_base(accession)
        folder = capture_dir / "filings" / accession.replace("-", "")
        expected_url = f"{base}/{accession}.txt"
        source = record.get("completeSubmission", {})
        if source.get("requestedUrl") != expected_url or not same_sec_path(source.get("finalUrl", ""), expected_url):
            raise ValueError(f"{accession}: complete-submission URL is not the requested official SEC resource")
        datetime.fromisoformat(source["retrievedAt"].replace("Z", "+00:00"))
        status = record.get("status")
        submission_path = folder / "complete-submission.txt"
        if source.get("statusCode") == 404:
            if (source.get("bytes") is not None or source.get("sha256") is not None
                    or source.get("file") is not None or submission_path.exists()
                    or record.get("primaryDocumentMatches") != []):
                raise ValueError(f"{accession}: complete-submission 404 metadata/files are inconsistent")
            if status != "complete_submission_unavailable":
                raise ValueError(f"{accession}: complete-submission 404 is not marked unavailable")
            if record.get("submissionHeader") is not None:
                raise ValueError(f"{accession}: unavailable complete submission cannot have parsed header fields")
            unresolved_count += 1
            total_requests += 1
            continue
        if source.get("statusCode") != 200 or source.get("file") != "complete-submission.txt":
            raise ValueError(f"{accession}: complete-submission status is neither success nor the explicitly handled 404")
        if submission_path.is_symlink() or not submission_path.is_file():
            raise ValueError(f"{accession}: captured complete submission is absent or unsafe")
        submission_bytes = submission_path.read_bytes()
        if source.get("bytes") != len(submission_bytes) or source.get("sha256") != sha256(submission_bytes):
            raise ValueError(f"{accession}: complete-submission bytes do not match their source hash")
        try:
            header = _CAPTURE_MODULE.validate_complete_submission_header(submission_bytes, accession, record["form"])
        except ValueError as error:
            raise ValueError(f"{accession}: complete-submission header does not match the requested accession/form: {error}") from error
        if record.get("submissionHeader") not in (None, header):
            raise ValueError(f"{accession}: saved parsed header fields do not match captured source bytes")
        validated_headers += 1
        matches = _CAPTURE_MODULE.matching_primary_documents(submission_bytes, record["form"])
        if matches != record.get("primaryDocumentMatches"):
            raise ValueError(f"{accession}: SGML TYPE/FILENAME matching does not replay")
        if status == "primary_document_not_found":
            if matches:
                raise ValueError(f"{accession}: missing-document status has exact SGML TYPE matches")
            unresolved_count += 1
        elif status == "primary_document_ambiguous":
            if len(matches) < 2:
                raise ValueError(f"{accession}: ambiguous-document status lacks multiple exact SGML TYPE matches")
            unresolved_count += 1
        elif status == "primary_document_metadata_incomplete":
            if len(matches) != 1 or matches[0]["filename"]:
                raise ValueError(f"{accession}: incomplete document metadata status does not replay")
            unresolved_count += 1
        elif status == "primary_document_type_matched":
            if len(matches) != 1 or not matches[0]["filename"]:
                raise ValueError(f"{accession}: unique TYPE/FILENAME match does not replay")
            unique_matches += 1
        else:
            raise ValueError(f"{accession}: unknown complete-submission review status {status}")
        expected_files.add(f"filings/{accession.replace('-', '')}/complete-submission.txt")
        captured_submissions += 1
        total_requests += 1

    actual_files = set()
    for item in capture_dir.rglob("*"):
        if item.is_symlink():
            raise ValueError(f"capture contains a symlink: {item}")
        if item.is_file():
            actual_files.add(item.relative_to(capture_dir).as_posix())
        elif not item.is_dir():
            raise ValueError(f"capture contains a non-regular filesystem entry: {item}")
    if actual_files != expected_files:
        raise ValueError("capture file set has missing or unexpected files")
    for item in [capture_dir, *[p for p in capture_dir.rglob("*") if p.is_dir()]]:
        if stat.S_IMODE(item.stat().st_mode) & 0o077:
            raise ValueError(f"capture directory is not private: {item}")
    for rel in sorted(actual_files - {"manifest.json"}):
        if stat.S_IMODE((capture_dir / rel).stat().st_mode) & 0o077:
            raise ValueError(f"captured source file is not private: {rel}")
    if manifest["requestPolicy"].get("requestCount") != total_requests:
        raise ValueError("request-count metadata differs from captured artifacts")
    return {"status": "SEC_TERMINAL_COMPLETE_SUBMISSION_AUDIT_PASSED", "captureId": manifest["captureId"],
            "candidateCount": len(records), "capturedCompleteSubmissions": captured_submissions,
            "validatedSubmissionHeaders": validated_headers, "uniqueTypeFilenameMatches": unique_matches,
            "unresolvedCases": unresolved_count + len(excluded), "excludedInvalidQueueCases": len(excluded),
            "requestCount": total_requests, "manifestSha256": sha256(manifest_bytes),
            "eventVerified": False, "trainingEligible": False}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--capture", required=True, type=Path)
    parser.add_argument("--review-snapshot", required=True, type=Path)
    args = parser.parse_args()
    try:
        print(json.dumps(audit_capture(args.capture, args.review_snapshot), indent=2))
    except (OSError, ValueError, KeyError, TypeError, json.JSONDecodeError) as error:
        parser.error(str(error))


if __name__ == "__main__":
    main()
