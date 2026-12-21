#!/usr/bin/env python3
"""Capture SEC complete-submission text for an allowlisted payout-discovery report.

This quarantines source bytes for later human review; it does not infer payouts
or emit labels, scores, or investment advice.
"""
from __future__ import annotations

import argparse
import email.utils
import http.client
import hashlib
import importlib.util
import json
import os
import shutil
import stat
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable

_SEC_CAPTURE_SPEC = importlib.util.spec_from_file_location("sec_terminal_filing_capture", Path(__file__).with_name("capture-sec-terminal-filings.py"))
if _SEC_CAPTURE_SPEC is None or _SEC_CAPTURE_SPEC.loader is None:
    raise RuntimeError("Could not load shared SEC request and SGML validators")
_SEC_CAPTURE = importlib.util.module_from_spec(_SEC_CAPTURE_SPEC)
_SEC_CAPTURE_SPEC.loader.exec_module(_SEC_CAPTURE)

validate_user_agent = _SEC_CAPTURE.validate_user_agent
archive_base = _SEC_CAPTURE.archive_base
request_bytes = _SEC_CAPTURE.request_bytes
same_official_resource = _SEC_CAPTURE.same_official_resource
parse_complete_submission_header = _SEC_CAPTURE.parse_complete_submission_header
normalize_form = _SEC_CAPTURE._normalize_form
validate_complete_submission_header = _SEC_CAPTURE.validate_complete_submission_header
validate_complete_submission_accession = _SEC_CAPTURE.validate_complete_submission_accession
matching_primary_documents = _SEC_CAPTURE.matching_primary_documents
reject_symlink_path = _SEC_CAPTURE.reject_symlink_path

LOCAL_ROOT = Path(".local-data").resolve()
REPORT_ROOT = LOCAL_ROOT / "research" / "sec-terminal-payout-candidates"
DEFAULT_REPORT = REPORT_ROOT / "c7638788728f9cee8d27af840d7c9279f40207fe73c85ed0bdf3e132a4642d0b.json"
DEFAULT_OUTPUT_ROOT = LOCAL_ROOT / "research" / "sec-terminal-candidate-filing-captures"
EXPECTED_REPORT_SHA256 = "c7638788728f9cee8d27af840d7c9279f40207fe73c85ed0bdf3e132a4642d0b"
MAX_ACCESSIONS = 200
MAX_RESPONSE_BYTES = 256 * 1024 * 1024
MAX_CAPTURE_BYTES = 1024 * 1024 * 1024
MIN_REQUEST_INTERVAL_SECONDS = 0.5
MAX_TRANSIENT_ATTEMPTS = 4
RETRYABLE_HTTP_STATUSES = {429, 500, 502, 503, 504}
RETRY_BACKOFF_SECONDS = (2.0, 5.0, 15.0)
ALLOWED_8K_FORMS = {"8-K", "8-K/A"}
ALLOWED_8K_ITEMS = {"1.01", "1.03", "2.01", "2.04"}
ALLOWED_OTHER_FORMS = {"DEFM14A", "DEFM14A/A", "PREM14A", "S-4", "S-4/A"}
SUPPLEMENTAL_30D_FORMS = {"425", "SC TO-I", "SC TO-I/A", "SC 13E3/A", "SC 14D9/A", "DEFA14A"}
BASE_CAPTURE_ID = "20261028T033832225Z-2e3116da258402e2"
BASE_CAPTURE_MANIFEST_SHA256 = "0f2335e3016e3bfeff76da3a2810b4f7b1b066cfc566799bde91d3833bb39ce9"


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def now_utc() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def parse_json_bytes(data: bytes, label: str) -> dict:
    try:
        value = json.loads(data)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ValueError(f"{label} is not valid UTF-8 JSON") from error
    if not isinstance(value, dict):
        raise ValueError(f"{label} must be a JSON object")
    return value


def _safe_report_path(report_path: Path) -> Path:
    path = Path(os.path.abspath(report_path))
    reject_symlink_path(path)
    if path.parent != REPORT_ROOT or path.suffix != ".json":
        raise ValueError("candidate report must be a regular JSON file in the pinned report directory")
    if path.is_symlink() or not path.is_file():
        raise ValueError("candidate report is absent or not a regular file")
    return path


def _select_rule(row: dict, selection_profile: str = "priority-30d") -> bool:
    form = row.get("form")
    day_offset = row.get("dayOffsetFromDelistDate")
    if isinstance(day_offset, bool) or not isinstance(day_offset, int) or abs(day_offset) > 30:
        return False
    if selection_profile == "supplemental-30d":
        return form in SUPPLEMENTAL_30D_FORMS
    if selection_profile != "priority-30d":
        raise ValueError(f"unsupported SEC filing selection profile: {selection_profile}")
    if form in ALLOWED_8K_FORMS:
        items = {item.strip() for item in str(row.get("items") or "").split(",") if item.strip()}
        return bool(items & ALLOWED_8K_ITEMS)
    return form in ALLOWED_OTHER_FORMS


def _source_link(case: dict, filing: dict) -> dict:
    return {
        "eventId": case.get("eventId"), "sourceRowHash": case.get("sourceRowHash"),
        "sec_id": case.get("sec_id"), "ticker": case.get("ticker"),
        "issuerCik": case.get("issuerCik"), "bucket": case.get("bucket"),
        "delistDate": case.get("delistDate"),
        "sourceDelistingAccession": case.get("sourceDelistingAccession"),
        "sourceDelistingFilingDate": case.get("sourceDelistingFilingDate"),
        "sourceDelistingForm": case.get("sourceDelistingForm"),
        "candidateForm": filing.get("form"), "candidateItems": filing.get("items"),
        "candidateFilingDate": filing.get("filingDate"),
        "candidateAcceptanceDateTime": filing.get("acceptanceDateTime"),
        "candidateReportDate": filing.get("reportDate"),
        "dayOffsetFromDelistDate": filing.get("dayOffsetFromDelistDate"),
        "primaryDocument": filing.get("primaryDocument"),
        "candidateSourceResponse": filing.get("sourceResponse"),
    }


def select_report_candidates(report: dict, selection_profile: str = "priority-30d",
                             excluded_accessions: set[str] | None = None) -> tuple[list[dict], int]:
    if report.get("schemaVersion") != 1 or report.get("status") != "SEC_TERMINAL_PAYOUT_CANDIDATE_DISCOVERY_ONLY":
        raise ValueError("candidate report status/schema is not the pinned discovery-only format")
    if report.get("eventVerified") is not False or report.get("trainingEligible") is not False:
        raise ValueError("candidate report must remain explicitly unverified and training-ineligible")
    if report.get("candidatePolicy", {}).get("noPayoutInference") is not True:
        raise ValueError("candidate report does not declare no payout inference")
    if report.get("primaryDocumentAvailableLocally") is not False:
        raise ValueError("candidate report must describe accession metadata only")
    cases = report.get("caseRecords")
    if not isinstance(cases, list):
        raise ValueError("candidate report lacks caseRecords")

    by_accession: dict[str, dict] = {}
    selected_links = 0
    for case in cases:
        if not isinstance(case, dict):
            raise ValueError("candidate report contains a malformed case record")
        if case.get("eventVerified") is not False or case.get("trainingEligible") is not False:
            raise ValueError("candidate report case is not marked discovery-only")
        filings = case.get("candidateFilings")
        if not isinstance(filings, list):
            raise ValueError("candidate report case lacks candidateFilings")
        for filing in filings:
            if not isinstance(filing, dict) or not _select_rule(filing, selection_profile):
                continue
            accession = filing.get("accession")
            form = filing.get("form")
            filename = filing.get("primaryDocument")
            if not isinstance(accession, str) or not _SEC_CAPTURE.ACCESSION.fullmatch(accession):
                raise ValueError("selected filing has an invalid SEC accession")
            if not isinstance(filename, str) or not filename or "/" in filename or "\\" in filename or filename in {".", ".."}:
                raise ValueError(f"{accession}: selected filing lacks a safe primaryDocument filename")
            if excluded_accessions and accession in excluded_accessions:
                continue
            if filing.get("eventVerified") is not False or filing.get("trainingEligible") is not False:
                raise ValueError(f"{accession}: candidate row is not discovery-only")
            if filing.get("primaryDocumentAvailableLocally") is not False:
                raise ValueError(f"{accession}: report unexpectedly claims local primary-document bytes")
            if case.get("eventId") is None or case.get("sourceRowHash") is None:
                raise ValueError(f"{accession}: source event link is incomplete")
            source_cik = case.get("issuerCik")
            if isinstance(source_cik, bool) or not _SEC_CAPTURE.CIK.fullmatch(str(source_cik or "")):
                raise ValueError(f"{accession}: source event link lacks a valid issuer CIK for SEC archive resolution")
            archive_cik = str(int(source_cik))
            selected_links += 1
            candidate = by_accession.get(accession)
            if candidate is None:
                by_accession[accession] = {
                    "accession": accession, "form": form,
                    "primaryDocument": filename, "candidateItems": filing.get("items"),
                    "archiveCiks": [archive_cik],
                    "sourceEventLinks": [_source_link(case, filing)],
                }
            else:
                if (candidate["form"], candidate["primaryDocument"]) != (form, filename):
                    raise ValueError(f"{accession}: duplicate accession has conflicting form or primaryDocument metadata")
                candidate["archiveCiks"] = sorted(set(candidate["archiveCiks"] + [archive_cik]), key=lambda value: (len(value), value))
                candidate["sourceEventLinks"].append(_source_link(case, filing))
    candidates = [by_accession[key] for key in sorted(by_accession)]
    if len(candidates) > MAX_ACCESSIONS:
        raise ValueError(f"candidate accessions exceed the hard cap of {MAX_ACCESSIONS}: {len(candidates)}")
    return candidates, selected_links


def load_base_capture_accessions() -> set[str]:
    base_dir = DEFAULT_OUTPUT_ROOT / BASE_CAPTURE_ID
    manifest_path = base_dir / "manifest.json"
    if base_dir.is_symlink() or manifest_path.is_symlink() or not manifest_path.is_file():
        raise ValueError("pinned priority SEC capture is absent or unsafe")
    if stat.S_IMODE(base_dir.stat().st_mode) & 0o077 or stat.S_IMODE(manifest_path.stat().st_mode) & 0o077:
        raise ValueError("pinned priority SEC capture must remain private")
    manifest_bytes = manifest_path.read_bytes()
    if sha256(manifest_bytes) != BASE_CAPTURE_MANIFEST_SHA256:
        raise ValueError("pinned priority SEC capture manifest hash changed")
    manifest = parse_json_bytes(manifest_bytes, "pinned priority SEC capture manifest")
    if (manifest.get("captureId") != BASE_CAPTURE_ID
            or manifest.get("status") != "SEC_PAYOUT_CANDIDATE_SUBMISSIONS_CAPTURED_DISCOVERY_ONLY"
            or manifest.get("report", {}).get("sha256") != EXPECTED_REPORT_SHA256
            or manifest.get("candidateCount") != 96):
        raise ValueError("pinned priority SEC capture identity/count does not match its reviewed baseline")
    records = manifest.get("records")
    if not isinstance(records, list) or len(records) != 96:
        raise ValueError("pinned priority SEC capture records are incomplete")
    accessions = {row.get("accession") for row in records if isinstance(row, dict)}
    if len(accessions) != 96 or any(not isinstance(value, str) or not _SEC_CAPTURE.ACCESSION.fullmatch(value) for value in accessions):
        raise ValueError("pinned priority SEC capture accession inventory is invalid")
    return accessions


def read_candidate_report(report_path: Path = DEFAULT_REPORT,
                          expected_sha256: str = EXPECTED_REPORT_SHA256,
                          selection_profile: str = "priority-30d") -> tuple[dict, bytes, list[dict], int]:
    path = _safe_report_path(report_path)
    raw = path.read_bytes()
    actual_sha = sha256(raw)
    if actual_sha != expected_sha256 or path.stem != actual_sha:
        raise ValueError(f"candidate report hash/path mismatch: expected {expected_sha256}, got {actual_sha} at {path}")
    report = parse_json_bytes(raw, "candidate report")
    excluded_accessions = load_base_capture_accessions() if selection_profile == "supplemental-30d" else None
    candidates, selected_links = select_report_candidates(report, selection_profile, excluded_accessions)
    if path.stem != EXPECTED_REPORT_SHA256 and expected_sha256 == EXPECTED_REPORT_SHA256:
        raise ValueError("candidate report is not the explicitly authorized payout-candidate report")
    return report, raw, candidates, selected_links


def capture_candidate_filings(report_path: Path, output_root: Path, user_agent: str,
                              opener: Callable = urllib.request.urlopen,
                              pause: Callable = time.sleep,
                              expected_report_sha256: str = EXPECTED_REPORT_SHA256,
                              selection_profile: str = "priority-30d") -> dict:
    user_agent = validate_user_agent(user_agent)
    report, report_bytes, candidates, link_count = read_candidate_report(report_path, expected_report_sha256, selection_profile)
    excluded_accessions = load_base_capture_accessions() if selection_profile == "supplemental-30d" else set()
    output_root = Path(os.path.abspath(output_root))
    if not output_root.is_relative_to(LOCAL_ROOT) or output_root == LOCAL_ROOT:
        raise ValueError("capture output root must be a child of .local-data")
    reject_symlink_path(output_root, allow_missing=True)
    if output_root.exists() and (not output_root.is_dir() or stat.S_IMODE(output_root.stat().st_mode) & 0o077):
        raise ValueError("capture output root must be a private directory (mode 0700)")
    created = now_utc()
    seed = {"reportSha256": sha256(report_bytes), "accessions": [row["accession"] for row in candidates], "createdAt": created}
    capture_id = f"{created.replace(':', '').replace('-', '').replace('.', '')}-{sha256(json.dumps(seed, sort_keys=True).encode())[:16]}"
    destination = output_root / capture_id
    if destination.exists():
        raise FileExistsError(f"refusing to overwrite existing immutable candidate capture: {destination}")
    output_root.mkdir(parents=True, exist_ok=True, mode=0o700)
    if stat.S_IMODE(output_root.stat().st_mode) & 0o077:
        raise ValueError("capture output root must be private (mode 0700)")
    stage = Path(tempfile.mkdtemp(prefix=f".{capture_id}.tmp-", dir=output_root))
    os.chmod(stage, 0o700)
    records = []
    requests = 0
    http_requests = 0
    captured_response_bytes = 0
    last_request_at: float | None = None

    def get(url: str, accession: str, max_attempts: int) -> tuple[bytes | None, str, str, int, int]:
        nonlocal last_request_at, http_requests
        if isinstance(max_attempts, bool) or not isinstance(max_attempts, int) or not 1 <= max_attempts <= MAX_TRANSIENT_ATTEMPTS:
            raise ValueError(f"{accession}: invalid remaining SEC attempt budget")
        for attempt in range(1, max_attempts + 1):
            if last_request_at is not None:
                pause(max(0.0, MIN_REQUEST_INTERVAL_SECONDS - (time.monotonic() - last_request_at)))
            started = now_utc()
            try:
                remaining_capture_bytes = MAX_CAPTURE_BYTES - captured_response_bytes
                if remaining_capture_bytes < 1:
                    raise RuntimeError(f"{accession}: aggregate SEC capture byte limit reached")
                payload, final_url = request_bytes(
                    url, user_agent, opener,
                    max_bytes=min(MAX_RESPONSE_BYTES, remaining_capture_bytes),
                )
            except urllib.error.HTTPError as error:
                final_url = getattr(error, "filename", url) or url
                if not same_official_resource(final_url, url):
                    raise RuntimeError(f"{accession}: SEC error response redirected away from {url} to {final_url}") from error
                last_request_at = time.monotonic()
                http_requests += 1
                if error.code == 404:
                    return None, final_url, started, 404, attempt
                if error.code not in RETRYABLE_HTTP_STATUSES or attempt == max_attempts:
                    raise RuntimeError(f"{accession}: HTTP {error.code} after {attempt} attempt(s) requesting {url}") from error
                retry_after = error.headers.get("Retry-After") if error.headers else None
                retry_delay = RETRY_BACKOFF_SECONDS[min(attempt - 1, len(RETRY_BACKOFF_SECONDS) - 1)]
                if retry_after:
                    try:
                        server_delay = max(0.0, float(retry_after))
                    except ValueError:
                        try:
                            retry_at = email.utils.parsedate_to_datetime(retry_after)
                            if retry_at.tzinfo is None:
                                retry_at = retry_at.replace(tzinfo=timezone.utc)
                            server_delay = max(0.0, (retry_at - datetime.now(timezone.utc)).total_seconds())
                        except (TypeError, ValueError, OverflowError):
                            server_delay = None
                    if server_delay is not None:
                        if server_delay > 300:
                            raise RuntimeError(f"{accession}: SEC Retry-After exceeds the bounded 300-second wait policy") from error
                        retry_delay = max(retry_delay, server_delay)
                pause(retry_delay)
                continue
            except (http.client.HTTPException, TimeoutError, ConnectionError, urllib.error.URLError, OSError) as error:
                last_request_at = time.monotonic()
                http_requests += 1
                if attempt == max_attempts:
                    raise RuntimeError(f"{accession}: transport failure after {attempt} attempt(s) requesting {url}: {error}") from error
                pause(RETRY_BACKOFF_SECONDS[min(attempt - 1, len(RETRY_BACKOFF_SECONDS) - 1)])
                continue
            except Exception as error:
                raise RuntimeError(f"{accession}: failed requesting {url}: {error}") from error
            last_request_at = time.monotonic()
            http_requests += 1
            return payload, final_url, started, 200, attempt
        raise AssertionError("unreachable retry loop")

    try:
        for candidate in candidates:
            accession = candidate["accession"]
            requests += 1
            archive_attempts = []
            raw = None
            for archive_cik in candidate["archiveCiks"]:
                url = f"{archive_base(accession, archive_cik)}/{accession}.txt"
                remaining_attempts = MAX_TRANSIENT_ATTEMPTS - sum(item["attempts"] for item in archive_attempts)
                if remaining_attempts < 1:
                    raise RuntimeError(f"{accession}: exhausted the {MAX_TRANSIENT_ATTEMPTS}-request accession budget across issuer archive paths")
                payload, final_url, retrieved_at, status_code, attempts = get(url, accession, remaining_attempts)
                archive_attempts.append({"archiveCik": archive_cik, "requestedUrl": url, "finalUrl": final_url,
                    "retrievedAt": retrieved_at, "statusCode": status_code, "attempts": attempts})
                if status_code == 200:
                    raw = payload
                    captured_response_bytes += len(payload)
                    break
            if not archive_attempts:
                raise ValueError(f"{accession}: no source issuer CIK available for archive resolution")
            final_attempt = archive_attempts[-1]
            url = final_attempt["requestedUrl"]
            final_url = final_attempt["finalUrl"]
            retrieved_at = final_attempt["retrievedAt"]
            status_code = final_attempt["statusCode"]
            attempts = sum(item["attempts"] for item in archive_attempts)
            header = None
            matches = []
            status = "complete_submission_unavailable"
            if raw is not None:
                try:
                    header = validate_complete_submission_accession(raw, accession)
                    matches = matching_primary_documents(raw, candidate["form"])
                except Exception as error:
                    raise RuntimeError(f"{accession}: complete submission failed accession/SGML validation at {url}: {error}") from error
                if normalize_form(header["conformedSubmissionType"]) != normalize_form(candidate["form"]):
                    status = "submission_form_mismatch"
                elif not matches:
                    status = "primary_document_not_found"
                elif len(matches) > 1:
                    status = "primary_document_ambiguous"
                elif not matches[0]["filename"]:
                    status = "primary_document_metadata_incomplete"
                elif matches[0]["filename"] != candidate["primaryDocument"]:
                    status = "primary_document_filename_mismatch"
                else:
                    status = "candidate_primary_document_matched"
            record = {
                **candidate,
                "completeSubmission": {"requestedUrl": url, "finalUrl": final_url, "retrievedAt": retrieved_at,
                    "statusCode": status_code, "bytes": len(raw) if raw is not None else None,
                    "sha256": sha256(raw) if raw is not None else None,
                    "file": "complete-submission.txt" if raw is not None else None,
                    "attempts": attempts, "archiveAttempts": archive_attempts},
                "submissionHeader": header,
                "primaryDocumentMatches": matches,
                "status": status,
                "eventVerified": False,
                "trainingEligible": False,
            }
            if raw is not None:
                folder = stage / "filings" / accession.replace("-", "")
                folder.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
                folder.mkdir(mode=0o700)
                file_path = folder / "complete-submission.txt"
                with file_path.open("xb") as stream:
                    stream.write(raw)
                os.chmod(file_path, 0o600)
            records.append(record)

        manifest = {
            "schemaVersion": 2,
            "status": "SEC_PAYOUT_CANDIDATE_SUBMISSIONS_CAPTURED_DISCOVERY_ONLY",
            "captureId": capture_id,
            "capturedAt": created,
            "report": {"path": str(Path(report_path).absolute()), "sha256": sha256(report_bytes), "sizeBytes": len(report_bytes)},
            "applicationName": user_agent.split("(", 1)[0].strip(),
            "requestPolicy": {"maxRequestsPerSecond": 2, "requestCount": requests,
                "httpRequestCount": http_requests, "contactStored": False,
                "retryPolicy": {"maxAttemptsPerAccession": MAX_TRANSIENT_ATTEMPTS,
                    "retryableHttpStatuses": sorted(RETRYABLE_HTTP_STATUSES)}},
            "selectionProfile": selection_profile,
            "selectionPolicy": {"dayOffsetAbsMax": 30, "8KForms": sorted(ALLOWED_8K_FORMS),
                "8KItemsAny": sorted(ALLOWED_8K_ITEMS), "otherForms": sorted(ALLOWED_OTHER_FORMS),
                "supplementalForms": sorted(SUPPLEMENTAL_30D_FORMS),
                "archiveCikSource": "pinned-source-event-issuerCik",
                "selectedEventAccessionLinks": link_count, "selectedUniqueAccessions": len(candidates),
                "excludedPriorCapture": ({"captureId": BASE_CAPTURE_ID,
                    "manifestSha256": BASE_CAPTURE_MANIFEST_SHA256,
                    "uniqueAccessions": len(excluded_accessions)}
                    if selection_profile == "supplemental-30d" else None)},
            "scope": "Discovery-only filing byte capture; no payout inference, event verification, training label, model score, or investment recommendation.",
            "eventVerified": False,
            "trainingEligible": False,
            "candidateCount": len(candidates),
            "resourcePolicy": {"maxBytesPerResponse": MAX_RESPONSE_BYTES,
                "maxBytesTotal": MAX_CAPTURE_BYTES,
                "capturedResponseBytes": captured_response_bytes},
            "records": records,
        }
        manifest_path = stage / "manifest.json"
        with manifest_path.open("xb") as stream:
            stream.write((json.dumps(manifest, indent=2, sort_keys=True) + "\n").encode())
        os.chmod(manifest_path, 0o600)
        os.rename(stage, destination)
        return {"status": manifest["status"], "captureId": capture_id, "destination": str(destination),
            "candidateCount": len(candidates), "eventAccessionLinks": link_count,
            "capturedCompleteSubmissions": sum(row["completeSubmission"]["statusCode"] == 200 for row in records),
            "matchedPrimaryDocumentMetadata": sum(row["status"] == "candidate_primary_document_matched" for row in records),
            "unresolved": sum(row["status"] != "candidate_primary_document_matched" for row in records),
            "requestCount": requests, "httpRequestCount": http_requests,
            "manifestSha256": sha256((destination / "manifest.json").read_bytes())}
    except BaseException:
        shutil.rmtree(stage, ignore_errors=True)
        raise


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", type=Path, default=DEFAULT_REPORT)
    parser.add_argument("--output-root", type=Path, default=DEFAULT_OUTPUT_ROOT)
    parser.add_argument("--selection-profile", choices=("priority-30d", "supplemental-30d"), default="priority-30d")
    args = parser.parse_args()
    try:
        result = capture_candidate_filings(args.report, args.output_root, os.environ.get("SEC_USER_AGENT", ""),
            selection_profile=args.selection_profile)
    except (OSError, ValueError, RuntimeError, urllib.error.URLError, json.JSONDecodeError) as error:
        parser.error(str(error))
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
