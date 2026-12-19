#!/usr/bin/env python3
"""Offline replay audit for a private SEC Form 25 complete-submission capture."""
from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import os
import stat
import tempfile
from datetime import datetime
import sys
from pathlib import Path

from sec_form25_event_candidates import sha256
_CAPTURE_SPEC = importlib.util.spec_from_file_location(
    "sec_form25_capture_script", Path(__file__).with_name("capture-sec-form25-documents.py"))
if _CAPTURE_SPEC is None or _CAPTURE_SPEC.loader is None:
    raise RuntimeError("Unable to load Form 25 capture implementation")
_CAPTURE = importlib.util.module_from_spec(_CAPTURE_SPEC)
_CAPTURE_SPEC.loader.exec_module(_CAPTURE)
MAX_CAPTURE_BYTES = _CAPTURE.MAX_CAPTURE_BYTES
MAX_CANDIDATES = _CAPTURE.MAX_CANDIDATES
MAX_RESPONSE_BYTES = _CAPTURE.MAX_RESPONSE_BYTES
MAX_ATTEMPTS_PER_ACCESSION = _CAPTURE.MAX_ATTEMPTS_PER_ACCESSION
REPORT_MANIFEST_SHA256 = _CAPTURE.REPORT_MANIFEST_SHA256
REPORT_SHA256 = _CAPTURE.REPORT_SHA256
load_pinned_candidates = _CAPTURE.load_pinned_candidates
archive_base = _CAPTURE.archive_base
same_official_resource = _CAPTURE.same_official_resource
matching_primary_documents = _CAPTURE.matching_primary_documents
normalize_form = _CAPTURE.normalize_form
validate_complete_submission_accession = _CAPTURE.validate_complete_submission_accession
derive_primary_document_match = _CAPTURE.derive_primary_document_match

from sec_form25_event_candidates import (
    sha256,
)


def _private_regular(path: Path, label: str) -> bytes:
    if path.is_symlink() or not path.is_file() or stat.S_IMODE(path.stat().st_mode) & 0o077:
        raise ValueError(f"{label} is absent, unsafe, or not private")
    return path.read_bytes()


def audit_capture(capture_path: Path, expected_root: Path | None = None) -> dict:
    capture_path = Path(os.path.abspath(capture_path))
    root = Path(os.path.abspath(expected_root or ".local-data/research/sec-form25-document-captures"))
    if not capture_path.is_relative_to(root) or capture_path == root:
        raise ValueError("capture path must be under the expected private .local-data root")
    cursor = Path(capture_path.anchor)
    for part in capture_path.parts[1:]:
        cursor /= part
        if cursor.is_symlink():
            raise ValueError(f"capture path contains a symlink: {cursor}")
    if not capture_path.is_dir() or stat.S_IMODE(capture_path.stat().st_mode) & 0o077:
        raise ValueError("capture directory is absent or not private")
    manifest_path = capture_path / "manifest.json"
    manifest_raw = _private_regular(manifest_path, "capture manifest")
    try:
        manifest = json.loads(manifest_raw)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ValueError("capture manifest is invalid JSON") from error
    report, report_raw, candidates = load_pinned_candidates()
    if (manifest.get("schemaVersion") != "sec-form25-complete-submission-capture-v1"
            or manifest.get("status") != "SEC_FORM25_COMPLETE_SUBMISSIONS_CAPTURED_DISCOVERY_ONLY"
            or manifest.get("captureId") != capture_path.name
            or manifest.get("trainingEligible") is not False
            or manifest.get("eventVerified") is not False
            or manifest.get("contactStored") is not False
            or manifest.get("sourceReport", {}).get("sha256") != REPORT_SHA256
            or manifest.get("sourceReport", {}).get("manifestSha256") != REPORT_MANIFEST_SHA256
            or sha256(report_raw) != REPORT_SHA256):
        raise ValueError("capture manifest identity, source pin, privacy, or safety state is invalid")
    records = manifest.get("records")
    if not isinstance(records, list) or len(records) != len(candidates) or len(records) > MAX_CANDIDATES:
        raise ValueError("capture record inventory is incomplete or over cap")
    expected = {item["accession"]: item for item in candidates}
    if len(expected) != len(candidates):
        raise ValueError("source Form 25 accessions are not unique")
    seen: set[str] = set()
    total_bytes = 0
    captured_count = 0
    expected_files = {manifest_path}
    request_count = 0
    http_request_count = 0
    matched = 0
    unresolved = 0
    document_matches = []
    archive_urls = set()
    statuses = {}
    legacy_archive_cik_order_count = 0
    for row in records:
        if not isinstance(row, dict):
            raise ValueError("capture contains a malformed record")
        accession = row.get("accession")
        if accession not in expected or accession in seen:
            raise ValueError("capture accession is unknown or duplicated")
        seen.add(accession)
        original = expected[accession]
        for field in ("form", "primaryDocument", "accessionPrefixCik", "links"):
            if row.get(field) != original.get(field):
                raise ValueError(f"{accession}: capture source field {field} differs from pinned source")
        captured_archive_ciks = row.get("archiveCiks")
        current_archive_ciks = original.get("archiveCiks")
        legacy_archive_ciks = sorted(set(current_archive_ciks), key=lambda value: (len(value), value))
        if captured_archive_ciks not in (current_archive_ciks, legacy_archive_ciks):
            raise ValueError(f"{accession}: archive CIK list is not a valid issuer-context/prefix ordering")
        if captured_archive_ciks != current_archive_ciks:
            legacy_archive_cik_order_count += 1
        if row.get("eventVerified") is not False or row.get("trainingEligible") is not False or row.get("primaryDocumentBodyReviewed") is not False:
            raise ValueError(f"{accession}: capture makes a prohibited promotion or review claim")
        attempts = row.get("completeSubmission", {}).get("archiveAttempts")
        if not isinstance(attempts, list) or not attempts:
            raise ValueError(f"{accession}: archive-attempt lineage is missing")
        if sum(item.get("attempts", 0) for item in attempts) > MAX_ATTEMPTS_PER_ACCESSION:
            raise ValueError(f"{accession}: archive attempt budget exceeded")
        if len(attempts) > len(original["archiveCiks"]):
            raise ValueError(f"{accession}: more archive paths attempted than pinned")
        for index, attempt in enumerate(attempts):
            archive_cik = captured_archive_ciks[index]
            if attempt.get("archiveCik") != archive_cik:
                raise ValueError(f"{accession}: archive path order differs from pinned source")
            url = f"{archive_base(accession, archive_cik)}/{accession}.txt"
            if attempt.get("requestedUrl") != url:
                raise ValueError(f"{accession}: noncanonical SEC archive URL")
            status_code = attempt.get("statusCode")
            if (isinstance(status_code, bool) or not isinstance(status_code, int)
                    or not (status_code in {0, 200, 404} or 400 <= status_code <= 599)):
                raise ValueError(f"{accession}: impossible SEC HTTP status code")
            final_url = attempt.get("finalUrl")
            if not isinstance(final_url, str) or not same_official_resource(final_url, url):
                raise ValueError(f"{accession}: final response URL differs from the exact official SEC resource")
            retrieved = attempt.get("retrievedAt")
            try:
                parsed_retrieved = datetime.fromisoformat(retrieved.replace("Z", "+00:00"))
            except (AttributeError, TypeError, ValueError) as error:
                raise ValueError(f"{accession}: retrieval timestamp is invalid") from error
            if parsed_retrieved.tzinfo is None:
                raise ValueError(f"{accession}: retrieval timestamp lacks an explicit timezone")
            archive_urls.add(url)
            if (isinstance(attempt.get("attempts"), bool) or not isinstance(attempt.get("attempts"), int)
                    or not 1 <= attempt["attempts"] <= MAX_ATTEMPTS_PER_ACCESSION):
                raise ValueError(f"{accession}: HTTP attempt count is invalid")
            if status_code == 404 and attempt["attempts"] != 1:
                raise ValueError(f"{accession}: 404 should advance archive path without retry")
            if attempt.get("statusCode") == 200 and index != len(attempts) - 1:
                raise ValueError(f"{accession}: a success was followed by another archive attempt")
            request_count += 1
            http_request_count += attempt["attempts"]
        if row.get("completeSubmission", {}).get("file") is None:
            if row.get("status") != "complete_submission_unavailable" or row.get("submissionHeader") is not None or row.get("primaryDocumentMatches"):
                raise ValueError(f"{accession}: unresolved fetch has inconsistent output fields")
            if any(attempt.get("statusCode") == 200 for attempt in attempts):
                raise ValueError(f"{accession}: successful SEC HTTP status has no captured submission bytes")
            unresolved += 1
            statuses[row["status"]] = statuses.get(row["status"], 0) + 1
            continue
        file_rel = row["completeSubmission"].get("file")
        if attempts[-1].get("statusCode") != 200:
            raise ValueError(f"{accession}: captured submission bytes lack a final successful HTTP response")
        if file_rel != "complete-submission.txt":
            raise ValueError(f"{accession}: captured file path is invalid")
        file_path = capture_path / "filings" / accession.replace("-", "") / file_rel
        expected_files.add(file_path)
        raw = _private_regular(file_path, f"{accession} complete submission")
        if len(raw) > MAX_RESPONSE_BYTES or len(raw) != row["completeSubmission"].get("bytes") or sha256(raw) != row["completeSubmission"].get("sha256"):
            raise ValueError(f"{accession}: complete-submission bytes/size/hash mismatch")
        total_bytes += len(raw)
        captured_count += 1
        header = validate_complete_submission_accession(raw, accession)
        if row.get("submissionHeader") != header:
            raise ValueError(f"{accession}: parsed SGML header differs from captured record")
        docs = matching_primary_documents(raw, original["form"])
        if row.get("primaryDocumentMatches") != docs:
            raise ValueError(f"{accession}: parsed primary-document metadata differs from capture")
        derived_status, derived_method = derive_primary_document_match(header, docs, original["form"], original["primaryDocument"])
        legacy_generated_path_mismatch = (
            row.get("status") == "primary_document_filename_mismatch"
            and derived_status == "candidate_primary_document_matched"
            and derived_method == "sec_generated_xsl_path_basename"
            and row.get("primaryDocumentMatchMethod") is None
        )
        if row.get("status") != derived_status and not legacy_generated_path_mismatch:
            raise ValueError(f"{accession}: primary-document status does not replay")
        if row.get("primaryDocumentMatchMethod") not in (None, derived_method):
            raise ValueError(f"{accession}: primary-document match method does not replay")
        statuses[derived_status] = statuses.get(derived_status, 0) + 1
        if derived_status == "candidate_primary_document_matched":
            matched += 1
            document_matches.append({
                "accessionNumber": accession,
                "form": original["form"],
                "candidatePrimaryDocumentPath": original["primaryDocument"],
                "submissionFilingName": docs[0].get("filename"),
                "matchMethod": derived_method,
                "completeSubmissionSha256": row["completeSubmission"]["sha256"],
                "caseLinkCount": len(original["links"]),
                "exactQueueSourceAccessionLinkCount": sum(bool(link.get("accessionMatchesQueueSource")) for link in original["links"]),
                "eventVerified": False,
                "trainingEligible": False,
            })
        else:
            unresolved += 1
    if seen != set(expected):
        raise ValueError("capture omitted one or more pinned Form 25 accessions")
    if total_bytes != manifest.get("resourcePolicy", {}).get("capturedBytes") or total_bytes > MAX_CAPTURE_BYTES:
        raise ValueError("aggregate captured byte count does not match manifest or exceeds its cap")
    if manifest.get("resourcePolicy", {}).get("maxBytesPerResponse") != MAX_RESPONSE_BYTES or manifest.get("resourcePolicy", {}).get("maxBytesTotal") != MAX_CAPTURE_BYTES:
        raise ValueError("capture resource-limit contract differs from the audited code")
    policy = manifest.get("requestPolicy", {})
    if (policy.get("maxRequestsPerSecond") != 2 or policy.get("maxAttemptsPerAccession") != MAX_ATTEMPTS_PER_ACCESSION
            or policy.get("candidateCount") != len(records) or policy.get("httpRequestCount") != http_request_count
            or policy.get("contactStored") is not None or manifest.get("contactStored") is not False):
        raise ValueError("request pacing, counts, or contact privacy manifest is invalid")
    actual_files = {path for path in capture_path.glob("**/*") if path.is_file()}
    if actual_files != expected_files:
        raise ValueError("capture contains unmanifested or missing files")
    return {
        "status": "SEC_FORM25_COMPLETE_SUBMISSION_REPLAY_AUDIT_PASSED",
        "captureId": capture_path.name,
        "manifestSha256": sha256(manifest_raw),
        "candidateCount": len(records),
        "capturedSubmissions": captured_count,
        "matchedPrimaryDocumentMetadata": matched,
        "unresolved": unresolved,
        "httpRequestCount": http_request_count,
        "capturedBytes": total_bytes,
        "statuses": statuses,
        "legacyArchiveCikOrderCount": legacy_archive_cik_order_count,
        "documentMatches": document_matches,
        "eventVerified": False,
        "trainingEligible": False,
    }


def write_reconciliation_report(result: dict, output: Path, capture_path: Path) -> Path:
    output = Path(os.path.abspath(output))
    allowed_root = Path(os.path.abspath(".local-data/research"))
    if not output.is_relative_to(allowed_root) or output == allowed_root or output.suffix != ".json":
        raise ValueError("reconciliation output must be a new JSON file under .local-data/research")
    cursor = Path(output.anchor)
    for part in output.parts[1:]:
        cursor /= part
        if cursor.exists() or cursor.is_symlink():
            info = cursor.lstat()
            if stat.S_ISLNK(info.st_mode):
                raise ValueError(f"symlink path rejected: {cursor}")
            if cursor != output and not stat.S_ISDIR(info.st_mode):
                raise ValueError(f"non-directory path component rejected: {cursor}")
    output.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    if stat.S_IMODE(output.parent.stat().st_mode) & 0o077 or output.exists() or output.is_symlink():
        raise ValueError("reconciliation destination exists or its directory is not private")
    capture_manifest_path = Path(capture_path) / "manifest.json"
    capture_manifest = _private_regular(capture_manifest_path, "capture manifest")
    report = {
        "schemaVersion": "sec-form25-document-metadata-reconciliation-v1",
        "status": result["status"],
        "captureId": result["captureId"],
        "captureManifestSha256": sha256(capture_manifest),
        "candidateCount": result["candidateCount"],
        "capturedSubmissions": result["capturedSubmissions"],
        "matchedPrimaryDocumentMetadata": result["matchedPrimaryDocumentMetadata"],
        "unresolved": result["unresolved"],
        "httpRequestCount": result["httpRequestCount"],
        "capturedBytes": result["capturedBytes"],
        "statuses": result["statuses"],
        "matches": result["documentMatches"],
        "semantics": {"bodyReviewed": False, "classVerified": False, "lastTradeVerified": False,
                      "terminalProceedsVerified": False, "eventVerified": False, "trainingEligible": False},
    }
    raw = (json.dumps(report, sort_keys=True, indent=2) + "\n").encode()
    manifest_path = Path(str(output) + ".manifest.json")
    if manifest_path.exists() or manifest_path.is_symlink():
        raise FileExistsError("refusing to overwrite reconciliation manifest")
    sidecar = {"schemaVersion": "sec-form25-document-metadata-reconciliation-manifest-v1",
               "status": result["status"], "output": {"path": str(output.relative_to(Path.cwd())),
               "sha256": sha256(raw), "bytes": len(raw)}, "captureManifestSha256": sha256(capture_manifest),
               "trainingEligible": False}
    sidecar_raw = (json.dumps(sidecar, sort_keys=True, indent=2) + "\n").encode()
    fd, temporary = tempfile.mkstemp(prefix=f".{output.name}.", suffix=".tmp", dir=output.parent)
    manifest_fd, manifest_temporary = tempfile.mkstemp(prefix=f".{manifest_path.name}.", suffix=".tmp", dir=output.parent)
    created_report = False
    try:
        for file_fd, content in ((fd, raw), (manifest_fd, sidecar_raw)):
            os.fchmod(file_fd, 0o600)
            with os.fdopen(file_fd, "wb") as stream:
                stream.write(content)
                stream.flush()
                os.fsync(stream.fileno())
        os.link(temporary, output)
        created_report = True
        os.link(manifest_temporary, manifest_path)
    except Exception:
        if created_report:
            output.unlink(missing_ok=True)
        raise
    finally:
        for path in (temporary, manifest_temporary):
            Path(path).unlink(missing_ok=True)
    return output


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--capture", type=Path, required=True)
    parser.add_argument("--output", type=Path, help="optional immutable private reconciliation report under .local-data/research")
    args = parser.parse_args()
    try:
        result = audit_capture(args.capture)
        output = write_reconciliation_report(result, args.output, args.capture) if args.output else None
    except (OSError, ValueError, KeyError, TypeError, json.JSONDecodeError) as error:
        print(f"AUDIT_FAILED: {error}", file=sys.stderr)
        return 2
    summary = {key: value for key, value in result.items() if key != "documentMatches"}
    if output:
        summary["reconciliationReport"] = str(output)
    print(json.dumps(summary, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
