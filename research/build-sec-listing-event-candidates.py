#!/usr/bin/env python3
"""Build a non-authoritative candidate ledger from the SEC Submissions bulk ZIP.

This indexes filing metadata only. Form 8-A and Form 25 filings do not, by
themselves, establish a security's actual listing interval, identity, last trade,
or shareholder proceeds. No price joins or training labels are produced.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
import zipfile
from collections import Counter
from datetime import date
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath

CIK_MEMBER = re.compile(r"^(CIK(?P<cik>\d{10})(?:-submissions-(?P<part>\d{3}))?)\.json$", re.IGNORECASE)
ACCESSION = re.compile(r"^\d{10}-\d{2}-\d{6}$")
DATE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
REGISTRATION_FORMS = {"8-A", "8-A/A", "8-A12B", "8-A12B/A", "8-A12G", "8-A12G/A"}
DELISTING_FORMS = {"25", "25/A", "25-NSE", "25-NSE/A"}
EXTRACTOR_VERSION = "sec-listing-event-candidates-v3"


def sha256_bytes(value: bytes) -> str:
    return hashlib.sha256(value).hexdigest()


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def valid_iso_date(value: object) -> bool:
    if not isinstance(value, str) or not DATE.fullmatch(value):
        return False
    try:
        return date.fromisoformat(value).isoformat() == value
    except ValueError:
        return False


def safe_member(name: str) -> bool:
    path = PurePosixPath(name)
    return not path.is_absolute() and ".." not in path.parts and "\\" not in name


def filing_arrays(payload: dict, filename: str) -> tuple[dict, str]:
    filings = payload.get("filings")
    if isinstance(filings, dict) and isinstance(filings.get("recent"), dict):
        data = filings["recent"]
        data_location = "filings.recent"
    elif isinstance(filings, dict):
        # Some full submission records expose their column arrays directly.
        data = filings
        data_location = "filings"
    else:
        data = payload
        data_location = "root"
    required = ("form", "accessionNumber", "filingDate")
    lengths = {}
    for name in required:
        value = data.get(name)
        if not isinstance(value, list):
            raise ValueError(f"{filename}: required {data_location}.{name} array is missing")
        lengths[name] = len(value)
    expected = lengths["form"]
    for name, length in lengths.items():
        if length != expected:
            raise ValueError(f"{filename}: {data_location} column arrays have different lengths")
    for name in ("acceptanceDateTime", "reportDate", "primaryDocument", "primaryDocDescription"):
        value = data.get(name)
        if value is not None:
            if not isinstance(value, list) or len(value) != expected:
                raise ValueError(f"{filename}: optional {data_location}.{name} array has an invalid shape")
    return data, data_location


def canonical_record(
    *,
    filer_cik: str,
    payload: dict,
    form: str,
    accession: str,
    filing_date: str,
    acceptance: object,
    report_date: object,
    primary_document: object,
    primary_description: object,
    archive_sha256: str,
    source_member: str,
    member_sha256: str,
    source_row: int,
) -> dict:
    accession_prefix_cik = accession.split("-", 1)[0]
    filing_group = "REGISTRATION_STATEMENT_CANDIDATE" if form in REGISTRATION_FORMS else "DELISTING_NOTICE_CANDIDATE"
    doc = primary_document if isinstance(primary_document, str) and primary_document else None
    doc_safe = bool(doc and safe_member(doc))
    accession_path = accession.replace("-", "")
    archives_root = f"https://www.sec.gov/Archives/edgar/data/{int(accession_prefix_cik)}/{accession_path}/"
    candidate_digest = sha256_bytes("\n".join((accession, form, archive_sha256)).encode())
    source_entry = {
        "submissionContextCik": filer_cik,
        "submissionContextCikSource": "zip_member_filename",
        "cikValueFromJson": payload.get("cik"),
        "submissionContextName": payload.get("name") if isinstance(payload.get("name"), str) else None,
        "archiveMember": source_member,
        "archiveMemberSha256": member_sha256,
        "arrayLocation": None,
        "arrayIndex": source_row,
    }
    raw_report_date = report_date if isinstance(report_date, str) else None
    report_date_valid = valid_iso_date(raw_report_date)
    return {
        "schemaVersion": "sec-listing-event-filing-candidate-v1",
        "candidateId": candidate_digest,
        "candidateType": filing_group,
        "candidateStatus": "FILING_METADATA_ONLY_REQUIRES_PRIMARY_DOCUMENT_REVIEW",
        "form": form,
        "submissionContextCiks": [filer_cik],
        "submissionContextNames": [payload.get("name")] if isinstance(payload.get("name"), str) else [],
        "accessionPrefixCik": accession_prefix_cik,
        "issuerCik": None,
        "securityId": None,
        "shareClassId": None,
        "ticker": None,
        "classTitle": None,
        "exchange": None,
        "cusip": None,
        "filingDate": filing_date,
        "acceptanceDateTimeRaw": acceptance if isinstance(acceptance, str) else None,
        "reportDateRaw": raw_report_date,
        "reportDate": raw_report_date if report_date_valid else None,
        "metadataWarnings": ["invalid_report_date"] if raw_report_date not in (None, "") and not report_date_valid else [],
        "accessionNumber": accession,
        "primaryDocument": doc,
        "primaryDocDescription": primary_description if isinstance(primary_description, str) else None,
        "primaryDocumentPathSafe": doc_safe,
        "archivesIndexUrl": archives_root + "index.json",
        "primaryDocumentUrl": archives_root + doc if doc_safe else None,
        "assertsActualListing": False,
        "assertsActualDelisting": False,
        "assertsTerminalTradeDate": False,
        "assertsSecurityIdentity": False,
        "source": {
            "archiveSha256": archive_sha256,
            "sourceRecordKind": "SEC_SUBMISSIONS_API_JSON",
            "entries": [source_entry],
        },
        "trainingEligible": False,
    }


def build_candidates(archive_path: Path, archive_sha256: str | None = None) -> dict:
    if archive_sha256 is None:
        archive_sha256 = sha256_file(archive_path)
    candidates: dict[str, dict] = {}
    duplicate_count = 0
    duplicate_conflicts = []
    conflicting_accessions: set[str] = set()
    invalid_members = []
    form_counts = Counter()
    cik_members = 0
    main_members = 0
    supplemental_members = 0
    expected_older_refs = 0
    resolved_older_refs = 0
    missing_older_refs = []
    member_names: set[str] = set()

    with zipfile.ZipFile(archive_path) as archive:
        infos = archive.infolist()
        names = [info.filename for info in infos]
        if not infos or len(names) != len(set(names)):
            raise ValueError("SEC Submissions archive is empty or contains duplicate member names")
        if any(not safe_member(name) for name in names):
            raise ValueError("SEC Submissions archive contains an unsafe member path")
        member_names = set(names)

        # Resolve filing-history references from primary company JSONs against
        # every JSON member present in this exact ZIP. Missing refs are retained
        # in the manifest instead of silently treating the ZIP as complete.
        for info in infos:
            match = CIK_MEMBER.fullmatch(Path(info.filename).name)
            if not match:
                continue
            cik_members += 1
            if match.group("part"):
                supplemental_members += 1
            else:
                main_members += 1
            raw = archive.read(info)
            member_hash = sha256_bytes(raw)
            try:
                payload = json.loads(raw)
                if not isinstance(payload, dict):
                    raise ValueError("JSON root is not an object")
                filer_cik = match.group("cik")
                captured_cik = payload.get("cik")
                if captured_cik is not None and str(captured_cik).zfill(10) != filer_cik:
                    raise ValueError("JSON CIK does not match member CIK")
                data, location = filing_arrays(payload, info.filename)
            except (json.JSONDecodeError, UnicodeDecodeError, ValueError) as error:
                invalid_members.append({"member": info.filename, "sha256": member_hash, "reason": str(error)})
                continue

            if not match.group("part"):
                refs = payload.get("filings", {}).get("files", []) if isinstance(payload.get("filings"), dict) else []
                if refs is None:
                    refs = []
                if not isinstance(refs, list):
                    invalid_members.append({"member": info.filename, "reason": "filings.files is not an array"})
                    refs = []
                for ref in refs:
                    expected_older_refs += 1
                    name = ref.get("name") if isinstance(ref, dict) else None
                    if not isinstance(name, str) or not safe_member(name):
                        missing_older_refs.append({"submissionContextCik": filer_cik, "name": name, "reason": "invalid_reference_name"})
                    elif name in member_names:
                        resolved_older_refs += 1
                    else:
                        missing_older_refs.append({"submissionContextCik": filer_cik, "name": name, "reason": "not_in_bulk_zip"})
            forms = data["form"]
            accessions = data["accessionNumber"]
            filing_dates = data["filingDate"]
            for row_index, form_value in enumerate(forms):
                if not isinstance(form_value, str):
                    continue
                form = form_value.strip()
                if form not in REGISTRATION_FORMS and form not in DELISTING_FORMS:
                    continue
                accession = accessions[row_index]
                filing_date = filing_dates[row_index]
                if not isinstance(accession, str) or not ACCESSION.fullmatch(accession):
                    invalid_members.append({"member": info.filename, "sha256": member_hash, "reason": f"candidate row {row_index} has invalid accession"})
                    continue
                if not valid_iso_date(filing_date):
                    invalid_members.append({"member": info.filename, "sha256": member_hash, "reason": f"candidate row {row_index} has invalid filing date"})
                    continue
                row = canonical_record(
                    filer_cik=filer_cik,
                    payload=payload,
                    form=form,
                    accession=accession,
                    filing_date=filing_date,
                    acceptance=(data.get("acceptanceDateTime") or [None] * len(forms))[row_index],
                    report_date=(data.get("reportDate") or [None] * len(forms))[row_index],
                    primary_document=(data.get("primaryDocument") or [None] * len(forms))[row_index],
                    primary_description=(data.get("primaryDocDescription") or [None] * len(forms))[row_index],
                    archive_sha256=archive_sha256,
                    source_member=info.filename,
                    member_sha256=member_hash,
                    source_row=row_index,
                )
                row["source"]["arrayLocation"] = location
                row["source"]["entries"][0]["arrayLocation"] = location
                if accession in conflicting_accessions:
                    continue
                existing = candidates.get(accession)
                if existing:
                    identity_fields = ("form", "filingDate", "primaryDocument")
                    if any(existing.get(field) != row.get(field) for field in identity_fields):
                        duplicate_conflicts.append({
                            "accessionNumber": accession,
                            "existing": {field: existing.get(field) for field in identity_fields},
                            "observed": {field: row.get(field) for field in identity_fields},
                            "sourceEntry": row["source"]["entries"][0],
                        })
                        conflicting_accessions.add(accession)
                        del candidates[accession]
                        continue
                    duplicate_count += 1
                    existing["submissionContextCiks"] = sorted(set(existing["submissionContextCiks"] + row["submissionContextCiks"]))
                    existing["submissionContextNames"] = sorted(set(existing["submissionContextNames"] + row["submissionContextNames"]))
                    existing["source"]["entries"].extend(row["source"]["entries"])
                    continue
                candidates[accession] = row

    rows = sorted(candidates.values(), key=lambda row: (row["filingDate"], row["accessionPrefixCik"], row["accessionNumber"], row["form"]))
    form_counts.update(row["form"] for row in rows)
    return {
        "rows": rows,
        "counts": {
            "cikJsonMembers": cik_members,
            "mainFilerMembers": main_members,
            "supplementalHistoryMembers": supplemental_members,
            "candidateFilings": len(rows),
            "duplicateAccessionCopies": duplicate_count,
            "conflictingDuplicateAccessions": len(duplicate_conflicts),
            "invalidMemberOrCandidateCount": len(invalid_members),
            "byForm": dict(sorted(form_counts.items())),
            "expectedOlderHistoryReferences": expected_older_refs,
            "resolvedOlderHistoryReferences": resolved_older_refs,
            "missingOlderHistoryReferences": len(missing_older_refs),
        },
        "invalidMembers": invalid_members,
        "duplicateConflicts": duplicate_conflicts,
        "missingOlderReferences": missing_older_refs,
    }


def write_artifact(archive_path: Path, output_path: Path) -> dict:
    input_manifest_path = Path(str(archive_path) + ".manifest.json")
    input_manifest = json.loads(input_manifest_path.read_text(encoding="utf-8"))
    if input_manifest.get("status") != "SEC_SUBMISSIONS_ARCHIVE_VERIFIED":
        raise ValueError("Input archive manifest is not SEC_SUBMISSIONS_ARCHIVE_VERIFIED")
    archive_hash = sha256_file(archive_path)
    if archive_hash != input_manifest.get("output", {}).get("sha256"):
        raise ValueError("Input SEC Submissions ZIP does not match its archive manifest")
    result = build_candidates(archive_path, archive_hash)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    manifest_path = Path(str(output_path) + ".manifest.json")
    if output_path.exists() or manifest_path.exists():
        raise FileExistsError("Refusing to overwrite an existing immutable SEC listing-event candidate artifact")

    lines = "".join(json.dumps(row, sort_keys=True, separators=(",", ":")) + "\n" for row in result["rows"])
    output_tmp = Path(str(output_path) + f".tmp-{os.getpid()}")
    manifest_tmp = Path(str(manifest_path) + f".tmp-{os.getpid()}")
    output_tmp.write_text(lines, encoding="utf-8")
    output_bytes = output_tmp.read_bytes()
    output_hash = sha256_bytes(output_bytes)
    records_hash = sha256_bytes(lines.encode("utf-8"))
    implementation_hash = sha256_file(Path(__file__))
    manifest = {
        "schemaVersion": "sec-listing-event-candidate-panel-manifest-v1",
        "status": "SEC_LISTING_EVENT_CANDIDATE_PANEL_BUILT" if not result["invalidMembers"] and not result["missingOlderReferences"] and not result["duplicateConflicts"] else "SEC_LISTING_EVENT_CANDIDATE_PANEL_INCOMPLETE",
        "generatedAt": utc_now(),
        "source": "SEC EDGAR Company Submissions API bulk archive",
        "input": {"path": str(archive_path), "sha256": archive_hash, "manifestSha256": sha256_file(input_manifest_path)},
        "implementation": {"path": str(Path(__file__).resolve()), "sha256": implementation_hash, "version": EXTRACTOR_VERSION},
        "output": {"path": str(output_path), "count": len(result["rows"]), "bytes": len(output_bytes), "sha256": output_hash, "recordsSha256": records_hash},
        "counts": result["counts"],
        "invalidMembers": result["invalidMembers"],
        "duplicateConflicts": result["duplicateConflicts"],
        "missingOlderReferences": result["missingOlderReferences"],
        "semantics": {
            "filingMetadataOnly": True,
            "primaryDocumentsFetched": False,
            "actualListingEstablished": False,
            "actualDelistingEstablished": False,
            "securityIdentityEstablished": False,
            "terminalProceedsEstablished": False,
            "trainingEligible": False,
            "historicalUniverseComplete": False,
        },
        "disclosure": "Candidate filing metadata is not a dated share-class listing interval, observed trading termination, permanent security ID, payout proof, or training label.",
    }
    manifest_tmp.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    output_tmp.replace(output_path)
    manifest_tmp.replace(manifest_path)
    return manifest


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", required=True, type=Path, help="Verified SEC submissions.zip")
    parser.add_argument("--output", required=True, type=Path, help="Immutable JSONL path under ignored .local-data")
    args = parser.parse_args()
    manifest = write_artifact(args.input, args.output)
    print(json.dumps({"status": manifest["status"], "output": str(args.output), "counts": manifest["counts"], "trainingEligible": False}, indent=2))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, zipfile.BadZipFile, json.JSONDecodeError) as error:
        print(str(error), file=sys.stderr)
        raise SystemExit(1)
