#!/usr/bin/env python3
"""Offline replay auditor for discovery-only SEC candidate filing captures."""
from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import os
import stat
import sys
from datetime import datetime
from pathlib import Path

_RESEARCH_DIR = str(Path(__file__).resolve().parent)
if _RESEARCH_DIR not in sys.path:
    sys.path.insert(0, _RESEARCH_DIR)

_CAPTURE_SPEC = importlib.util.spec_from_file_location("sec_candidate_filing_capture", Path(__file__).with_name("capture-sec-candidate-filings.py"))
if _CAPTURE_SPEC is None or _CAPTURE_SPEC.loader is None:
    raise RuntimeError("Could not load SEC candidate capture replay logic")
_CAPTURE = importlib.util.module_from_spec(_CAPTURE_SPEC)
_CAPTURE_SPEC.loader.exec_module(_CAPTURE)
_DOC_EVIDENCE_SPEC = importlib.util.spec_from_file_location(
    "sec_form25_document_evidence", Path(__file__).with_name("sec_form25_document_evidence.py"))
if _DOC_EVIDENCE_SPEC is None or _DOC_EVIDENCE_SPEC.loader is None:
    raise RuntimeError("Could not load terminal settlement text triage")
_DOC_EVIDENCE = importlib.util.module_from_spec(_DOC_EVIDENCE_SPEC)
_DOC_EVIDENCE_SPEC.loader.exec_module(_DOC_EVIDENCE)

sha256 = lambda data: hashlib.sha256(data).hexdigest()


def audit_candidate_capture(capture_dir: Path, report_path: Path = _CAPTURE.DEFAULT_REPORT,
                            expected_report_sha256: str = _CAPTURE.EXPECTED_REPORT_SHA256) -> dict:
    capture_dir = Path(os.path.abspath(capture_dir))
    _CAPTURE.reject_symlink_path(capture_dir)
    local_root = Path(".local-data").resolve(strict=True)
    if not capture_dir.is_relative_to(local_root) or capture_dir == local_root or not capture_dir.is_dir():
        raise ValueError("candidate capture must be a directory below .local-data")
    manifest_path = capture_dir / "manifest.json"
    if manifest_path.is_symlink() or not manifest_path.is_file():
        raise ValueError("candidate capture manifest is absent or unsafe")
    manifest_bytes = manifest_path.read_bytes()
    manifest = json.loads(manifest_bytes)
    selection_profile = manifest.get("selectionProfile", "priority-30d")
    report, report_bytes, candidates, link_count = _CAPTURE.read_candidate_report(
        report_path, expected_report_sha256, selection_profile
    )
    report_path = Path(os.path.abspath(report_path))
    if stat.S_IMODE(manifest_path.stat().st_mode) & 0o077:
        raise ValueError("candidate capture manifest is not private (mode 0600)")
    if manifest.get("schemaVersion") not in {1, 2} or manifest.get("status") != "SEC_PAYOUT_CANDIDATE_SUBMISSIONS_CAPTURED_DISCOVERY_ONLY":
        raise ValueError("candidate capture status/schema is invalid")
    if manifest.get("captureId") != capture_dir.name:
        raise ValueError("capture ID does not match output directory")
    if manifest.get("eventVerified") is not False or manifest.get("trainingEligible") is not False:
        raise ValueError("candidate capture must remain unverified and training-ineligible")
    if manifest.get("report") != {"path": str(report_path), "sha256": sha256(report_bytes), "sizeBytes": len(report_bytes)}:
        raise ValueError("candidate capture report path/hash/size do not match the pinned report")
    policy = manifest.get("requestPolicy", {})
    expected_retry_policy = {"maxAttemptsPerAccession": _CAPTURE.MAX_TRANSIENT_ATTEMPTS,
        "retryableHttpStatuses": sorted(_CAPTURE.RETRYABLE_HTTP_STATUSES)}
    if (policy.get("maxRequestsPerSecond") != 2 or policy.get("contactStored") is not False
            or policy.get("retryPolicy") != expected_retry_policy):
        raise ValueError("candidate capture request policy is invalid")
    expected_selection = {"dayOffsetAbsMax": 30, "8KForms": sorted(_CAPTURE.ALLOWED_8K_FORMS),
        "8KItemsAny": sorted(_CAPTURE.ALLOWED_8K_ITEMS), "otherForms": sorted(_CAPTURE.ALLOWED_OTHER_FORMS),
        "archiveCikSource": "pinned-source-event-issuerCik",
        "selectedEventAccessionLinks": link_count, "selectedUniqueAccessions": len(candidates)}
    if manifest.get("schemaVersion") == 2:
        expected_selection.update({
            "supplementalForms": sorted(_CAPTURE.SUPPLEMENTAL_30D_FORMS),
            "excludedPriorCapture": ({"captureId": _CAPTURE.BASE_CAPTURE_ID,
                "manifestSha256": _CAPTURE.BASE_CAPTURE_MANIFEST_SHA256, "uniqueAccessions": 96}
                if selection_profile == "supplemental-30d" else None),
        })
        if manifest.get("selectionProfile") != selection_profile:
            raise ValueError("candidate capture selection profile does not replay")
    if manifest.get("selectionPolicy") != expected_selection or manifest.get("candidateCount") != len(candidates):
        raise ValueError("candidate capture selection policy/count does not replay")
    if selection_profile not in {"priority-30d", "supplemental-30d"}:
        raise ValueError("candidate capture selection profile is unsupported")
    if manifest.get("schemaVersion") == 2:
        resources = manifest.get("resourcePolicy")
        if resources != {"maxBytesPerResponse": _CAPTURE.MAX_RESPONSE_BYTES,
                "maxBytesTotal": _CAPTURE.MAX_CAPTURE_BYTES,
                "capturedResponseBytes": resources.get("capturedResponseBytes") if isinstance(resources, dict) else None}:
            raise ValueError("candidate capture byte limits do not match the reviewed policy")
        declared_bytes = resources.get("capturedResponseBytes")
        if isinstance(declared_bytes, bool) or not isinstance(declared_bytes, int) or not 0 <= declared_bytes <= _CAPTURE.MAX_CAPTURE_BYTES:
            raise ValueError("candidate capture aggregate byte count is invalid")
    records = manifest.get("records")
    if not isinstance(records, list) or len(records) != len(candidates):
        raise ValueError("candidate capture accession count differs from selection replay")
    if [row.get("accession") for row in records] != [row["accession"] for row in candidates]:
        raise ValueError("captured accession order differs from deterministic report selection")

    expected_files = {"manifest.json"}
    captured = verified_match_count = unresolved = requests = http_requests = captured_bytes = 0
    settlement_scanned_submissions = settlement_parse_failures = settlement_documents = 0
    entitlement_candidate_count = settlement_candidate_count = 0
    settlement_evidence_candidates = []
    for record, expected in zip(records, candidates):
        for key in ("accession", "form", "primaryDocument", "candidateItems", "archiveCiks", "sourceEventLinks"):
            if record.get(key) != expected.get(key):
                raise ValueError(f"{record.get('accession')}: source candidate field {key} does not replay")
        if record.get("eventVerified") is not False or record.get("trainingEligible") is not False:
            raise ValueError(f"{record.get('accession')}: candidate record must remain unverified/training-ineligible")
        accession = record["accession"]
        source = record.get("completeSubmission", {})
        attempts = source.get("attempts")
        if isinstance(attempts, bool) or not isinstance(attempts, int) or attempts < 1:
            raise ValueError(f"{accession}: invalid HTTP attempt count")
        archive_attempts = source.get("archiveAttempts")
        archive_ciks = expected["archiveCiks"]
        if not isinstance(archive_attempts, list) or not 1 <= len(archive_attempts) <= len(archive_ciks):
            raise ValueError(f"{accession}: archive-CIK path-attempt trace is absent or malformed")
        attempt_total = 0
        resolved = False
        for path_index, path_attempt in enumerate(archive_attempts):
            archive_cik = archive_ciks[path_index]
            expected_url = f"{_CAPTURE.archive_base(accession, archive_cik)}/{accession}.txt"
            if (path_attempt.get("archiveCik") != archive_cik or path_attempt.get("requestedUrl") != expected_url
                    or not _CAPTURE.same_official_resource(path_attempt.get("finalUrl", ""), expected_url)):
                raise ValueError(f"{accession}: archive-CIK URL is incorrect or redirected")
            datetime.fromisoformat(path_attempt["retrievedAt"].replace("Z", "+00:00"))
            path_attempts = path_attempt.get("attempts")
            if isinstance(path_attempts, bool) or not isinstance(path_attempts, int) or not 1 <= path_attempts <= _CAPTURE.MAX_TRANSIENT_ATTEMPTS:
                raise ValueError(f"{accession}: invalid per-path transient attempt count")
            attempt_total += path_attempts
            if path_attempt.get("statusCode") == 200:
                if path_index != len(archive_attempts) - 1:
                    raise ValueError(f"{accession}: archive path attempts continue after a successful response")
                resolved = True
            elif path_attempt.get("statusCode") != 404 or path_index == len(archive_attempts) - 1 and len(archive_attempts) != len(archive_ciks):
                raise ValueError(f"{accession}: unsuccessful archive path sequence is incomplete or invalid")
        last_attempt = archive_attempts[-1]
        if attempt_total > _CAPTURE.MAX_TRANSIENT_ATTEMPTS:
            raise ValueError(f"{accession}: HTTP attempts exceed the per-accession retry budget")
        if (source.get("requestedUrl") != last_attempt["requestedUrl"]
                or source.get("finalUrl") != last_attempt["finalUrl"]
                or source.get("retrievedAt") != last_attempt["retrievedAt"]
                or source.get("statusCode") != last_attempt["statusCode"]
                or attempts != attempt_total):
            raise ValueError(f"{accession}: aggregate archive request metadata does not replay")
        file_path = capture_dir / "filings" / accession.replace("-", "") / "complete-submission.txt"
        if source.get("statusCode") == 404:
            if (resolved or source.get("bytes") is not None or source.get("sha256") is not None
                    or source.get("file") is not None or file_path.exists()
                    or record.get("submissionHeader") is not None or record.get("primaryDocumentMatches") != []
                    or record.get("status") != "complete_submission_unavailable"):
                raise ValueError(f"{accession}: 404 metadata or unresolved status is inconsistent")
            unresolved += 1
            requests += 1
            http_requests += attempts
            continue
        if not resolved or source.get("statusCode") != 200 or source.get("file") != "complete-submission.txt":
            raise ValueError(f"{accession}: complete submission has an invalid HTTP status/file")
        if file_path.is_symlink() or not file_path.is_file():
            raise ValueError(f"{accession}: complete submission is missing or unsafe")
        raw = file_path.read_bytes()
        if len(raw) > _CAPTURE.MAX_RESPONSE_BYTES:
            raise ValueError(f"{accession}: complete submission exceeds the per-response byte cap")
        if source.get("bytes") != len(raw) or source.get("sha256") != sha256(raw):
            raise ValueError(f"{accession}: complete-submission raw bytes do not match their hash")
        try:
            header = _CAPTURE.validate_complete_submission_accession(raw, accession)
        except ValueError as error:
            raise ValueError(f"{accession}: submission header accession mismatch: {error}") from error
        if record.get("submissionHeader") != header:
            raise ValueError(f"{accession}: stored submission header does not replay from bytes")
        matches = _CAPTURE.matching_primary_documents(raw, record["form"])
        if matches != record.get("primaryDocumentMatches"):
            raise ValueError(f"{accession}: SGML TYPE/FILENAME matches do not replay")
        if _CAPTURE.normalize_form(header["conformedSubmissionType"]) != _CAPTURE.normalize_form(record["form"]):
            expected_status = "submission_form_mismatch"
        elif not matches:
            expected_status = "primary_document_not_found"
        elif len(matches) > 1:
            expected_status = "primary_document_ambiguous"
        elif not matches[0]["filename"]:
            expected_status = "primary_document_metadata_incomplete"
        elif matches[0]["filename"] != record["primaryDocument"]:
            expected_status = "primary_document_filename_mismatch"
        else:
            expected_status = "candidate_primary_document_matched"
        if record.get("status") != expected_status:
            raise ValueError(f"{accession}: status does not match exact SGML primaryDocument replay")
        try:
            text_audit = _DOC_EVIDENCE.terminal_settlement_submission_summary(raw)
        except ValueError:
            settlement_parse_failures += 1
        else:
            if text_audit["submissionSha256"] != source["sha256"]:
                raise ValueError(f"{accession}: terminal text triage did not retain the captured submission hash")
            settlement_scanned_submissions += 1
            settlement_documents += text_audit["candidateDocumentCount"]
            entitlement_candidate_count += text_audit["contractualEntitlementCandidateCount"]
            settlement_candidate_count += text_audit["settlementEvidenceCandidateCount"]
            for item in text_audit["candidates"]:
                if item["status"] == "settlement_evidence_candidate":
                    event_links = [{key: link.get(key) for key in (
                        "eventId", "issuerCik", "ticker", "sec_id", "bucket",
                        "sourceDelistingAccession", "delistDate", "candidateForm", "candidateFilingDate")}
                        for link in record.get("sourceEventLinks", [])]
                    settlement_evidence_candidates.append({
                        "accession": accession,
                        "submissionSha256": source["sha256"],
                        **item,
                        "sourceEventLinks": event_links,
                        "eventSecurityLinkage": "NOT_ESTABLISHED_REQUIRES_MANUAL_REVIEW",
                        "humanReviewed": False,
                        "settlementVerified": False,
                        "trainingEligible": False,
                    })
        if expected_status == "candidate_primary_document_matched":
            verified_match_count += 1
        else:
            unresolved += 1
        expected_files.add(f"filings/{accession.replace('-', '')}/complete-submission.txt")
        captured += 1
        captured_bytes += len(raw)
        requests += 1
        http_requests += attempts

    actual_files = set()
    for item in capture_dir.rglob("*"):
        if item.is_symlink():
            raise ValueError(f"capture contains a symlink: {item}")
        if item.is_file():
            actual_files.add(item.relative_to(capture_dir).as_posix())
        elif not item.is_dir():
            raise ValueError(f"capture contains a non-regular filesystem entry: {item}")
    if actual_files != expected_files:
        raise ValueError("candidate capture contains missing or unexpected files")
    for directory in [capture_dir, *[item for item in capture_dir.rglob("*") if item.is_dir()]]:
        if stat.S_IMODE(directory.stat().st_mode) & 0o077:
            raise ValueError(f"capture directory is not private: {directory}")
    for relative in sorted(actual_files - {"manifest.json"}):
        if stat.S_IMODE((capture_dir / relative).stat().st_mode) & 0o077:
            raise ValueError(f"captured file is not private: {relative}")
    if (policy.get("requestCount") != requests or requests != len(candidates)
            or policy.get("httpRequestCount") != http_requests):
        raise ValueError("request count does not equal one complete-submission request per selected accession")
    if captured_bytes > _CAPTURE.MAX_CAPTURE_BYTES:
        raise ValueError("candidate capture exceeds the aggregate response byte cap")
    if manifest.get("schemaVersion") == 2 and captured_bytes != declared_bytes:
        raise ValueError("candidate capture aggregate byte count does not match the stored files")
    return {"status": "SEC_PAYOUT_CANDIDATE_CAPTURE_AUDIT_PASSED", "captureId": manifest["captureId"],
        "candidateAccessions": len(records), "sourceEventLinks": link_count,
        "capturedCompleteSubmissions": captured, "exactPrimaryDocumentMatches": verified_match_count,
        "unresolved": unresolved, "requestCount": requests, "httpRequestCount": http_requests,
        "terminalSettlementTextTriage": {
            "schemaVersion": "terminal-settlement-text-triage-v1",
            "status": "DISCOVERY_ONLY_UNREVIEWED",
            "scannedSubmissions": settlement_scanned_submissions,
            "unparseableSubmissions": settlement_parse_failures,
            "documentsWithCandidates": settlement_documents,
            "contractualEntitlementTextCandidates": entitlement_candidate_count,
            "settlementEvidenceCandidates": settlement_candidate_count,
            "settlementEvidenceCandidateReferences": settlement_evidence_candidates,
            "evidenceVerified": False,
            "terminalProceeds": None,
            "trainingEligible": False,
        },
        "eventVerified": False, "trainingEligible": False, "manifestSha256": sha256(manifest_bytes)}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--capture", required=True, type=Path)
    parser.add_argument("--report", type=Path, default=_CAPTURE.DEFAULT_REPORT)
    args = parser.parse_args()
    try:
        print(json.dumps(audit_candidate_capture(args.capture, args.report), indent=2))
    except (OSError, ValueError, KeyError, TypeError, json.JSONDecodeError) as error:
        parser.error(str(error))


if __name__ == "__main__":
    main()
