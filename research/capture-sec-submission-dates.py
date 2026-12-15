#!/usr/bin/env python3
"""Capture official SEC Submissions metadata for Company Facts accessions absent from FSDS.

The capture is a current SEC metadata snapshot, not a contemporaneous vintage.
It preserves raw response bodies and hashes; it does not silently repair or
rewrite any existing event artifact.
"""
from __future__ import annotations

import argparse
import gzip
import hashlib
import importlib.util
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
import zipfile
from collections import defaultdict
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Callable

FACTS_PATH = Path(__file__).with_name("build-sec-pit-issuer-fundamentals.py")
FACTS_SPEC = importlib.util.spec_from_file_location("sec_submissions_overlay_facts", FACTS_PATH)
if FACTS_SPEC is None or FACTS_SPEC.loader is None:
    raise RuntimeError("Unable to load Company Facts tag rules")
FACTS = importlib.util.module_from_spec(FACTS_SPEC)
FACTS_SPEC.loader.exec_module(FACTS)
DATES_PATH = Path(__file__).with_name("sec-fsds-date-index.py")
DATES_SPEC = importlib.util.spec_from_file_location("sec_submissions_overlay_fsds", DATES_PATH)
if DATES_SPEC is None or DATES_SPEC.loader is None:
    raise RuntimeError("Unable to load SEC FSDS date-index code")
DATES = importlib.util.module_from_spec(DATES_SPEC)
DATES_SPEC.loader.exec_module(DATES)
DOWNLOAD_PATH = Path(__file__).with_name("download-sec-companyfacts.py")
DOWNLOAD_SPEC = importlib.util.spec_from_file_location("sec_submissions_overlay_download", DOWNLOAD_PATH)
if DOWNLOAD_SPEC is None or DOWNLOAD_SPEC.loader is None:
    raise RuntimeError("Unable to load SEC request identity validation")
DOWNLOAD = importlib.util.module_from_spec(DOWNLOAD_SPEC)
DOWNLOAD_SPEC.loader.exec_module(DOWNLOAD)

ACCESSION_RE = re.compile(r"^\d{10}-\d{2}-\d{6}$")
CIK_RE = re.compile(r"^\d{1,10}$")
TRANSIENT_HTTP = {408, 425, 429, 500, 502, 503, 504}
BASE_URL = "https://data.sec.gov/submissions/"
USER_AGENT_ENV = "SEC_USER_AGENT"


def sha256_bytes(value: bytes) -> str:
    return hashlib.sha256(value).hexdigest()


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def valid_iso_date(value: object) -> bool:
    if not isinstance(value, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", value):
        return False
    try:
        return date.fromisoformat(value).isoformat() == value
    except ValueError:
        return False


def normalize_accession(value: object) -> str | None:
    if not isinstance(value, str):
        return None
    candidate = value.strip()
    return candidate if ACCESSION_RE.fullmatch(candidate) else None


def selected_fact_rule(taxonomy: str, tag: str, unit: str) -> tuple[str, str] | None:
    if taxonomy not in FACTS.TAXONOMY_PRIORITY:
        return None
    for expected_unit, kind, tags in FACTS.TAG_CONFIG.values():
        if unit == expected_unit and tag in tags:
            return expected_unit, kind
    return None


def derive_missing_accessions(companyfacts_zip: Path, date_index: dict[str, dict]) -> dict[str, dict]:
    """Return accession candidates absent from FSDS, with observed CIKs/dates/forms."""
    candidates: dict[str, dict] = defaultdict(lambda: {"ciks": set(), "filedDates": set(), "forms": set(), "facts": 0})
    with zipfile.ZipFile(companyfacts_zip) as archive:
        infos = sorted(archive.infolist(), key=lambda item: item.filename)
        for position, info in enumerate(infos, 1):
            match = FACTS.CIK_MEMBER.fullmatch(Path(info.filename).name)
            if not match:
                continue
            cik = int(match.group(1))
            try:
                payload = json.loads(archive.read(info))
            except (json.JSONDecodeError, UnicodeDecodeError) as error:
                raise ValueError(f"Invalid Company Facts JSON member: {info.filename}") from error
            if not isinstance(payload, dict):
                raise ValueError(f"Company Facts JSON member is not an object: {info.filename}")
            if payload == {}:
                continue
            payload_cik = payload.get("cik")
            if isinstance(payload_cik, str) and CIK_RE.fullmatch(payload_cik):
                payload_cik = int(payload_cik)
            if payload_cik is not None and payload_cik != cik:
                raise ValueError(f"Company Facts CIK does not match ZIP member name: {info.filename}")
            facts = payload.get("facts") if isinstance(payload, dict) else None
            if not isinstance(facts, dict):
                continue
            for taxonomy, namespace in facts.items():
                if taxonomy not in FACTS.TAXONOMY_PRIORITY or not isinstance(namespace, dict):
                    continue
                for tag, concept in namespace.items():
                    if not isinstance(concept, dict) or not isinstance(concept.get("units"), dict):
                        continue
                    for unit, observations in concept["units"].items():
                        rule = selected_fact_rule(taxonomy, tag, unit)
                        if rule is None or not isinstance(observations, list):
                            continue
                        _expected_unit, kind = rule
                        for row in observations:
                            if not isinstance(row, dict):
                                continue
                            accession = normalize_accession(row.get("accn"))
                            filed = row.get("filed")
                            if accession is None or not valid_iso_date(filed) or accession in date_index:
                                continue
                            end = row.get("end")
                            if not valid_iso_date(end):
                                continue
                            form = row.get("form")
                            if form not in FACTS.ANNUAL_FORMS | FACTS.INTERIM_FORMS:
                                continue
                            start = row.get("start")
                            is_instant = not start
                            if kind == "duration":
                                if is_instant or form not in FACTS.ANNUAL_FORMS | FACTS.INTERIM_FORMS or not valid_iso_date(start) or date.fromisoformat(end) <= date.fromisoformat(start):
                                    continue
                            elif not is_instant or form not in FACTS.INSTANT_FORMS:
                                continue
                            if FACTS.fact_decimal(row.get("val")) is None:
                                continue
                            candidate = candidates[accession]
                            candidate["ciks"].add(cik)
                            candidate["filedDates"].add(filed)
                            if isinstance(row.get("form"), str) and row["form"]:
                                candidate["forms"].add(row["form"])
                            candidate["facts"] += 1
            if position % 2000 == 0:
                print(f"[sec-submission-date-capture] Company Facts members read: {position:,}", file=sys.stderr, flush=True)
    return candidates


def candidate_summary(candidates: dict[str, dict]) -> dict:
    ambiguous_dates = sum(len(row["filedDates"]) != 1 for row in candidates.values())
    ciks = {cik for row in candidates.values() for cik in row["ciks"]}
    return {"uniqueAccessions": len(candidates), "uniqueCiks": len(ciks), "candidateFactRows": sum(row["facts"] for row in candidates.values()), "accessionsWithMultipleCompanyFactsFiledDates": ambiguous_dates}


def sec_url_for_cik(cik: int) -> str:
    return f"{BASE_URL}CIK{cik:010d}.json"


def safe_capture_name(url: str) -> str:
    name = url.rsplit("/", 1)[-1]
    if not re.fullmatch(r"CIK\d{10}(?:-submissions-\d{3})?\.json", name, re.IGNORECASE):
        raise ValueError(f"Unexpected SEC submission filename: {name}")
    return name


def parse_json_body(body: bytes, headers) -> dict:
    encoding = str(headers.get("Content-Encoding", "")).lower()
    if encoding == "gzip":
        body = gzip.decompress(body)
    value = json.loads(body.decode("utf-8"))
    if not isinstance(value, dict):
        raise ValueError("SEC Submissions response must be a JSON object")
    return value


def request_bytes(url: str, user_agent: str, opener: Callable = urllib.request.urlopen,
                  sleep: Callable[[float], None] = time.sleep, retries: int = 4) -> tuple[bytes, dict]:
    last_error: Exception | None = None
    for attempt in range(retries):
        request = urllib.request.Request(url, headers={
            "User-Agent": user_agent,
            "Accept": "application/json",
            "Accept-Encoding": "identity",
        })
        try:
            with opener(request, timeout=45) as response:
                body = response.read()
                if getattr(response, "status", 200) != 200:
                    raise OSError(f"SEC Submissions returned HTTP {response.status}")
                parse_json_body(body, response.headers)
                return body, {"contentType": response.headers.get("Content-Type"), "contentEncoding": response.headers.get("Content-Encoding", "identity")}
        except urllib.error.HTTPError as error:
            last_error = error
            retry_after = error.headers.get("Retry-After") if error.headers else None
            if error.code not in TRANSIENT_HTTP or attempt + 1 >= retries:
                raise
            try:
                delay = min(60.0, max(0.0, float(retry_after))) if retry_after else min(30.0, 2.0 ** attempt)
            except ValueError:
                delay = min(30.0, 2.0 ** attempt)
        except (TimeoutError, OSError, urllib.error.URLError) as error:
            last_error = error
            if attempt + 1 >= retries:
                raise
            delay = min(30.0, 2.0 ** attempt)
        sleep(delay)
    raise RuntimeError("SEC request retries exhausted") from last_error


def capture_response(url: str, capture_root: Path, user_agent: str,
                     opener: Callable = urllib.request.urlopen,
                     sleep: Callable[[float], None] = time.sleep) -> dict:
    name = safe_capture_name(url)
    target = capture_root / "responses" / name
    metadata_path = target.with_suffix(target.suffix + ".meta.json")
    target.parent.mkdir(parents=True, exist_ok=True)
    if target.exists():
        if not metadata_path.exists():
            # A crash may have happened after the raw write and before the
            # metadata sidecar. Without a retrieval record this is not an
            # accepted capture; remove the orphan and refetch it.
            target.unlink()
            metadata_path.with_suffix(metadata_path.suffix + ".part").unlink(missing_ok=True)
        else:
            body = target.read_bytes()
            metadata = json.loads(metadata_path.read_text(encoding="utf-8"))
            if metadata.get("url") != url or metadata.get("bytes") != len(body) or metadata.get("sha256") != sha256_bytes(body):
                raise ValueError(f"Resumed SEC response metadata/hash mismatch: {target}")
            parsed = parse_json_body(body, {})
            return {**metadata, "resumed": True, "parsed": parsed}
    body, response_headers = request_bytes(url, user_agent, opener=opener, sleep=sleep)
    retrieved = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    with target.open("xb") as stream:
        stream.write(body)
        stream.flush()
        os.fsync(stream.fileno())
    metadata = {"url": url, "path": str(target.relative_to(capture_root)), "bytes": len(body), "sha256": sha256_bytes(body), "retrievedAt": retrieved, "response": response_headers}
    metadata_temporary = metadata_path.with_suffix(metadata_path.suffix + ".part")
    metadata_temporary.write_text(json.dumps(metadata, sort_keys=True) + "\n", encoding="utf-8")
    metadata_temporary.replace(metadata_path)
    return {**metadata, "resumed": False, "parsed": parse_json_body(body, {})}


def parallel_submissions(payload: dict, wanted_accessions: set[str] | None = None) -> list[dict]:
    filings = payload.get("filings")
    recent = filings.get("recent") if isinstance(filings, dict) else None
    # Current CIK responses nest arrays under filings.recent; historical
    # fragments returned by the same official endpoint put them at top level.
    if not isinstance(recent, dict):
        recent = payload
    if not isinstance(recent, dict):
        raise ValueError("SEC Submissions response is not an object")
    arrays = {key: value for key, value in recent.items() if isinstance(value, list)}
    count = len(arrays.get("accessionNumber", []))
    if not count:
        return []
    for field in ("filingDate", "acceptanceDateTime", "form"):
        if len(arrays.get(field, [])) != count:
            raise ValueError(f"SEC Submissions parallel array length mismatch: {field}")
    rows = []
    for index in range(count):
        accession = arrays["accessionNumber"][index]
        if wanted_accessions is None or accession in wanted_accessions:
            rows.append({field: arrays[field][index] for field in ("accessionNumber", "filingDate", "acceptanceDateTime", "form")})
    return rows


def historical_urls(payload: dict, candidate_dates: set[str] | None = None) -> list[str]:
    files = payload.get("filings", {}).get("files", [])
    if not isinstance(files, list):
        raise ValueError("SEC Submissions filings.files must be a list")
    urls = []
    for entry in files:
        if not isinstance(entry, dict) or not isinstance(entry.get("name"), str):
            raise ValueError("Malformed SEC Submissions historical file entry")
        name = entry["name"]
        if not re.fullmatch(r"CIK\d{10}-submissions-\d{3}\.json", name, re.IGNORECASE):
            raise ValueError(f"Unsafe SEC Submissions historical filename: {name}")
        if candidate_dates:
            start, end = entry.get("filingFrom"), entry.get("filingTo")
            if valid_iso_date(start) and valid_iso_date(end):
                start_date, end_date = date.fromisoformat(start), date.fromisoformat(end)
                if not any(start_date <= date.fromisoformat(candidate) <= end_date for candidate in candidate_dates):
                    continue
        urls.append(BASE_URL + name)
    return urls


def resolve_candidates(candidates: dict[str, dict], response_rows: list[dict]) -> tuple[list[dict], list[dict]]:
    by_accession: dict[str, list[dict]] = defaultdict(list)
    for row in response_rows:
        accession = normalize_accession(row.get("accessionNumber"))
        if accession in candidates:
            by_accession[accession].append(row)
    resolved = []
    unresolved = []
    for accession, candidate in sorted(candidates.items()):
        rows = by_accession.get(accession, [])
        # Duplicates are acceptable only when every relevant SEC field agrees.
        signatures = {(row.get("filingDate"), row.get("acceptanceDateTime"), row.get("form")) for row in rows}
        if len(signatures) != 1:
            unresolved.append({"accession": accession, "reason": "missing_or_conflicting_sec_submission_rows", "rowCount": len(rows), "ciks": sorted(candidate["ciks"])})
            continue
        filing_date, accepted_at, form = next(iter(signatures))
        if not valid_iso_date(filing_date):
            unresolved.append({"accession": accession, "reason": "invalid_sec_filing_date", "ciks": sorted(candidate["ciks"])})
            continue
        if not isinstance(accepted_at, str):
            unresolved.append({"accession": accession, "reason": "missing_sec_acceptance_timestamp", "ciks": sorted(candidate["ciks"])})
            continue
        try:
            parsed_acceptance = datetime.fromisoformat(accepted_at.replace("Z", "+00:00"))
        except ValueError:
            parsed_acceptance = None
        if parsed_acceptance is None or parsed_acceptance.tzinfo is None:
            unresolved.append({"accession": accession, "reason": "invalid_sec_acceptance_timestamp", "ciks": sorted(candidate["ciks"])})
            continue
        if len(candidate["filedDates"]) != 1:
            unresolved.append({"accession": accession, "reason": "ambiguous_companyfacts_filing_date", "ciks": sorted(candidate["ciks"])})
            continue
        if candidate["forms"] and form not in candidate["forms"]:
            unresolved.append({"accession": accession, "reason": "sec_form_conflicts_with_companyfacts", "ciks": sorted(candidate["ciks"]), "companyFactsForms": sorted(candidate["forms"]), "secForm": form})
            continue
        sec_cik = int(accession.split("-", 1)[0])
        resolved.append({
            "accession": accession,
            "companyFactsCiks": sorted(candidate["ciks"]),
            "secSubmittingCik": sec_cik,
            "companyFactsFiledDates": sorted(candidate["filedDates"]),
            "secFiledDate": filing_date,
            "secAcceptedAt": accepted_at,
            "secAcceptedDate": parsed_acceptance.astimezone(timezone.utc).date().isoformat(),
            "secForm": form,
            "companyFactsForms": sorted(candidate["forms"]),
            "candidateFactRows": candidate["facts"],
            "availabilityBoundDate": max(next(iter(candidate["filedDates"])), filing_date, parsed_acceptance.astimezone(timezone.utc).date().isoformat()),
        })
    return resolved, unresolved


def capture(companyfacts_zip: Path, companyfacts_manifest: Path, fsds_archives: Path,
            fsds_manifest: Path, capture_root: Path, user_agent: str,
            opener: Callable = urllib.request.urlopen,
            sleep: Callable[[float], None] = time.sleep,
            progress: bool = True, only_ciks: set[int] | None = None) -> dict:
    user_agent = DOWNLOAD.validate_user_agent(user_agent)
    capture_root = capture_root.resolve()
    if (capture_root / "manifest.json").exists():
        raise FileExistsError(f"Capture already has a final manifest: {capture_root}")
    cf_manifest = json.loads(companyfacts_manifest.read_text(encoding="utf-8"))
    if cf_manifest.get("status") != FACTS.EXPECTED_ARCHIVE_STATUS:
        raise ValueError("Company Facts input manifest is not verified")
    cf_output = cf_manifest.get("output", {})
    if companyfacts_zip.stat().st_size != cf_output.get("bytes") or sha256_file(companyfacts_zip) != cf_output.get("sha256"):
        raise ValueError("Company Facts ZIP does not match its verified manifest")
    date_index, fsds_source = DATES.load_date_index(fsds_archives, fsds_manifest)
    candidates = derive_missing_accessions(companyfacts_zip, date_index)
    if only_ciks is not None:
        candidates = {accession: {**row, "ciks": set(row["ciks"]) & only_ciks}
                      for accession, row in candidates.items() if row["ciks"] & only_ciks}
    summary = candidate_summary(candidates)
    print(f"[sec-submission-date-capture] candidates: {summary['uniqueAccessions']:,} accessions / {summary['uniqueCiks']:,} CIKs", file=sys.stderr, flush=True)

    rows: list[dict] = []
    captures: list[dict] = []
    ciks = sorted({cik for candidate in candidates.values() for cik in candidate["ciks"]})
    capture_root.mkdir(parents=True, exist_ok=True)
    last_request = 0.0
    for index, cik in enumerate(ciks, 1):
        wanted_accessions = {accession for accession, candidate in candidates.items() if cik in candidate["ciks"]}
        url = sec_url_for_cik(cik)
        delay = max(0.0, 0.15 - (time.monotonic() - last_request))
        if delay:
            sleep(delay)
        primary = capture_response(url, capture_root, user_agent, opener=opener, sleep=sleep)
        last_request = time.monotonic()
        payload = primary.pop("parsed")
        captures.append(primary)
        rows.extend(parallel_submissions(payload, wanted_accessions))
        candidate_dates = {filing_date for candidate in candidates.values() if cik in candidate["ciks"] for filing_date in candidate["filedDates"]}
        for older_url in historical_urls(payload, candidate_dates):
            delay = max(0.0, 0.15 - (time.monotonic() - last_request))
            if delay:
                sleep(delay)
            older = capture_response(older_url, capture_root, user_agent, opener=opener, sleep=sleep)
            last_request = time.monotonic()
            older_payload = older.pop("parsed")
            captures.append(older)
            rows.extend(parallel_submissions(older_payload, wanted_accessions))
        if progress and (index % 100 == 0 or index == len(ciks)):
            print(f"[sec-submission-date-capture] CIK responses: {index:,}/{len(ciks):,}", file=sys.stderr, flush=True)

    resolved, unresolved = resolve_candidates(candidates, rows)
    report = {
        "status": "SEC_SUBMISSIONS_DATE_OVERLAY_CAPTURED",
        "generatedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "source": "https://www.sec.gov/search-filings/edgar-application-programming-interfaces",
        "endpointBase": BASE_URL,
        "scope": "Current SEC Company Submissions metadata capture for standard-tag Company Facts accession references absent from the 71 saved FSDS SUB archives. This is not a contemporaneous archive vintage.",
        "userAgentIdentity": user_agent.split("(", 1)[0].strip(),
        "companyFactsInput": {"path": str(companyfacts_zip.resolve()), "bytes": cf_output["bytes"], "sha256": cf_output["sha256"], "manifestSha256": sha256_file(companyfacts_manifest)},
        "fsdsDateIndex": fsds_source,
        "captureRoot": str(capture_root),
        "scopeOnlyCiks": sorted(only_ciks) if only_ciks is not None else None,
        "candidateCounts": summary,
        "resolvedAccessionCount": len(resolved),
        "unresolvedAccessionCount": len(unresolved),
        "resolvedCandidateFactRows": sum(row["candidateFactRows"] for row in resolved),
        "unresolved": unresolved,
        "records": resolved,
        "rawResponses": captures,
        "policy": "Use max(Company Facts filed date, SEC Submissions filingDate, SEC acceptance calendar date, and fact period end) plus next-day noon UTC. Join by exact accession; CIK mismatch is diagnostic. SEC acceptance does not prove first public visibility. Missing, conflicting, or malformed rows remain quarantined.",
        "limitations": [
            "The SEC Submissions API response is a current metadata snapshot and does not recreate what was available in a contemporaneous archive vintage.",
            "A missing SEC Submissions row does not prove that a filing was not publicly available; it remains unresolved and excluded.",
            "This artifact resolves issuer submission metadata only; it does not verify numeric facts, historical security identity, market outcomes, terminal proceeds, or model eligibility.",
        ],
    }
    return report


def write_immutable(report: dict, capture_root: Path) -> None:
    capture_root = capture_root.resolve()
    target = capture_root / "manifest.json"
    digest_path = capture_root / "manifest.json.sha256"
    temporary = capture_root / "manifest.json.part"
    digest_temporary = capture_root / "manifest.json.sha256.part"
    if target.exists() or digest_path.exists() or temporary.exists() or digest_temporary.exists():
        raise FileExistsError(f"Refusing to overwrite SEC submission capture manifest: {target}")
    # Recheck every raw capture before finalizing the manifest.
    for item in report["rawResponses"]:
        path = capture_root / item["path"]
        if path.stat().st_size != item["bytes"] or sha256_file(path) != item["sha256"]:
            raise ValueError(f"SEC raw response changed during capture: {path}")
    temporary.write_text(json.dumps(report, indent=2, ensure_ascii=False, allow_nan=False) + "\n", encoding="utf-8")
    digest_temporary.write_text(f"{sha256_file(temporary)}  manifest.json\n", encoding="ascii")
    temporary.replace(target)
    digest_temporary.replace(digest_path)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--companyfacts", required=True, type=Path)
    parser.add_argument("--companyfacts-manifest", type=Path)
    parser.add_argument("--fsds-archives", required=True, type=Path)
    parser.add_argument("--fsds-manifest", required=True, type=Path)
    parser.add_argument("--output-dir", required=True, type=Path, help="Unique immutable capture directory")
    parser.add_argument("--user-agent", help="Defaults to SEC_USER_AGENT; never written to artifacts")
    parser.add_argument("--only-cik", action="append", type=int, help="Capture one or more CIKs for a bounded validation sample; output is not a complete overlay")
    parser.add_argument("--quiet-progress", action="store_true")
    args = parser.parse_args()
    user_agent = DOWNLOAD.validate_user_agent(args.user_agent or os.getenv(USER_AGENT_ENV))
    companyfacts_manifest = args.companyfacts_manifest or Path(str(args.companyfacts) + ".manifest.json")
    report = capture(args.companyfacts, companyfacts_manifest, args.fsds_archives, args.fsds_manifest,
                     args.output_dir, user_agent, progress=not args.quiet_progress,
                     only_ciks=set(args.only_cik) if args.only_cik else None)
    write_immutable(report, args.output_dir)
    print(json.dumps({"status": report["status"], "candidateCounts": report["candidateCounts"],
                      "resolvedAccessionCount": report["resolvedAccessionCount"],
                      "unresolvedAccessionCount": report["unresolvedAccessionCount"],
                      "captureRoot": report["captureRoot"]}, indent=2))


if __name__ == "__main__":
    main()
