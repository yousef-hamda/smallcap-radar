#!/usr/bin/env python3
"""Capture primary SEC filing documents referenced by terminal-outcome review cases.

This is an immutable evidence capture only. It does not adjudicate delistings,
extract payouts, or make events eligible for model training.
"""
from __future__ import annotations

import argparse
import csv
import hashlib
import importlib.util
import json
import os
import re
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

_UA_SPEC = importlib.util.spec_from_file_location("sec_fsds_downloader", Path(__file__).with_name("download-sec-fsds.py"))
if _UA_SPEC is None or _UA_SPEC.loader is None:
    raise RuntimeError("Could not load SEC User-Agent validator")
_UA_MODULE = importlib.util.module_from_spec(_UA_SPEC)
_UA_SPEC.loader.exec_module(_UA_MODULE)
validate_user_agent = _UA_MODULE.validate_user_agent

BUCKETS = {"liquidation", "compliance_failure", "unknown", "bankrupt"}
ACCESSION = re.compile(r"^\d{10}-\d{2}-\d{6}$")
CIK = re.compile(r"^\d{1,10}$")
FORM = re.compile(r"^[A-Z0-9-]{1,20}$", re.IGNORECASE)
MAX_ACCESSIONS = 100
MIN_REQUEST_INTERVAL_SECONDS = 0.5
MAX_RESPONSE_BYTES = 256 * 1024 * 1024
SEC_HOSTS = {"www.sec.gov", "sec.gov"}


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def iso_utc() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def is_within(parent: Path, child: Path) -> bool:
    try:
        child.relative_to(parent)
        return True
    except ValueError:
        return False


def reject_symlink_path(path: Path, allow_missing: bool = False) -> None:
    absolute = Path(os.path.abspath(path))
    cursor = Path(absolute.anchor)
    for part in absolute.parts[1:]:
        cursor /= part
        try:
            info = cursor.lstat()
        except FileNotFoundError:
            if allow_missing:
                return
            raise
        if stat.S_ISLNK(info.st_mode):
            raise ValueError(f"symlink path rejected: {cursor}")
        if cursor != absolute and not stat.S_ISDIR(info.st_mode):
            raise ValueError(f"non-directory path component rejected: {cursor}")


def read_review_queue(snapshot_dir: Path) -> tuple[dict, bytes, list[dict[str, str]]]:
    snapshot_dir = Path(os.path.abspath(snapshot_dir))
    reject_symlink_path(snapshot_dir)
    manifest_path = snapshot_dir / "manifest.json"
    queue_path = snapshot_dir / "review-queue.csv"
    for item in (manifest_path, queue_path):
        reject_symlink_path(item)
        if item.is_symlink() or not item.is_file():
            raise ValueError(f"required snapshot file is absent or not a regular file: {item.name}")
    manifest_bytes = manifest_path.read_bytes()
    manifest = json.loads(manifest_bytes)
    queue_bytes = queue_path.read_bytes()
    if manifest.get("schemaVersion") != 1 or manifest.get("snapshotId") != snapshot_dir.name:
        raise ValueError("review snapshot identity does not match its directory")
    if manifest.get("queueSha256") != digest(queue_bytes) or manifest.get("queueSizeBytes") != len(queue_bytes):
        raise ValueError("review queue bytes do not match the frozen snapshot manifest")
    if manifest.get("policy", "").find("never considered verified") < 0:
        raise ValueError("review snapshot is missing its non-adjudication policy")
    output_pins = manifest.get("outputSnapshot", [])
    output_pin = next((row for row in output_pins if row.get("path") == "delistings.csv"), None)
    if output_pin is None:
        raise ValueError("review snapshot does not pin delistings.csv")
    expected_output_paths = set()
    output_bytes = None
    for pin in output_pins:
        relative = Path(pin.get("path", ""))
        if relative.is_absolute() or ".." in relative.parts or "\\" in str(pin.get("path", "")):
            raise ValueError("review snapshot contains an unsafe output path")
        output_path = snapshot_dir / relative
        reject_symlink_path(output_path)
        if output_path.is_symlink() or not output_path.is_file():
            raise ValueError(f"frozen output is missing or not a regular file: {relative}")
        payload = output_path.read_bytes()
        if len(payload) != pin.get("sizeBytes") or digest(payload) != pin.get("sha256"):
            raise ValueError(f"frozen output does not match its manifest pin: {relative}")
        expected_output_paths.add(relative.as_posix())
        if relative.as_posix() == "delistings.csv":
            output_bytes = payload
    if output_bytes is None:
        raise ValueError("frozen delistings.csv is absent")

    local_root = Path(".local-data").resolve(strict=True)
    reference_root = local_root / "references" / "delist-detection"
    for pin in manifest.get("sourceInputs", []):
        relative = Path(pin.get("path", ""))
        if relative.is_absolute() or ".." in relative.parts or "\\" in str(pin.get("path", "")):
            raise ValueError("review snapshot contains an unsafe source-input path")
        source_path = reference_root / relative
        reject_symlink_path(source_path)
        if source_path.is_symlink() or not source_path.is_file():
            raise ValueError(f"pinned reference source input is missing or unsafe: {relative}")
        source_bytes = source_path.read_bytes()
        if len(source_bytes) != pin.get("sizeBytes") or digest(source_bytes) != pin.get("sha256"):
            raise ValueError(f"pinned reference source input has changed: {relative}")

    utility_pin = manifest.get("utility", {})
    utility_relative = Path(utility_pin.get("path", ""))
    repo_root = Path(__file__).resolve().parents[1]
    if utility_relative.is_absolute() or ".." in utility_relative.parts:
        raise ValueError("review snapshot contains an unsafe utility source path")
    utility_path = repo_root / utility_relative
    reject_symlink_path(utility_path)
    if utility_path.is_symlink() or not utility_path.is_file():
        raise ValueError("pinned queue utility source is missing or unsafe")
    utility_bytes = utility_path.read_bytes()
    if len(utility_bytes) != utility_pin.get("sizeBytes") or digest(utility_bytes) != utility_pin.get("sha256"):
        raise ValueError("pinned queue utility source has changed")

    rows = list(csv.DictReader(queue_bytes.decode("utf-8-sig").splitlines(keepends=True)))
    if not rows:
        raise ValueError("frozen review queue is empty")
    headers = set(rows[0])
    required = {"eventId", "sourceRowHash", "sec_id", "delist_date", "ticker", "cik", "bucket", "delist_filing_form", "delist_filing_accession", "eventVerified", "trainingEligible"}
    if not required.issubset(headers):
        raise ValueError("review queue lacks required source and safety columns")
    if any(row.get("eventVerified") != "false" or row.get("trainingEligible") != "false" for row in rows):
        raise ValueError("SEC evidence capture requires an explicitly unverified, training-ineligible queue")
    if manifest.get("queueRows") != len(rows):
        raise ValueError("review queue row count does not match its frozen manifest")
    if not expected_output_paths.issubset({p.relative_to(snapshot_dir).as_posix() for p in snapshot_dir.rglob("*") if p.is_file() and p != queue_path and p != manifest_path}):
        raise ValueError("review snapshot is missing pinned output artifacts")
    return manifest, queue_bytes, rows


def accession_candidates(rows: list[dict[str, str]]) -> tuple[list[dict[str, str]], list[dict[str, str]]]:
    by_accession: dict[str, dict[str, str]] = {}
    excluded: list[dict[str, str]] = []
    for row in rows:
        if (row.get("bucket") or "").lower() not in BUCKETS:
            continue
        accession = (row.get("delist_filing_accession") or "").strip()
        cik = (row.get("cik") or "").strip()
        form = (row.get("delist_filing_form") or "").strip()
        if not ACCESSION.fullmatch(accession) or not CIK.fullmatch(cik) or not FORM.fullmatch(form):
            missing = [name for name, value, pattern in (("accession", accession, ACCESSION), ("cik", cik, CIK), ("form", form, FORM)) if not pattern.fullmatch(value)]
            excluded.append({"eventId": row.get("eventId", ""), "sourceRowHash": row.get("sourceRowHash", ""),
                             "sec_id": row.get("sec_id", ""), "ticker": row.get("ticker", ""),
                             "bucket": row.get("bucket", ""), "reason": "invalid_or_missing_" + "+".join(missing)})
            continue
        if not re.fullmatch(r"[a-f0-9]{64}", row.get("sourceRowHash", "")) or not re.fullmatch(r"[a-f0-9]{64}", row.get("eventId", "")):
            raise ValueError("review queue contains malformed event/hash identifiers")
        record = {
            "eventId": row["eventId"], "sourceRowHash": row["sourceRowHash"],
            "sec_id": row["sec_id"], "delist_date": row["delist_date"],
            "ticker": row["ticker"], "cik": str(int(cik)), "bucket": row["bucket"],
            "form": form.upper(), "accession": accession,
        }
        existing = by_accession.get(accession)
        if existing is None:
            record["sourceCases"] = [{"eventId": row["eventId"], "sourceRowHash": row["sourceRowHash"],
                                      "sec_id": row["sec_id"], "ticker": row["ticker"], "delist_date": row["delist_date"]}]
            by_accession[accession] = record
        else:
            if (existing["form"], existing["cik"]) != (record["form"], record["cik"]):
                raise ValueError(f"one accession is attached to inconsistent CIK/form rows: {accession}")
            existing["sourceCases"].append({"eventId": row["eventId"], "sourceRowHash": row["sourceRowHash"],
                                             "sec_id": row["sec_id"], "ticker": row["ticker"], "delist_date": row["delist_date"]})
    selected = sorted(by_accession.values(), key=lambda row: (row["delist_date"], row["accession"]))
    if len(selected) > MAX_ACCESSIONS:
        raise ValueError(f"bounded terminal review scope exceeds {MAX_ACCESSIONS} unique accessions: {len(selected)}")
    return selected, excluded


def archive_base(accession: str, archive_cik: str | None = None) -> str:
    if not ACCESSION.fullmatch(accession):
        raise ValueError("invalid SEC accession number")
    accession_cik = str(int(archive_cik)) if archive_cik is not None and CIK.fullmatch(str(archive_cik)) else str(int(accession.split("-", 1)[0]))
    if archive_cik is not None and not CIK.fullmatch(str(archive_cik)):
        raise ValueError("invalid SEC archive CIK")
    compact = accession.replace("-", "")
    return f"https://www.sec.gov/Archives/edgar/data/{accession_cik}/{compact}"


def same_official_resource(final_url: str, requested_url: str) -> bool:
    final = urllib.parse.urlparse(final_url)
    requested = urllib.parse.urlparse(requested_url)
    return (final.scheme == requested.scheme == "https" and final.hostname in SEC_HOSTS
            and requested.hostname in SEC_HOSTS and final.path == requested.path
            and not final.query and not final.fragment and not final.username and not final.password)


def _normalize_form(value: str) -> str:
    return value.strip().upper()


def parse_complete_submission_header(submission: bytes) -> dict[str, str]:
    text = submission.decode("latin-1")
    header_text = text.split("<DOCUMENT>", 1)[0]
    patterns = {
        "secDocumentAccession": r"(?im)^\s*<SEC-DOCUMENT>\s*(\d{10}-\d{2}-\d{6})\.txt(?:\s*:.*)?\s*$",
        "accessionNumber": r"(?im)^\s*ACCESSION NUMBER:\s*(\d{10}-\d{2}-\d{6})\s*$",
        # SEC form names such as "SC 14D9/A" and "SC TO-I" contain spaces.
        "conformedSubmissionType": r"(?im)^\s*CONFORMED SUBMISSION TYPE:\s*([A-Z0-9 /-]{1,30})\s*$",
    }
    result = {}
    for key, pattern in patterns.items():
        matches = re.findall(pattern, header_text)
        if len(matches) != 1:
            raise ValueError(f"complete-submission header must contain exactly one {key}")
        result[key] = matches[0].strip()
    return result


def validate_complete_submission_accession(submission: bytes, accession: str) -> dict[str, str]:
    header = parse_complete_submission_header(submission)
    if header["secDocumentAccession"] != accession or header["accessionNumber"] != accession:
        raise ValueError("complete-submission header accession does not match requested accession")
    return header


def validate_complete_submission_header(submission: bytes, accession: str, form: str) -> dict[str, str]:
    header = validate_complete_submission_accession(submission, accession)
    if _normalize_form(header["conformedSubmissionType"]) != _normalize_form(form):
        raise ValueError("complete-submission header form does not match requested form")
    return header


def parse_complete_submission_documents(submission: bytes) -> list[dict[str, str]]:
    """Parse SGML DOCUMENT metadata, without interpreting body contents."""
    text = submission.decode("latin-1")
    starts = len(re.findall(r"(?im)^\s*<DOCUMENT>\s*$", text))
    blocks = list(re.finditer(r"(?ims)^\s*<DOCUMENT>\s*$(.*?)(?=^\s*</DOCUMENT>\s*$)", text))
    if starts != len(blocks):
        raise ValueError(f"incomplete SGML DOCUMENT blocks: starts={starts}, complete={len(blocks)}")
    parsed = []
    for match in blocks:
        block = match.group(1)
        values = {}
        for tag in ("TYPE", "SEQUENCE", "FILENAME", "DESCRIPTION"):
            found = re.search(rf"(?im)^\s*<{tag}>\s*([^\r\n<]*)", block)
            values[tag.lower()] = found.group(1).strip() if found else ""
        parsed.append({
            "type": values["type"],
            "sequence": values["sequence"],
            "filename": values["filename"],
            "description": values["description"],
        })
    return parsed


def matching_primary_documents(submission: bytes, form: str) -> list[dict[str, str]]:
    normalized_form = _normalize_form(form)
    return [row for row in parse_complete_submission_documents(submission)
            if _normalize_form(row["type"]) == normalized_form]


def request_bytes(url: str, user_agent: str, opener: Callable, timeout: int = 60,
                  max_bytes: int = MAX_RESPONSE_BYTES) -> tuple[bytes, str]:
    if isinstance(max_bytes, bool) or not isinstance(max_bytes, int) or max_bytes < 1:
        raise ValueError("max_bytes must be a positive integer")
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme != "https" or parsed.hostname not in SEC_HOSTS or parsed.username or parsed.password:
        raise ValueError("only official SEC HTTPS archive URLs are allowed")
    request = urllib.request.Request(url, headers={
        "User-Agent": validate_user_agent(user_agent),
        "Accept-Encoding": "identity",
        "Accept": "text/plain, application/octet-stream, */*",
    })
    with opener(request, timeout=timeout) as response:
        status = getattr(response, "status", 200)
        if status != 200:
            raise OSError(f"SEC returned HTTP {status}")
        final_url = response.geturl() if hasattr(response, "geturl") else url
        if not same_official_resource(final_url, url):
            raise ValueError("SEC request redirected away from the requested official HTTPS resource")
        headers = getattr(response, "headers", {})
        encoding = str(headers.get("Content-Encoding", "identity")).strip().lower()
        if encoding not in {"", "identity"}:
            raise ValueError(f"unexpected SEC content encoding {encoding}; refusing a non-raw capture")
        content_length = headers.get("Content-Length")
        if content_length is not None:
            try:
                declared_length = int(content_length)
            except (TypeError, ValueError) as error:
                raise ValueError("SEC Content-Length is invalid") from error
            if declared_length < 0:
                raise ValueError("SEC Content-Length is negative")
            if declared_length > max_bytes:
                raise ValueError(f"SEC response exceeds the {max_bytes}-byte capture limit")
        chunks = []
        total_bytes = 0
        while True:
            chunk = response.read(min(1024 * 1024, max_bytes + 1 - total_bytes))
            if not chunk:
                break
            chunks.append(chunk)
            total_bytes += len(chunk)
            if total_bytes > max_bytes:
                raise ValueError(f"SEC response exceeds the {max_bytes}-byte capture limit")
        data = b"".join(chunks)
        if not data:
            raise ValueError("SEC returned an empty response")
        return data, final_url


def capture_terminal_filings(snapshot_dir: Path, output_root: Path, user_agent: str,
                             opener: Callable = urllib.request.urlopen,
                             pause: Callable = time.sleep) -> dict:
    user_agent = validate_user_agent(user_agent)
    snapshot_dir = Path(os.path.abspath(snapshot_dir))
    if not snapshot_dir.is_dir():
        raise ValueError("frozen review snapshot directory does not exist")
    reference_manifest, queue_bytes, queue_rows = read_review_queue(snapshot_dir)
    candidates, excluded_cases = accession_candidates(queue_rows)
    if not candidates:
        raise ValueError("no eligible SEC accession candidates in the frozen terminal review queue")

    local_root = Path(".local-data").resolve(strict=True)
    output_root = Path(os.path.abspath(output_root))
    if not is_within(local_root, output_root) or output_root == local_root:
        raise ValueError("capture output must be a child of .local-data")
    reject_symlink_path(output_root, allow_missing=True)
    if output_root.exists() and not output_root.is_dir():
        raise ValueError("capture output root must be a directory")

    created = iso_utc()
    capture_seed = {
        "sourceSnapshotId": reference_manifest["snapshotId"],
        "queueSha256": digest(queue_bytes),
        "accessions": [{key: row[key] for key in ("cik", "accession", "form", "bucket")} for row in candidates],
        "createdAt": created,
    }
    capture_id = f"{created.replace(':', '').replace('-', '').replace('.', '')}-{digest(json.dumps(capture_seed, sort_keys=True).encode())[:16]}"
    destination = output_root / capture_id
    if destination.exists():
        raise FileExistsError(f"refusing to overwrite existing SEC capture: {destination}")
    output_root.mkdir(parents=True, exist_ok=True, mode=0o700)
    if stat.S_IMODE(output_root.stat().st_mode) & 0o077:
        raise ValueError("capture output root must be private (mode 0700)")
    stage = Path(tempfile.mkdtemp(prefix=f".{capture_id}.tmp-", dir=output_root))
    os.chmod(stage, 0o700)
    records = []
    requests = 0
    last_request_at: float | None = None

    def get(url: str, accession: str) -> tuple[bytes | None, str, str, int]:
        nonlocal last_request_at, requests
        if last_request_at is not None:
            pause(max(0.0, MIN_REQUEST_INTERVAL_SECONDS - (time.monotonic() - last_request_at)))
        started = iso_utc()
        try:
            payload, final_url = request_bytes(url, user_agent, opener)
        except urllib.error.HTTPError as error:
            final_url = getattr(error, "filename", url) or url
            if not same_official_resource(final_url, url):
                raise RuntimeError(f"{accession}: SEC error response redirected away from {url} to {final_url}") from error
            last_request_at = time.monotonic()
            requests += 1
            if error.code == 404:
                return None, final_url, started, 404
            raise RuntimeError(f"{accession}: HTTP {error.code} requesting {url}") from error
        except Exception as error:
            raise RuntimeError(f"{accession}: failed requesting {url}: {error}") from error
        last_request_at = time.monotonic()
        requests += 1
        return payload, final_url, started, 200

    try:
        for row in candidates:
            base = archive_base(row["accession"])
            # EDGAR archive directories use the compact accession, but the
            # complete-submission filename preserves the accession dashes.
            complete_url = f"{base}/{row['accession']}.txt"
            submission_bytes, final_url, retrieved_at, response_status = get(complete_url, row["accession"])
            try:
                header = validate_complete_submission_header(submission_bytes, row["accession"], row["form"]) if submission_bytes is not None else None
                matches = matching_primary_documents(submission_bytes, row["form"]) if submission_bytes is not None else []
            except Exception as error:
                raise RuntimeError(f"{row['accession']}: SEC complete-submission header/body validation failed at {complete_url}: {error}") from error
            record = {
                **row,
                "archiveCik": str(int(row["accession"].split("-", 1)[0])),
                "completeSubmission": {"requestedUrl": complete_url, "finalUrl": final_url,
                          "retrievedAt": retrieved_at, "statusCode": response_status,
                          "bytes": len(submission_bytes) if submission_bytes is not None else None,
                          "sha256": digest(submission_bytes) if submission_bytes is not None else None,
                          "file": "complete-submission.txt" if submission_bytes is not None else None},
                "submissionHeader": header,
                "primaryDocumentMatches": matches,
            }
            if response_status == 404:
                record["status"] = "complete_submission_unavailable"
                record["eventVerified"] = False
                record["trainingEligible"] = False
                records.append(record)
                continue
            folder = stage / "filings" / f"{row['accession'].replace('-', '')}"
            folder.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
            folder.mkdir(parents=True, mode=0o700)
            submission_path = folder / "complete-submission.txt"
            with submission_path.open("xb") as output:
                output.write(submission_bytes)
            os.chmod(submission_path, 0o600)
            if not matches:
                record["status"] = "primary_document_not_found"
            elif len(matches) > 1:
                record["status"] = "primary_document_ambiguous"
            elif not matches[0]["filename"]:
                record["status"] = "primary_document_metadata_incomplete"
            else:
                record["status"] = "primary_document_type_matched"
            record["eventVerified"] = False
            record["trainingEligible"] = False
            records.append(record)

        manifest = {
            "schemaVersion": 1,
            "status": "SEC_TERMINAL_COMPLETE_SUBMISSION_CAPTURE_COMPLETE",
            "captureId": capture_id,
            "capturedAt": created,
            "sourceReviewSnapshot": {
                "snapshotId": reference_manifest["snapshotId"],
                "path": str(snapshot_dir),
                "queueSha256": digest(queue_bytes),
                "queueBytes": len(queue_bytes),
            },
            "applicationName": user_agent.split("(", 1)[0].strip(),
            "requestPolicy": {"maxRequestsPerSecond": 2, "requestCount": requests, "contactStored": False},
            "scope": "Complete-submission byte capture and SGML document metadata matching only. It does not verify exit events, interpret deal terms, establish proceeds, or authorize training.",
            "scopeNotes": ["Candidates come only from terminal-risk review rows in the pinned queue.",
                           "SEC Form 25/25-NSE notices describe exchange delisting status and do not generally establish merger consideration, liquidation distributions, or shareholder proceeds.",
                           "The complete submission is retained as a quarantined raw file; only exact TYPE matches with a FILENAME are counted as document metadata matches.",
                           "A unique SGML TYPE/FILENAME match locates a document in the captured complete submission but does not establish its terms or payout."],
            "formCounts": {form: sum(row["form"] == form for row in candidates) for form in sorted({row["form"] for row in candidates})},
            "trainingEligible": False,
            "eventVerified": False,
            "candidateCount": len(candidates),
            "eligibleQueueRowCount": sum((row.get("bucket") or "").lower() in BUCKETS for row in queue_rows),
            "excludedCases": excluded_cases,
            "records": records,
        }
        manifest_path = stage / "manifest.json"
        with manifest_path.open("xb") as output:
            output.write((json.dumps(manifest, indent=2, sort_keys=True) + "\n").encode())
        os.chmod(manifest_path, 0o600)
        os.rename(stage, destination)
        return {"status": manifest["status"], "captureId": capture_id, "destination": str(destination),
                "candidates": len(candidates), "captured": sum(row["completeSubmission"]["statusCode"] == 200 for row in records),
                "matchedPrimaryDocumentMetadata": sum(row["status"] == "primary_document_type_matched" for row in records),
                "unresolved": sum(row["status"] != "primary_document_type_matched" for row in records) + len(excluded_cases),
                "excludedCases": len(excluded_cases),
                "requestCount": requests, "manifestSha256": digest((destination / "manifest.json").read_bytes())}
    except BaseException:
        shutil.rmtree(stage, ignore_errors=True)
        raise


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--review-snapshot", required=True, type=Path, help="Hash-addressed frozen delisting review snapshot directory")
    parser.add_argument("--output-root", required=True, type=Path, help="Private output directory below .local-data")
    args = parser.parse_args()
    try:
        result = capture_terminal_filings(args.review_snapshot, args.output_root, os.environ.get("SEC_USER_AGENT", ""))
    except (OSError, ValueError, urllib.error.URLError, json.JSONDecodeError) as error:
        parser.error(str(error))
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
