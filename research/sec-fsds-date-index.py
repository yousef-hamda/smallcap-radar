"""Hash-verified loader for SEC FSDS accession-level submission dates."""
from __future__ import annotations

import hashlib
import gzip
import importlib.util
import json
import re
import zipfile
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import urlparse

CORE_PATH = Path(__file__).with_name("sec-fsds-pit.py")
SPEC = importlib.util.spec_from_file_location("sec_fsds_pit_date_index_core", CORE_PATH)
if SPEC is None or SPEC.loader is None:
    raise RuntimeError("Unable to load SEC FSDS archive parsing rules")
CORE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(CORE)


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _parse_submission_rows(payload: dict) -> list[dict]:
    filings = payload.get("filings") if isinstance(payload, dict) else None
    recent = filings.get("recent") if isinstance(filings, dict) else None
    if not isinstance(recent, dict):
        recent = payload
    if not isinstance(recent, dict):
        raise ValueError("SEC Submissions raw capture is not a JSON object")
    arrays = {key: value for key, value in recent.items() if isinstance(value, list)}
    accessions = arrays.get("accessionNumber", [])
    if not isinstance(accessions, list):
        raise ValueError("SEC Submissions capture has no accessionNumber array")
    rows = []
    for key in ("filingDate", "acceptanceDateTime", "form"):
        if len(arrays.get(key, [])) != len(accessions):
            raise ValueError(f"SEC Submissions raw capture array length mismatch: {key}")
    for index, accession in enumerate(accessions):
        rows.append({"accessionNumber": accession, "filingDate": arrays["filingDate"][index],
                     "acceptanceDateTime": arrays["acceptanceDateTime"][index], "form": arrays["form"][index]})
    return rows


def _load_sec_submissions_fallback(index: dict[str, dict], fallback_manifest_path: Path) -> dict:
    fallback_manifest_path = fallback_manifest_path.resolve()
    manifest_hash_path = Path(str(fallback_manifest_path) + ".sha256")
    manifest = json.loads(fallback_manifest_path.read_text(encoding="utf-8"))
    if manifest.get("status") != "SEC_SUBMISSIONS_DATE_OVERLAY_CAPTURED":
        raise ValueError("SEC Submissions fallback is not a completed capture")
    if not manifest_hash_path.exists():
        raise ValueError("SEC Submissions fallback manifest has no SHA-256 sidecar")
    expected_hash = manifest_hash_path.read_text(encoding="ascii").split()[0]
    if sha256_file(fallback_manifest_path) != expected_hash:
        raise ValueError("SEC Submissions fallback manifest hash mismatch")
    capture_root = Path(manifest.get("captureRoot", "")).resolve()
    context_path = capture_root / "capture-context.json"
    context_hash_path = Path(str(context_path) + ".sha256")
    if not context_path.is_file() or not context_hash_path.is_file():
        raise ValueError("SEC Submissions capture has no hash-pinned capture context")
    context_hash = sha256_file(context_path)
    if context_hash != context_hash_path.read_text(encoding="ascii").split()[0]:
        raise ValueError("SEC Submissions capture context hash mismatch")
    context = json.loads(context_path.read_text(encoding="utf-8"))
    if context.get("status") != "SEC_SUBMISSIONS_CAPTURE_CONTEXT" or Path(context.get("captureRoot", "")).resolve() != capture_root:
        raise ValueError("SEC Submissions capture context does not match capture root")
    builder_hashes = context.get("builderHashes")
    if not isinstance(builder_hashes, dict) or not builder_hashes or any(not re.fullmatch(r"[0-9a-f]{64}", value) for value in builder_hashes.values()):
        raise ValueError("SEC Submissions capture context has invalid builder hashes")
    parsed_rows: dict[str, list[dict]] = {}
    raw_captures = manifest.get("rawResponses")
    if not isinstance(raw_captures, list):
        raise ValueError("SEC Submissions fallback has no raw response index")
    for item in raw_captures:
        url = item.get("url")
        parsed_url = urlparse(url or "")
        if parsed_url.scheme != "https" or parsed_url.netloc != "data.sec.gov" or not parsed_url.path.startswith("/submissions/CIK"):
            raise ValueError("SEC Submissions fallback contains an untrusted response URL")
        relative = Path(item.get("path", ""))
        if relative.is_absolute() or ".." in relative.parts:
            raise ValueError("SEC Submissions fallback contains an unsafe response path")
        raw_path = (capture_root / relative).resolve()
        if capture_root not in raw_path.parents:
            raise ValueError("SEC Submissions raw response escaped capture directory")
        raw = raw_path.read_bytes()
        if len(raw) != item.get("bytes") or hashlib.sha256(raw).hexdigest() != item.get("sha256"):
            raise ValueError(f"SEC Submissions raw response hash mismatch: {raw_path}")
        raw_meta_path = Path(str(raw_path) + ".meta.json")
        raw_meta = json.loads(raw_meta_path.read_text(encoding="utf-8"))
        if raw_meta.get("url") != url or raw_meta.get("bytes") != len(raw) or raw_meta.get("sha256") != item.get("sha256") or raw_meta.get("retrievedAt") != item.get("retrievedAt"):
            raise ValueError(f"SEC Submissions response metadata does not match capture manifest: {raw_meta_path}")
        try:
            retrieved_at = datetime.fromisoformat(str(raw_meta.get("retrievedAt")).replace("Z", "+00:00"))
        except ValueError as error:
            raise ValueError(f"Invalid SEC response retrieval timestamp: {raw_meta_path}") from error
        if retrieved_at.tzinfo is None:
            raise ValueError(f"SEC response retrieval timestamp has no timezone: {raw_meta_path}")
        try:
            response_encoding = str((item.get("response") or {}).get("contentEncoding", "identity")).lower()
            decoded = gzip.decompress(raw) if response_encoding == "gzip" else raw
            payload = json.loads(decoded.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as error:
            raise ValueError(f"Invalid SEC Submissions raw response JSON: {raw_path}") from error
        for row in _parse_submission_rows(payload):
            accession = row.get("accessionNumber")
            if isinstance(accession, str):
                parsed_rows.setdefault(accession, []).append(row)

    records = manifest.get("records")
    if not isinstance(records, list):
        raise ValueError("SEC Submissions fallback records must be a list")
    merged = 0
    for record in records:
        accession = record.get("accession")
        if not isinstance(accession, str) or not re.fullmatch(r"\d{10}-\d{2}-\d{6}", accession):
            raise ValueError("Malformed accession in SEC Submissions fallback")
        accession_cik = int(accession[:10])
        if record.get("secSubmittingCik") != accession_cik:
            raise ValueError(f"SEC submitting CIK does not match accession prefix: {accession}")
        if accession in index:
            raise ValueError(f"SEC Submissions fallback accession already exists in FSDS: {accession}")
        matches = parsed_rows.get(accession, [])
        signatures = {(row.get("filingDate"), row.get("acceptanceDateTime"), row.get("form")) for row in matches}
        if len(signatures) != 1:
            raise ValueError(f"SEC Submissions fallback raw evidence is missing or ambiguous for {accession}")
        filing_date, accepted_at, form = next(iter(signatures))
        if filing_date != record.get("secFiledDate") or accepted_at != record.get("secAcceptedAt") or form != record.get("secForm"):
            raise ValueError(f"SEC Submissions fallback record does not match raw SEC evidence: {accession}")
        try:
            accepted = datetime.fromisoformat(str(accepted_at).replace("Z", "+00:00"))
        except ValueError as error:
            raise ValueError(f"Malformed SEC acceptance timestamp in fallback: {accession}") from error
        if accepted.tzinfo is None or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", str(filing_date)):
            raise ValueError(f"Invalid SEC fallback dates for {accession}")
        accepted_date = accepted.astimezone(timezone.utc).date().isoformat()
        ciks = record.get("companyFactsCiks")
        company_dates = record.get("companyFactsFiledDates")
        if not isinstance(ciks, list) or not ciks or not isinstance(company_dates, list) or len(company_dates) != 1:
            raise ValueError(f"Invalid Company Facts accession lineage in fallback: {accession}")
        expected_bound = max(str(company_dates[0]), str(filing_date), accepted_date)
        if record.get("secAcceptedDate") != accepted_date or record.get("availabilityBoundDate") != expected_bound:
            raise ValueError(f"SEC Submissions fallback bound is inconsistent: {accession}")
        index[accession] = {
            "cik": accession_cik,
            "filedDate": filing_date,
            "acceptedAtSourceLocalUnknownZone": accepted_at,
            "acceptedAtSource": accepted_at,
            "acceptedDate": accepted_date,
            "availableAtConservativeUtc": (date.fromisoformat(expected_bound) + timedelta(days=1)).isoformat() + "T12:00:00Z",
            "source": "SEC Company Submissions API current metadata capture",
        }
        merged += 1
    return {
        "manifestPath": str(fallback_manifest_path),
        "manifestSha256": expected_hash,
        "captureRoot": str(capture_root),
        "captureContextSha256": context_hash,
        "rawResponseCount": len(raw_captures),
        "resolvedAccessionCount": merged,
        "unresolvedAccessionCount": manifest.get("unresolvedAccessionCount"),
        "source": "SEC Company Submissions API current metadata capture; not a contemporaneous vintage",
    }


def load_date_index(archives_dir: Path, manifest_path: Path,
                    sec_submissions_fallback: Path | None = None,
                    sec_submissions_audit: Path | None = None) -> tuple[dict[str, dict], dict]:
    """Load unique accession date metadata from all manifest-pinned SUB tables."""
    if sec_submissions_fallback is not None and sec_submissions_audit is None:
        raise ValueError("SEC Submissions fallback requires its independent replay-audit report")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if manifest.get("status") != "SEC_FSDS_PIT_FACTS_NORMALIZED_WITH_ORPHANS":
        raise ValueError("FSDS manifest is not a completed normalized SEC archive")
    coverage = manifest.get("coverage", {})
    if not coverage.get("completeWithinRange") or coverage.get("missingQuarters"):
        raise ValueError("FSDS source-quarter coverage is incomplete")
    quarters = manifest.get("inputQuarters", [])
    if len(quarters) != 71:
        raise ValueError(f"Expected 71 SEC FSDS quarters; got {len(quarters)}")

    index: dict[str, dict] = {}
    verified_quarters = []
    for quarter in quarters:
        path = archives_dir / quarter["file"]
        if path.stat().st_size != quarter.get("bytes") or sha256_file(path) != quarter.get("sha256"):
            raise ValueError(f"SEC FSDS quarter does not match manifest: {path}")
        verified_quarters.append({"file": quarter["file"], "bytes": quarter["bytes"], "sha256": quarter["sha256"]})
        with zipfile.ZipFile(path) as archive:
            members = CORE.archive_members(archive)
            submissions = CORE.read_submissions(archive, members["sub.txt"])
        for accession, row in submissions.items():
            if accession in index:
                raise ValueError(f"SEC FSDS accession appears in multiple quarters: {accession}")
            accepted = row["acceptedAtSourceLocalUnknownZone"]
            index[accession] = {
                "cik": row["cik"],
                "filedDate": row["filedDate"],
                "acceptedAtSourceLocalUnknownZone": accepted,
                "acceptedAtSource": accepted,
                "acceptedDate": accepted[:10],
                "availableAtConservativeUtc": row["availableAtConservativeUtc"],
                "source": "SEC FSDS quarterly SUB table",
            }
    metadata = {
        "archivesDirectory": str(archives_dir.resolve()),
        "manifestPath": str(manifest_path.resolve()),
        "manifestSha256": sha256_file(manifest_path),
        "quarterCount": len(verified_quarters),
        "quarters": verified_quarters,
    }
    if sec_submissions_fallback is not None:
        metadata["secSubmissionsFallback"] = _load_sec_submissions_fallback(index, sec_submissions_fallback)
        audit_path = sec_submissions_audit.resolve()
        audit = json.loads(audit_path.read_text(encoding="utf-8"))
        audit_manifest_path = Path(str(audit_path) + ".manifest.json")
        audit_manifest = json.loads(audit_manifest_path.read_text(encoding="utf-8"))
        audit_output = audit_manifest.get("output", {})
        if (audit.get("status") != "SEC_SUBMISSIONS_DATE_CAPTURE_REPLAY_PASSED"
                or audit_manifest.get("status") != audit.get("status")
                or audit_output.get("path") != str(audit_path)
                or audit_output.get("bytes") != audit_path.stat().st_size
                or sha256_file(audit_path) != audit_output.get("sha256")):
            raise ValueError("SEC Submissions replay-audit report is incomplete or hash-invalid")
        if (Path(audit.get("captureManifest", {}).get("path", "")).resolve() != sec_submissions_fallback.resolve()
                or audit.get("captureManifest", {}).get("sha256") != sha256_file(sec_submissions_fallback)
                or audit.get("resolvedAccessionCount") != metadata["secSubmissionsFallback"]["resolvedAccessionCount"]
                or audit.get("unresolvedAccessionCount") != metadata["secSubmissionsFallback"]["unresolvedAccessionCount"]
                or audit.get("trainingEligible") is not False):
            raise ValueError("SEC Submissions replay audit does not qualify this exact fallback capture")
        metadata["secSubmissionsFallback"]["replayAudit"] = {
            "path": str(audit_path),
            "sha256": audit_output["sha256"],
            "status": audit["status"],
        }
    return index, metadata
