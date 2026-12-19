#!/usr/bin/env python3
"""Capture bounded SEC complete-submission bytes for pinned Form 25 candidates.

The capture is private and discovery-only. It validates accession, form and
primary-document metadata; it never labels the candidate's actual security or
shareholder outcome.
"""
from __future__ import annotations

import argparse
import email.utils
import hashlib
import importlib.util
import json
import os
import posixpath
import shutil
import stat
import tempfile
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable

from sec_form25_event_candidates import sha256

_SEC = Path(__file__).with_name("capture-sec-terminal-filings.py")
_SPEC = importlib.util.spec_from_file_location("sec_form25_capture_helpers", _SEC)
if _SPEC is None or _SPEC.loader is None:
    raise RuntimeError("Unable to load SEC request validators")
_HELPERS = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(_HELPERS)

validate_user_agent = _HELPERS.validate_user_agent
archive_base = _HELPERS.archive_base
request_bytes = _HELPERS.request_bytes
same_official_resource = _HELPERS.same_official_resource
validate_complete_submission_accession = _HELPERS.validate_complete_submission_accession
matching_primary_documents = _HELPERS.matching_primary_documents
normalize_form = _HELPERS._normalize_form

REPORT_PATH = Path(".local-data/research/sec-form25-event-candidates/form25-effective-date-20261028-v4.json")
REPORT_SHA256 = "64dc738626f93cc297ac244f0736280ddc52f28ba084162103289b8b4f7df7fc"
REPORT_MANIFEST_SHA256 = "952118f072b49a7173475fef003256fde4edef1ec09be48086fa093a9f32fac4"
OUTPUT_ROOT = Path(".local-data/research/sec-form25-document-captures")
MAX_CANDIDATES = 600
MAX_RESPONSE_BYTES = 64 * 1024 * 1024
MAX_CAPTURE_BYTES = 512 * 1024 * 1024
MAX_ATTEMPTS_PER_ACCESSION = 4
MIN_REQUEST_INTERVAL = 0.5
RETRY_BACKOFF = (2.0, 5.0, 15.0)
RETRYABLE = {429, 500, 502, 503, 504}


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def derive_primary_document_match(header: dict | None, documents: list[dict], form: str,
                                  candidate_path: str) -> tuple[str, str | None]:
    if header is None:
        return "complete_submission_unavailable", None
    if normalize_form(header["conformedSubmissionType"]) != normalize_form(form):
        return "submission_form_mismatch", None
    if not documents:
        return "primary_document_not_found", None
    if len(documents) > 1:
        return "primary_document_ambiguous", None
    filename = documents[0].get("filename", "")
    if filename == candidate_path:
        return "candidate_primary_document_matched", "exact_filename"
    # SEC's submissions API may name a generated XSL rendering path such as
    # xslF25X02/primary_doc.xml, while the source SGML FILENAME remains the
    # archived document basename. Restrict this equivalence to that known
    # presentation path; never strip arbitrary directories.
    if candidate_path.startswith("xslF25X02/") and filename == posixpath.basename(candidate_path):
        return "candidate_primary_document_matched", "sec_generated_xsl_path_basename"
    return "primary_document_filename_mismatch", None


def read_json(path: Path, label: str) -> tuple[dict, bytes]:
    path = Path(os.path.abspath(path))
    if path.is_symlink() or not path.is_file():
        raise ValueError(f"{label} is absent or unsafe")
    raw = path.read_bytes()
    try:
        data = json.loads(raw)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ValueError(f"{label} is invalid JSON") from error
    if not isinstance(data, dict):
        raise ValueError(f"{label} must be an object")
    return data, raw


def order_archive_ciks(issuer_context_ciks: list[str], accession_prefix_cik: str) -> list[str]:
    issuer_ciks = sorted(set(issuer_context_ciks), key=lambda value: (len(value), value))
    return issuer_ciks + ([accession_prefix_cik] if accession_prefix_cik not in issuer_ciks else [])


def load_pinned_candidates(report_path: Path = REPORT_PATH) -> tuple[dict, bytes, list[dict]]:
    report_path = Path(os.path.abspath(report_path))
    report, report_raw = read_json(report_path, "pinned Form 25 candidate report")
    if (sha256(report_raw) != REPORT_SHA256
            or report.get("status") != "SEC_FORM25_EFFECTIVE_DATE_CROSSCHECK_DISCOVERY_ONLY"
            or report.get("semantics", {}).get("trainingEligible") is not False):
        raise ValueError("Form 25 report hash/status does not match the pinned discovery-only source")
    manifest_path = Path(str(report_path) + ".manifest.json")
    manifest, manifest_raw = read_json(manifest_path, "pinned Form 25 candidate manifest")
    if (sha256(manifest_raw) != REPORT_MANIFEST_SHA256
            or manifest.get("output", {}).get("sha256") != REPORT_SHA256
            or manifest.get("trainingEligible") is not False):
        raise ValueError("Form 25 report manifest hash or safety state is invalid")
    links = report.get("links")
    if not isinstance(links, list):
        raise ValueError("Form 25 report lacks an event link array")
    grouped: dict[str, dict] = {}
    for link in links:
        if (not isinstance(link, dict) or link.get("eventVerified") is not False
                or link.get("trainingEligible") is not False):
            raise ValueError("Form 25 report has malformed/promoted event links")
        accession, form, filename = link.get("accessionNumber"), link.get("form"), link.get("primaryDocument")
        if not isinstance(accession, str) or not _HELPERS.ACCESSION.fullmatch(accession):
            raise ValueError("Form 25 link has an invalid accession")
        if form not in {"25", "25/A", "25-NSE", "25-NSE/A"}:
            raise ValueError(f"{accession}: unapproved Form 25 family")
        if not isinstance(filename, str) or not filename or filename in {".", ".."} or ".." in filename.split("/") or "\\" in filename:
            raise ValueError(f"{accession}: unsafe primary-document path")
        prefix = link.get("accessionPrefixCik")
        if not isinstance(prefix, str) or not _HELPERS.CIK.fullmatch(prefix):
            raise ValueError(f"{accession}: accession-prefix archive CIK is invalid")
        candidate = grouped.get(accession)
        if candidate is None:
            candidate = {"accession": accession, "form": form, "primaryDocument": filename,
                         "accessionPrefixCik": str(int(prefix)), "archiveCiks": [], "links": []}
            grouped[accession] = candidate
        elif (candidate["form"], candidate["primaryDocument"]) != (form, filename):
            raise ValueError(f"{accession}: duplicate event links conflict on SEC document metadata")
        issuer_cik = link.get("issuerCikCandidate")
        if not isinstance(issuer_cik, str) or not _HELPERS.CIK.fullmatch(issuer_cik):
            raise ValueError(f"{accession}: event link lacks issuer-context CIK")
        candidate["archiveCiks"].append(str(int(issuer_cik)))
        candidate["links"].append({"eventId": link.get("eventId"), "sourceRowHash": link.get("sourceRowHash"),
                                    "issuerCikCandidate": issuer_cik, "eventDateCandidate": link.get("eventDateCandidate"),
                                    "statutoryEffectiveDateCandidate": link.get("statutoryEffectiveDateCandidate"),
                                    "eventDateOffsetDays": link.get("eventDateOffsetDays"),
                                    "accessionMatchesQueueSource": link.get("accessionMatchesQueueSource")})
    candidates = []
    for accession, row in sorted(grouped.items()):
        row["archiveCiks"] = order_archive_ciks(row["archiveCiks"], row["accessionPrefixCik"])
        row["links"] = sorted(row["links"], key=lambda item: item["eventId"])
        candidates.append(row)
    if len(candidates) != report.get("counts", {}).get("uniqueMatchedForm25Accessions") or len(candidates) > MAX_CANDIDATES:
        raise ValueError("Form 25 candidate count is incomplete or above the hard cap")
    return report, report_raw, candidates


def _retry_after(error: urllib.error.HTTPError, attempt: int) -> float:
    value = error.headers.get("Retry-After") if error.headers else None
    if value:
        try:
            delay = max(0.0, float(value))
        except ValueError:
            try:
                moment = email.utils.parsedate_to_datetime(value)
                if moment.tzinfo is None:
                    moment = moment.replace(tzinfo=timezone.utc)
                delay = max(0.0, (moment - datetime.now(timezone.utc)).total_seconds())
            except (TypeError, ValueError, OverflowError):
                delay = RETRY_BACKOFF[min(attempt - 1, len(RETRY_BACKOFF) - 1)]
        if delay > 300:
            raise RuntimeError("SEC Retry-After exceeds the bounded 300-second wait") from error
        return max(delay, RETRY_BACKOFF[min(attempt - 1, len(RETRY_BACKOFF) - 1)])
    return RETRY_BACKOFF[min(attempt - 1, len(RETRY_BACKOFF) - 1)]


def capture_form25_documents(report_path: Path = REPORT_PATH, output_root: Path = OUTPUT_ROOT,
                             user_agent: str = "", opener: Callable = urllib.request.urlopen,
                             pause: Callable = time.sleep) -> dict:
    user_agent = validate_user_agent(user_agent)
    report, report_raw, candidates = load_pinned_candidates(report_path)
    output_root = Path(os.path.abspath(output_root))
    local_root = Path(os.path.abspath(".local-data"))
    if not output_root.is_relative_to(local_root) or output_root == local_root:
        raise ValueError("capture output root must be under .local-data")
    if output_root.is_symlink():
        raise ValueError(f"symlink capture output root rejected: {output_root}")
    for path in [local_root, *output_root.parents]:
        if path == Path(path.anchor):
            continue
        if path.exists() and (path.is_symlink() or not path.is_dir()):
            raise ValueError(f"unsafe capture path component: {path}")
    if output_root.exists() and (not output_root.is_dir() or stat.S_IMODE(output_root.stat().st_mode) & 0o077):
        raise ValueError("capture output root must be a private directory")
    created = utc_now()
    seed = {"reportSha256": sha256(report_raw), "accessions": [row["accession"] for row in candidates], "capturedAt": created}
    capture_id = f"{created.replace(':', '').replace('-', '').replace('.', '')}-{hashlib.sha256(json.dumps(seed, sort_keys=True).encode()).hexdigest()[:16]}"
    output_root.mkdir(parents=True, exist_ok=True, mode=0o700)
    if stat.S_IMODE(output_root.stat().st_mode) & 0o077:
        raise ValueError("capture output root must be private")
    destination = output_root / capture_id
    if destination.exists() or destination.is_symlink():
        raise FileExistsError(f"immutable capture already exists: {destination}")
    stage = Path(tempfile.mkdtemp(prefix=f".{capture_id}.tmp-", dir=output_root))
    os.chmod(stage, 0o700)
    records = []
    requests = 0
    http_requests = 0
    total_bytes = 0
    last_request_at: float | None = None

    def fetch(url: str, accession: str, attempts_left: int) -> tuple[bytes | None, str, str, int, int]:
        nonlocal last_request_at, http_requests
        for attempt in range(1, attempts_left + 1):
            if last_request_at is not None:
                pause(max(0.0, MIN_REQUEST_INTERVAL - (time.monotonic() - last_request_at)))
            retrieved_at = utc_now()
            try:
                payload, final_url = request_bytes(url, user_agent, opener,
                    max_bytes=min(MAX_RESPONSE_BYTES, MAX_CAPTURE_BYTES - total_bytes))
                last_request_at = time.monotonic()
                http_requests += 1
                return payload, final_url, retrieved_at, 200, attempt
            except urllib.error.HTTPError as error:
                final_url = getattr(error, "filename", url) or url
                if not same_official_resource(final_url, url):
                    raise RuntimeError(f"{accession}: SEC HTTP error redirected away from official source") from error
                last_request_at = time.monotonic()
                http_requests += 1
                if error.code == 404:
                    return None, final_url, retrieved_at, 404, attempt
                if error.code not in RETRYABLE or attempt == attempts_left:
                    return None, final_url, retrieved_at, error.code, attempt
                pause(_retry_after(error, attempt))
            except (TimeoutError, ConnectionError, OSError) as error:
                last_request_at = time.monotonic()
                http_requests += 1
                if attempt == attempts_left:
                    return None, url, retrieved_at, 0, attempt
                pause(RETRY_BACKOFF[min(attempt - 1, len(RETRY_BACKOFF) - 1)])
        return None, url, utc_now(), 0, attempts_left

    try:
        for candidate in candidates:
            accession = candidate["accession"]
            requests += 1
            attempts_by_archive = []
            raw: bytes | None = None
            for archive_cik in candidate["archiveCiks"]:
                if sum(item["attempts"] for item in attempts_by_archive) >= MAX_ATTEMPTS_PER_ACCESSION:
                    break
                if total_bytes >= MAX_CAPTURE_BYTES:
                    raise RuntimeError("aggregate SEC capture byte limit reached")
                url = f"{archive_base(accession, archive_cik)}/{accession}.txt"
                left = MAX_ATTEMPTS_PER_ACCESSION - sum(item["attempts"] for item in attempts_by_archive)
                payload, final_url, retrieved_at, status_code, attempts = fetch(url, accession, left)
                attempt = {"archiveCik": archive_cik, "requestedUrl": url, "finalUrl": final_url,
                           "retrievedAt": retrieved_at, "statusCode": status_code, "attempts": attempts}
                attempts_by_archive.append(attempt)
                if status_code == 200 and payload is not None:
                    raw = payload
                    total_bytes += len(raw)
                    break
                if status_code not in (0, 404):
                    break
            header = None
            matches = []
            match_method = None
            if raw is None:
                status = "complete_submission_unavailable"
            else:
                header = validate_complete_submission_accession(raw, accession)
                matches = matching_primary_documents(raw, candidate["form"])
                status, match_method = derive_primary_document_match(header, matches, candidate["form"], candidate["primaryDocument"])
            record = {
                **candidate,
                "completeSubmission": {
                    "file": "complete-submission.txt" if raw is not None else None,
                    "bytes": len(raw) if raw is not None else None,
                    "sha256": sha256(raw) if raw is not None else None,
                    "archiveAttempts": attempts_by_archive,
                },
                "submissionHeader": header,
                "primaryDocumentMatches": matches,
                "primaryDocumentMatchMethod": match_method,
                "status": status,
                "primaryDocumentBodyReviewed": False,
                "eventVerified": False,
                "trainingEligible": False,
            }
            if raw is not None:
                folder = stage / "filings" / accession.replace("-", "")
                folder.mkdir(parents=True, mode=0o700)
                file_path = folder / "complete-submission.txt"
                with file_path.open("xb") as stream:
                    stream.write(raw)
                os.chmod(file_path, 0o600)
            records.append(record)
        manifest = {
            "schemaVersion": "sec-form25-complete-submission-capture-v1",
            "status": "SEC_FORM25_COMPLETE_SUBMISSIONS_CAPTURED_DISCOVERY_ONLY",
            "captureId": capture_id,
            "capturedAt": created,
            "sourceReport": {"path": str(Path(report_path).absolute()), "sha256": sha256(report_raw),
                             "manifestSha256": REPORT_MANIFEST_SHA256},
            "applicationName": user_agent.split("(", 1)[0].strip(),
            "contactStored": False,
            "requestPolicy": {"maxRequestsPerSecond": 2, "candidateCount": requests,
                              "httpRequestCount": http_requests, "maxAttemptsPerAccession": MAX_ATTEMPTS_PER_ACCESSION},
            "resourcePolicy": {"maxBytesPerResponse": MAX_RESPONSE_BYTES,
                               "maxBytesTotal": MAX_CAPTURE_BYTES, "capturedBytes": total_bytes},
            "scope": "SEC Form 25 primary-document metadata capture only; no primary body review, security-class adjudication, payout inference, model score, or training labels.",
            "eventVerified": False,
            "trainingEligible": False,
            "candidateCount": len(candidates),
            "records": records,
        }
        manifest_path = stage / "manifest.json"
        manifest_raw = (json.dumps(manifest, sort_keys=True, indent=2) + "\n").encode()
        with manifest_path.open("xb") as stream:
            stream.write(manifest_raw)
        os.chmod(manifest_path, 0o600)
        os.rename(stage, destination)
        return {
            "status": manifest["status"], "captureId": capture_id, "destination": str(destination),
            "candidateCount": len(candidates), "capturedSubmissions": sum(row["completeSubmission"]["bytes"] is not None for row in records),
            "matchedPrimaryDocumentMetadata": sum(row["status"] == "candidate_primary_document_matched" for row in records),
            "unresolved": sum(row["status"] != "candidate_primary_document_matched" for row in records),
            "requestCount": requests, "httpRequestCount": http_requests, "capturedBytes": total_bytes,
            "manifestSha256": sha256(manifest_raw),
        }
    except BaseException:
        shutil.rmtree(stage, ignore_errors=True)
        raise


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", type=Path, default=REPORT_PATH)
    parser.add_argument("--output-root", type=Path, default=OUTPUT_ROOT)
    args = parser.parse_args()
    try:
        result = capture_form25_documents(args.report, args.output_root, os.environ.get("SEC_USER_AGENT", ""))
    except (OSError, ValueError, RuntimeError, urllib.error.URLError, json.JSONDecodeError) as error:
        print(f"CAPTURE_BLOCKED: {error}", file=__import__("sys").stderr)
        return 2
    print(json.dumps(result, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
