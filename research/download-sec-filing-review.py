#!/usr/bin/env python3
"""Download immutable SEC XBRL review copies for selected reconciliation examples.

This is a filing-context review helper, not a data acquisition pipeline. It
requires a genuine, monitored SEC_USER_AGENT, limits itself to accession IDs in
the supplied local report, serializes requests at 2/sec, and never overwrites a
prior capture. Contact details are not written to the output manifest.
"""
from __future__ import annotations

import argparse
import gzip
import hashlib
import importlib.util
import json
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

_SEC_FSDS_SPEC = importlib.util.spec_from_file_location("sec_fsds_downloader", Path(__file__).with_name("download-sec-fsds.py"))
if _SEC_FSDS_SPEC is None or _SEC_FSDS_SPEC.loader is None:
    raise RuntimeError("Could not load the SEC contact validator")
_SEC_FSDS_MODULE = importlib.util.module_from_spec(_SEC_FSDS_SPEC)
_SEC_FSDS_SPEC.loader.exec_module(_SEC_FSDS_MODULE)
validate_user_agent = _SEC_FSDS_MODULE.validate_user_agent

ACCESSION = re.compile(r"^\d{10}-\d{2}-\d{6}$")
CIK = re.compile(r"^\d{1,10}$")
REPORT_XML = re.compile(r"^r\d+\.xml$", re.IGNORECASE)
EXCLUDED_XML_SUFFIXES = ("_cal.xml", "_def.xml", "_lab.xml", "_pre.xml")
MAX_ACCESSIONS = 100
REQUEST_INTERVAL_SECONDS = 0.5


def sha256_bytes(value: bytes) -> str:
    return hashlib.sha256(value).hexdigest()


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def report_accessions(report_path: Path) -> list[dict[str, str]]:
    report = json.loads(report_path.read_text(encoding="utf-8"))
    examples = report.get("numericCandidateDifferenceExamples")
    if not isinstance(examples, list):
        raise ValueError("Report has no numericCandidateDifferenceExamples list")
    unique: dict[tuple[str, str], dict[str, str]] = {}
    for example in examples:
        cik = str(example.get("cik", ""))
        accession = str(example.get("accession", ""))
        if not CIK.fullmatch(cik) or not ACCESSION.fullmatch(accession):
            raise ValueError("Report contains a malformed CIK or accession")
        key = (cik.lstrip("0") or "0", accession)
        unique.setdefault(key, {"cik": key[0], "accession": accession, "form": str(example.get("form", ""))})
    records = sorted(unique.values(), key=lambda row: (int(row["cik"]), row["accession"]))
    if not records or len(records) > MAX_ACCESSIONS:
        raise ValueError(f"Expected 1..{MAX_ACCESSIONS} unique accessions, got {len(records)}")
    return records


def _read_response(response) -> bytes:
    raw = response.read()
    encoding = str(response.headers.get("Content-Encoding", "")).lower()
    if "gzip" in encoding or raw[:2] == b"\x1f\x8b":
        raw = gzip.decompress(raw)
    return raw


def fetch(url: str, user_agent: str, opener=urllib.request.urlopen) -> bytes:
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme != "https" or parsed.hostname not in {"www.sec.gov", "sec.gov"}:
        raise ValueError("Only official HTTPS SEC archive URLs are allowed")
    request = urllib.request.Request(url, headers={
        "User-Agent": validate_user_agent(user_agent),
        "Accept-Encoding": "gzip, deflate",
        "Accept": "application/json, application/xml, text/xml, */*",
    })
    with opener(request, timeout=60) as response:
        if getattr(response, "status", 200) != 200:
            raise OSError(f"SEC returned HTTP {response.status}")
        return _read_response(response)


def candidate_instance_names(index_bytes: bytes) -> list[str]:
    index = json.loads(index_bytes)
    items = index.get("directory", {}).get("item")
    if not isinstance(items, list):
        raise ValueError("SEC archive index has no directory item list")
    candidates = []
    for item in items:
        name = item.get("name") if isinstance(item, dict) else None
        if not isinstance(name, str) or "/" in name or "\\" in name:
            continue
        lowered = name.lower()
        if (lowered.endswith(".xml") and lowered != "filingsummary.xml"
                and not lowered.endswith(EXCLUDED_XML_SUFFIXES) and not REPORT_XML.fullmatch(name)):
            candidates.append(name)
    return sorted(set(candidates), key=str.casefold)


def download_review_bundle(report_path: Path, output_dir: Path, user_agent: str,
                           opener=urllib.request.urlopen, pause=time.sleep) -> dict:
    user_agent = validate_user_agent(user_agent)
    if output_dir.exists():
        raise FileExistsError(f"Refusing to overwrite existing capture: {output_dir}")
    rows = report_accessions(report_path)
    output_dir.mkdir(parents=True, exist_ok=False)
    retrieved = []
    last_request_at = None

    def get(url: str) -> bytes:
        nonlocal last_request_at
        if last_request_at is not None:
            pause(max(0, REQUEST_INTERVAL_SECONDS - (time.monotonic() - last_request_at)))
        result = fetch(url, user_agent, opener=opener)
        last_request_at = time.monotonic()
        return result

    for row in rows:
        cik, accession = row["cik"], row["accession"]
        accession_compact = accession.replace("-", "")
        base_url = f"https://www.sec.gov/Archives/edgar/data/{int(cik)}/{accession_compact}"
        index_url = f"{base_url}/index.json"
        index_bytes = get(index_url)
        names = candidate_instance_names(index_bytes)
        if not names:
            raise ValueError(f"No standalone XBRL instance XML found for {accession}; inline-XBRL review required")
        folder = output_dir / f"cik-{cik}" / accession
        folder.mkdir(parents=True, exist_ok=False)
        index_path = folder / "index.json"
        index_path.write_bytes(index_bytes)
        files = [{"name": "index.json", "url": index_url, "bytes": len(index_bytes), "sha256": sha256_bytes(index_bytes)}]
        for name in names:
            url = f"{base_url}/{urllib.parse.quote(name)}"
            payload = get(url)
            if not payload.strip() or b"<html" in payload[:512].lower() and b"xbrli:xbrl" not in payload[:4096].lower():
                raise ValueError(f"Unexpected response while fetching XBRL candidate {name} for {accession}")
            target = folder / name
            target.write_bytes(payload)
            files.append({"name": name, "url": url, "bytes": len(payload), "sha256": sha256_bytes(payload)})
        retrieved.append({**row, "indexUrl": index_url, "candidateInstanceCount": len(names), "files": files})

    manifest = {
        "status": "SEC_FILING_XBRL_REVIEW_CAPTURE_COMPLETE",
        "capturedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "sourceReport": {"path": str(report_path.resolve()), "sha256": sha256_file(report_path)},
        "applicationName": user_agent.split("(", 1)[0].strip(),
        "requestPolicy": {"requestsPerSecondMaximum": 2, "contactStored": False, "overwritesExistingCapture": False},
        "accessions": retrieved,
    }
    manifest_path = output_dir / "manifest.json"
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    return manifest


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    try:
        manifest = download_review_bundle(args.report, args.output, os.environ.get("SEC_USER_AGENT", ""))
    except (OSError, ValueError, RuntimeError, urllib.error.URLError) as error:
        parser.error(str(error))
    total = sum(len(row["files"]) for row in manifest["accessions"])
    print(json.dumps({"status": manifest["status"], "accessions": len(manifest["accessions"]), "files": total, "output": str(args.output.resolve())}, indent=2))


if __name__ == "__main__":
    main()
