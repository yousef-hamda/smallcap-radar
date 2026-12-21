"""Build and audit SEC Form 25 effective-date cross-check candidates.

The output cross-checks an existing delisting research queue against Form 25
metadata from the SEC Submissions bulk archive. It is discovery evidence only:
CIK agreement and the statutory date arithmetic do not establish a particular
share class, actual last trading date, consideration, proceeds, or a return.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import stat
import tempfile
from datetime import date, timedelta, datetime, timezone
from pathlib import Path
from typing import Any

QUEUE_PATH = Path(".local-data/research/sec-terminal-payout-candidates/c7638788728f9cee8d27af840d7c9279f40207fe73c85ed0bdf3e132a4642d0b.json")
QUEUE_SHA256 = "c7638788728f9cee8d27af840d7c9279f40207fe73c85ed0bdf3e132a4642d0b"
INDEX_PATH = Path(".local-data/sec/listing-event-candidates-20261028-v4.jsonl")
INDEX_SHA256 = "52c377e18c5567393a00259bd1354c662a628912ab6aebbcad7b5ee146bdd0e4"
INDEX_MANIFEST_PATH = Path(str(INDEX_PATH) + ".manifest.json")
INDEX_MANIFEST_SHA256 = "3239ed39866da12667f1cc5a14583a3633396698a2407d3b4d0d993b3a35fb81"
OUTPUT_SCHEMA = "sec-form25-effective-date-candidate-report-v1"
FORM25_FORMS = {"25", "25/A", "25-NSE", "25-NSE/A"}
ACCESSION = re.compile(r"^\d{10}-\d{2}-\d{6}$")
CIK = re.compile(r"^\d{1,10}$")
SHA256 = re.compile(r"^[a-f0-9]{64}$")


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _json(path: Path, label: str) -> tuple[Any, bytes]:
    if path.is_symlink() or not path.is_file():
        raise ValueError(f"{label} is absent or not a regular file: {path}")
    raw = path.read_bytes()
    try:
        return json.loads(raw), raw
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ValueError(f"{label} is not valid JSON: {path}") from error


def _date(value: Any, label: str) -> date:
    if not isinstance(value, str):
        raise ValueError(f"{label} must be an ISO date")
    try:
        parsed = date.fromisoformat(value)
    except ValueError as error:
        raise ValueError(f"{label} must be a real ISO date") from error
    if parsed.isoformat() != value:
        raise ValueError(f"{label} must be a canonical ISO date")
    return parsed


def _cik(value: Any, label: str) -> str:
    if isinstance(value, bool) or not CIK.fullmatch(str(value or "")):
        raise ValueError(f"{label} must be a positive SEC CIK")
    normalized = str(int(value))
    if normalized == "0":
        raise ValueError(f"{label} must be a positive SEC CIK")
    return normalized


def _canonical_json(value: Any) -> bytes:
    return (json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")) + "\n").encode()


def load_pinned_inputs(queue_path: Path = QUEUE_PATH, index_path: Path = INDEX_PATH,
                       queue_sha256: str = QUEUE_SHA256, index_sha256: str = INDEX_SHA256,
                       index_manifest_path: Path = INDEX_MANIFEST_PATH,
                       index_manifest_sha256: str = INDEX_MANIFEST_SHA256) -> tuple[dict, list[dict], dict]:
    queue, queue_raw = _json(queue_path, "payout review queue")
    if sha256(queue_raw) != queue_sha256 or queue_path.stem != queue_sha256:
        raise ValueError("payout review queue hash/path does not match the pinned candidate report")
    if queue.get("status") != "SEC_TERMINAL_PAYOUT_CANDIDATE_DISCOVERY_ONLY" or queue.get("eventVerified") is not False or queue.get("trainingEligible") is not False:
        raise ValueError("payout review queue must remain discovery-only, unverified, and training-ineligible")
    if queue.get("primaryDocumentAvailableLocally") is not False or not isinstance(queue.get("caseRecords"), list):
        raise ValueError("payout review queue lacks the expected metadata-only case records")

    manifest, manifest_raw = _json(index_manifest_path, "SEC listing candidate manifest")
    if sha256(manifest_raw) != index_manifest_sha256:
        raise ValueError("SEC listing candidate manifest hash differs from its pinned value")
    expected_output = manifest.get("output", {})
    if (manifest.get("status") != "SEC_LISTING_EVENT_CANDIDATE_PANEL_BUILT"
            or manifest.get("semantics", {}).get("trainingEligible") is not False
            or expected_output.get("path") != str(index_path)
            or expected_output.get("sha256") != index_sha256
            or expected_output.get("count") != 67178):
        raise ValueError("SEC listing candidate manifest does not match the reviewed index")
    if index_path.is_symlink() or not index_path.is_file():
        raise ValueError("SEC listing candidate index is absent or unsafe")
    index_raw = index_path.read_bytes()
    if sha256(index_raw) != index_sha256:
        raise ValueError("SEC listing candidate index hash mismatch")
    candidates = []
    for number, line in enumerate(index_raw.splitlines(), 1):
        try:
            row = json.loads(line)
        except (UnicodeDecodeError, json.JSONDecodeError) as error:
            raise ValueError(f"SEC listing candidate row {number} is invalid JSON") from error
        if not isinstance(row, dict) or row.get("trainingEligible") is not False:
            raise ValueError(f"SEC listing candidate row {number} is malformed or lacks the fail-closed training flag")
        candidates.append(row)
    if len(candidates) != 67178:
        raise ValueError("SEC listing candidate row count differs from its pinned manifest")
    return queue, candidates, {
        "queue": {"path": str(queue_path), "sha256": queue_sha256},
        "candidateIndex": {"path": str(index_path), "sha256": index_sha256,
                           "manifestPath": str(index_manifest_path), "manifestSha256": index_manifest_sha256,
                           "rowCount": len(candidates)},
    }


def build_report(queue: dict, candidates: list[dict], sources: dict,
                 generated_at: str | None = None) -> dict:
    if not isinstance(queue.get("caseRecords"), list):
        raise ValueError("queue caseRecords must be an array")
    if generated_at is None:
        generated_at = datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
    if not isinstance(generated_at, str) or not generated_at.endswith("Z") or not isinstance(datetime.fromisoformat(generated_at.replace("Z", "+00:00")), datetime):
        raise ValueError("generated_at must be a UTC ISO timestamp")

    by_cik: dict[str, list[dict]] = {}
    seen_case_ids: set[str] = set()
    for case in queue["caseRecords"]:
        if not isinstance(case, dict):
            raise ValueError("queue contains a malformed case record")
        event_id, source_hash = case.get("eventId"), case.get("sourceRowHash")
        if not isinstance(event_id, str) or not SHA256.fullmatch(event_id) or event_id in seen_case_ids:
            raise ValueError("queue has a missing, malformed, or duplicate eventId")
        if not isinstance(source_hash, str) or not SHA256.fullmatch(source_hash):
            raise ValueError(f"{event_id}: sourceRowHash is invalid")
        seen_case_ids.add(event_id)
        cik_value = case.get("issuerCik")
        delist_value = case.get("delistDate")
        if cik_value is None or delist_value is None:
            continue
        cik = _cik(cik_value, f"{event_id}.issuerCik")
        delist_date = _date(delist_value, f"{event_id}.delistDate")
        by_cik.setdefault(cik, []).append({**case, "_normalizedCik": cik, "_delistDate": delist_date})

    links: dict[tuple[str, str], dict] = {}
    candidate_conflicts = []
    index_accessions: set[str] = set()
    form25_index_accessions: set[str] = set()
    exact_accession_source_matches: set[str] = set()
    for candidate in candidates:
        form = candidate.get("form")
        if form not in FORM25_FORMS:
            continue
        form25_index_accessions.add(candidate.get("accessionNumber"))
        accession = candidate.get("accessionNumber")
        filing_date_value = candidate.get("filingDate")
        if not isinstance(accession, str) or not ACCESSION.fullmatch(accession):
            raise ValueError("Form 25 candidate has an invalid accession")
        if not isinstance(candidate.get("accessionPrefixCik"), str) or _cik(candidate["accessionPrefixCik"], f"{accession}.accessionPrefixCik") != str(int(accession.split("-", 1)[0])):
            raise ValueError(f"{accession}: accessionPrefixCik disagrees with the accession prefix")
        if accession in index_accessions:
            raise ValueError(f"candidate index repeats Form 25 accession {accession}")
        index_accessions.add(accession)
        filing_date = _date(filing_date_value, f"{accession}.filingDate")
        effective_date = filing_date + timedelta(days=10)
        contexts = candidate.get("submissionContextCiks")
        if not isinstance(contexts, list) or not contexts:
            raise ValueError(f"{accession}: SEC submission context CIKs are missing")
        normalized_contexts = {_cik(value, f"{accession}.submissionContextCiks") for value in contexts}
        if candidate.get("assertsSecurityIdentity") is not False or candidate.get("assertsActualDelisting") is not False:
            raise ValueError(f"{accession}: candidate index makes a prohibited identity/delisting claim")
        for cik in normalized_contexts:
            for case in by_cik.get(cik, []):
                event_id = case["eventId"]
                if abs((case["_delistDate"] - effective_date).days) > 3:
                    continue
                source_accession = case.get("sourceDelistingAccession")
                if source_accession is not None and (not isinstance(source_accession, str) or not ACCESSION.fullmatch(source_accession)):
                    raise ValueError(f"{event_id}: sourceDelistingAccession is malformed")
                exact_source_match = source_accession == accession
                if exact_source_match:
                    exact_accession_source_matches.add(event_id)
                link = {
                    "eventId": event_id,
                    "sourceRowHash": case["sourceRowHash"],
                    "tickerCandidate": case.get("ticker"),
                    "securityIdCandidate": case.get("sec_id"),
                    "issuerCikCandidate": cik,
                    "eventDateCandidate": case["_delistDate"].isoformat(),
                    "eventDateSource": "pinned_delisting_review_queue",
                    "sourceDelistingAccession": source_accession,
                    "accessionMatchesQueueSource": exact_source_match,
                    "form": form,
                    "isAmendment": form.endswith("/A"),
                    "filingDate": filing_date.isoformat(),
                    "statutoryEffectiveDateCandidate": effective_date.isoformat(),
                    "eventDateOffsetDays": (case["_delistDate"] - effective_date).days,
                    "accessionNumber": accession,
                    "accessionPrefixCik": candidate.get("accessionPrefixCik"),
                    "submissionContextCiks": sorted(normalized_contexts, key=lambda value: (len(value), value)),
                    "primaryDocument": candidate.get("primaryDocument"),
                    "primaryDocumentUrl": candidate.get("primaryDocumentUrl"),
                    "candidateIndexId": candidate.get("candidateId"),
                    "linkBasis": ["exact_normalized_sec_submission_context_cik", "form25_filing_date_plus_10_calendar_days_within_3_days"],
                    "eventVerified": False,
                    "securityIdentityEstablished": False,
                    "actualLastTradingDateEstablished": False,
                    "terminalProceedsEstablished": False,
                    "trainingEligible": False,
                    "reviewStatus": "PRIMARY_DOCUMENT_CLASS_AND_EVENT_REVIEW_REQUIRED",
                }
                key = (event_id, accession)
                previous = links.get(key)
                if previous is not None and previous != link:
                    candidate_conflicts.append({"eventId": event_id, "accessionNumber": accession})
                links[key] = link
    if candidate_conflicts:
        raise ValueError("one or more case/accession links have inconsistent duplicate contexts")

    sorted_links = sorted(links.values(), key=lambda row: (row["eventId"], row["filingDate"], row["accessionNumber"]))
    by_event: dict[str, list[dict]] = {}
    by_accession: dict[str, set[str]] = {}
    for link in sorted_links:
        by_event.setdefault(link["eventId"], []).append(link)
        by_accession.setdefault(link["accessionNumber"], set()).add(link["eventId"])
    unmatched = sorted(seen_case_ids - set(by_event))
    return {
        "schemaVersion": OUTPUT_SCHEMA,
        "status": "SEC_FORM25_EFFECTIVE_DATE_CROSSCHECK_DISCOVERY_ONLY",
        "generatedAt": generated_at,
        "sourceHashes": sources,
        "method": {
            "formAllowlist": sorted(FORM25_FORMS),
            "effectiveDateRuleCalendarDays": 10,
            "toleranceDays": 3,
            "joinRequirements": ["exact normalized SEC submission context CIK equals queue issuer CIK", "queue date is within three days of Form 25 filing date plus ten calendar days"],
            "interpretation": "candidate cross-check only; Form 25 amendments are retained as separate effective-date candidates; SEC effective removal does not prove exact share class, final trading date, or shareholder proceeds",
        },
        "counts": {
            "queueCases": len(seen_case_ids),
            "queueCasesWithIssuerCikAndEventDate": sum(len(rows) for rows in by_cik.values()),
            "matchedQueueCases": len(by_event),
            "unmatchedQueueCases": len(unmatched),
            "form25AccessionsInCandidateIndex": len(form25_index_accessions),
            "uniqueMatchedForm25Accessions": len(by_accession),
            "caseAccessionLinks": len(sorted_links),
            "queueCasesWithExactSourceAccessionMatch": len(exact_accession_source_matches),
            "matchedByForm": {form: sum(link["form"] == form for link in sorted_links) for form in sorted(FORM25_FORMS)},
        },
        "unmatchedEventIds": unmatched,
        "links": sorted_links,
        "semantics": {
            "form25PrimaryDocumentsFetched": False,
            "classNameVerified": False,
            "exchangeVerified": False,
            "actualListingIntervalEstablished": False,
            "actualLastTradingDateEstablished": False,
            "terminalProceedsEstablished": False,
            "eventVerified": False,
            "trainingEligible": False,
        },
    }


def write_immutable_report(report: dict, output: Path) -> Path:
    output = Path(os.path.abspath(output))
    root = Path(os.path.abspath(".local-data"))
    if output == root or not output.is_relative_to(root) or output.suffix != ".json":
        raise ValueError("output must be a JSON file under .local-data")
    cursor = Path(output.anchor)
    for part in output.parts[1:]:
        cursor /= part
        if cursor.exists() or cursor.is_symlink():
            info = cursor.lstat()
            if stat.S_ISLNK(info.st_mode):
                raise ValueError(f"symlink path rejected: {cursor}")
            if cursor != output and not stat.S_ISDIR(info.st_mode):
                raise ValueError(f"non-directory path component rejected: {cursor}")
    if output.exists():
        raise FileExistsError(f"refusing to overwrite existing report: {output}")
    output.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    if stat.S_IMODE(output.parent.stat().st_mode) & 0o077:
        raise ValueError("output directory must be private")
    manifest_path = Path(str(output) + ".manifest.json")
    if manifest_path.exists() or manifest_path.is_symlink():
        raise FileExistsError(f"refusing to overwrite existing or symlink manifest: {manifest_path}")
    raw = _canonical_json(report)
    manifest = {
        "schemaVersion": "sec-form25-effective-date-candidate-manifest-v1",
        "status": report["status"],
        "output": {"path": str(output.relative_to(Path.cwd())), "sha256": sha256(raw), "bytes": len(raw)},
        "sourceHashes": report["sourceHashes"],
        "counts": report["counts"],
        "trainingEligible": False,
    }
    manifest_raw = _canonical_json(manifest)
    fd, temporary = tempfile.mkstemp(prefix=f".{output.name}.", suffix=".tmp", dir=output.parent)
    manifest_fd, manifest_temp = tempfile.mkstemp(prefix=f".{manifest_path.name}.", suffix=".tmp", dir=output.parent)
    report_published = False
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "wb") as stream:
            stream.write(raw)
            stream.flush()
            os.fsync(stream.fileno())
        os.fchmod(manifest_fd, 0o600)
        with os.fdopen(manifest_fd, "wb") as stream:
            stream.write(manifest_raw)
            stream.flush()
            os.fsync(stream.fileno())
        os.link(temporary, output)
        report_published = True
        os.link(manifest_temp, manifest_path)
    except Exception:
        if report_published:
            try:
                output.unlink()
            except OSError:
                pass
        for open_fd in (fd, manifest_fd):
            try:
                os.close(open_fd)
            except OSError:
                pass
        raise
    finally:
        for temporary_path in (temporary, manifest_temp):
            try:
                os.unlink(temporary_path)
            except FileNotFoundError:
                pass
    output.chmod(0o600)
    manifest_path.chmod(0o600)
    return output


def audit_report(report_path: Path, queue: dict, candidates: list[dict], sources: dict) -> dict:
    report_path = Path(os.path.abspath(report_path))
    local_root = Path(os.path.abspath(".local-data"))
    if not report_path.is_relative_to(local_root) or report_path == local_root:
        raise ValueError("Form 25 report must be under .local-data")
    cursor = Path(report_path.anchor)
    for part in report_path.parts[1:]:
        cursor /= part
        if cursor.exists() or cursor.is_symlink():
            info = cursor.lstat()
            if stat.S_ISLNK(info.st_mode):
                raise ValueError(f"symlink path rejected: {cursor}")
    report, raw = _json(report_path, "Form 25 candidate report")
    if (stat.S_IMODE(report_path.parent.stat().st_mode) & 0o077
            or stat.S_IMODE(report_path.stat().st_mode) & 0o077
            or report.get("schemaVersion") != OUTPUT_SCHEMA):
        raise ValueError("Form 25 report schema or path is invalid")
    if report.get("status") != "SEC_FORM25_EFFECTIVE_DATE_CROSSCHECK_DISCOVERY_ONLY":
        raise ValueError("Form 25 report status is not discovery-only")
    if report.get("sourceHashes") != sources:
        raise ValueError("Form 25 report source hashes differ from pinned sources")
    if report.get("semantics") != {
        "form25PrimaryDocumentsFetched": False, "classNameVerified": False, "exchangeVerified": False,
        "actualListingIntervalEstablished": False, "actualLastTradingDateEstablished": False,
        "terminalProceedsEstablished": False, "eventVerified": False, "trainingEligible": False,
    }:
        raise ValueError("Form 25 report contains a prohibited promotion/eligibility flag")
    links = report.get("links")
    if not isinstance(links, list) or any(
        not isinstance(link, dict) or link.get("eventVerified") is not False
        or link.get("securityIdentityEstablished") is not False
        or link.get("actualLastTradingDateEstablished") is not False
        or link.get("terminalProceedsEstablished") is not False
        or link.get("trainingEligible") is not False
        for link in links
    ):
        raise ValueError("Form 25 candidate link contains a prohibited promotion/eligibility flag")
    expected = build_report(queue, candidates, sources, report.get("generatedAt"))
    if report != expected:
        raise ValueError("Form 25 candidate report differs from deterministic source replay")
    manifest_path = Path(str(report_path) + ".manifest.json")
    manifest, manifest_raw = _json(manifest_path, "Form 25 candidate report manifest")
    if stat.S_IMODE(manifest_path.stat().st_mode) & 0o077:
        raise ValueError("Form 25 report manifest is not private")
    if (manifest.get("schemaVersion") != "sec-form25-effective-date-candidate-manifest-v1"
            or manifest.get("status") != report["status"]
            or manifest.get("output", {}).get("path") != str(report_path.relative_to(Path.cwd()))
            or manifest.get("output", {}).get("sha256") != sha256(raw)
            or manifest.get("output", {}).get("bytes") != len(raw)
            or manifest.get("sourceHashes") != sources
            or manifest.get("counts") != report["counts"]
            or manifest.get("trainingEligible") is not False):
        raise ValueError("Form 25 report manifest does not match report bytes or safe-status contract")
    return {
        "status": "SEC_FORM25_EFFECTIVE_DATE_CANDIDATE_REPLAY_AUDIT_PASSED",
        "reportSha256": sha256(raw),
        "manifestSha256": sha256(manifest_raw),
        "queueCases": report["counts"]["queueCases"],
        "matchedQueueCases": report["counts"]["matchedQueueCases"],
        "uniqueMatchedForm25Accessions": report["counts"]["uniqueMatchedForm25Accessions"],
        "caseAccessionLinks": report["counts"]["caseAccessionLinks"],
        "queueCasesWithExactSourceAccessionMatch": report["counts"]["queueCasesWithExactSourceAccessionMatch"],
        "eventVerified": False,
        "trainingEligible": False,
    }
