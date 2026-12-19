#!/usr/bin/env python3
"""Offline replay audit for a captured SEC Company Submissions date supplement."""
from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
from datetime import datetime
from pathlib import Path
from urllib.parse import urlparse

CAPTURE_PATH = Path(__file__).with_name("capture-sec-submission-dates.py")
SPEC = importlib.util.spec_from_file_location("sec_submission_capture_audit_core", CAPTURE_PATH)
if SPEC is None or SPEC.loader is None:
    raise RuntimeError("Unable to load SEC submission capture replay code")
CAPTURE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(CAPTURE)
DATES = CAPTURE.DATES


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def load_capture_response(capture_root: Path, item: dict) -> dict:
    parsed_url = urlparse(item.get("url", ""))
    if parsed_url.scheme != "https" or parsed_url.netloc != "data.sec.gov" or not parsed_url.path.startswith("/submissions/CIK"):
        raise ValueError("Capture includes an untrusted SEC response URL")
    relative = Path(item.get("path", ""))
    if relative.is_absolute() or ".." in relative.parts:
        raise ValueError("Capture response has an unsafe path")
    raw_path = (capture_root / relative).resolve()
    if capture_root not in raw_path.parents:
        raise ValueError("Capture response escapes its root")
    metadata_path = raw_path.with_suffix(raw_path.suffix + ".meta.json")
    raw = raw_path.read_bytes()
    if len(raw) != item.get("bytes") or sha256_file(raw_path) != item.get("sha256"):
        raise ValueError(f"Capture raw response hash mismatch: {raw_path}")
    response_meta = json.loads(metadata_path.read_text(encoding="utf-8"))
    if response_meta.get("url") != item["url"] or response_meta.get("sha256") != item["sha256"]:
        raise ValueError(f"Capture response sidecar mismatch: {metadata_path}")
    retrieved_at = response_meta.get("retrievedAt")
    try:
        parsed_retrieved = datetime.fromisoformat(str(retrieved_at).replace("Z", "+00:00"))
    except ValueError as error:
        raise ValueError(f"Missing or invalid response retrieval timestamp: {metadata_path}") from error
    if parsed_retrieved.tzinfo is None:
        raise ValueError(f"Response retrieval timestamp has no timezone: {metadata_path}")
    encoding = str((item.get("response") or {}).get("contentEncoding", "identity")).lower()
    if encoding == "gzip":
        import gzip
        raw = gzip.decompress(raw)
    payload = json.loads(raw.decode("utf-8"))
    if not isinstance(payload, dict):
        raise ValueError("SEC submission response is not a JSON object")
    return payload


def replay(capture_manifest_path: Path, companyfacts_zip: Path | None = None,
           companyfacts_manifest_path: Path | None = None,
           fsds_archives: Path | None = None,
           fsds_manifest_path: Path | None = None) -> dict:
    capture_manifest_path = capture_manifest_path.resolve()
    capture_root = capture_manifest_path.parent
    manifest = json.loads(capture_manifest_path.read_text(encoding="utf-8"))
    if manifest.get("status") != "SEC_SUBMISSIONS_DATE_OVERLAY_CAPTURED":
        raise ValueError("Input is not a completed SEC Submissions date capture")
    digest_path = Path(str(capture_manifest_path) + ".sha256")
    if not digest_path.is_file() or sha256_file(capture_manifest_path) != digest_path.read_text(encoding="ascii").split()[0]:
        raise ValueError("Capture manifest SHA-256 sidecar mismatch")
    if Path(manifest.get("captureRoot", "")).resolve() != capture_root:
        raise ValueError("Capture root does not match the manifest path")
    context_path = capture_root / "capture-context.json"
    context_digest_path = Path(str(context_path) + ".sha256")
    if not context_path.is_file() or not context_digest_path.is_file():
        raise ValueError("Capture has no hash-pinned execution context")
    context_sha = sha256_file(context_path)
    if context_sha != context_digest_path.read_text(encoding="ascii").split()[0]:
        raise ValueError("Capture execution context hash mismatch")
    execution_context = json.loads(context_path.read_text(encoding="utf-8"))
    if execution_context.get("status") != "SEC_SUBMISSIONS_CAPTURE_CONTEXT" or Path(execution_context.get("captureRoot", "")).resolve() != capture_root:
        raise ValueError("Capture execution context does not match the capture root")
    cf_spec = manifest.get("companyFactsInput", {})
    companyfacts_zip = companyfacts_zip or Path(cf_spec.get("path", ""))
    companyfacts_manifest_path = companyfacts_manifest_path or Path(cf_spec.get("path", "") + ".manifest.json")
    if not companyfacts_zip.is_file() or sha256_file(companyfacts_zip) != cf_spec.get("sha256"):
        raise ValueError("Company Facts input hash differs from capture manifest")
    if not companyfacts_manifest_path.is_file() or sha256_file(companyfacts_manifest_path) != cf_spec.get("manifestSha256"):
        raise ValueError("Company Facts manifest hash differs from capture manifest")
    fsds_spec = manifest.get("fsdsDateIndex", {})
    fsds_archives = fsds_archives or Path(fsds_spec.get("archivesDirectory", ""))
    fsds_manifest_path = fsds_manifest_path or Path(fsds_spec.get("manifestPath", ""))
    date_index, fsds_metadata = DATES.load_date_index(fsds_archives, fsds_manifest_path)
    if fsds_metadata != fsds_spec:
        raise ValueError("Hash-pinned FSDS date source changed since capture")

    candidates = CAPTURE.derive_missing_accessions(companyfacts_zip, date_index)
    only_ciks = manifest.get("scopeOnlyCiks")
    if only_ciks is not None:
        only_ciks = {int(cik) for cik in only_ciks}
        candidates = {accession: {**row, "ciks": set(row["ciks"]) & only_ciks}
                      for accession, row in candidates.items() if row["ciks"] & only_ciks}
    if CAPTURE.candidate_summary(candidates) != manifest.get("candidateCounts"):
        raise ValueError("Company Facts candidate set/counts do not replay from pinned inputs")

    raw_items = manifest.get("rawResponses")
    if not isinstance(raw_items, list):
        raise ValueError("Capture has no raw response list")
    response_by_url = {}
    payload_by_url = {}
    retrieval_times = []
    for item in raw_items:
        url = item.get("url")
        if url in response_by_url:
            raise ValueError(f"Duplicate SEC response URL in capture: {url}")
        response_by_url[url] = item
        payload_by_url[url] = load_capture_response(capture_root, item)
        retrieval_times.append(datetime.fromisoformat(str(item["retrievedAt"]).replace("Z", "+00:00")))

    all_rows = []
    required_urls = set()
    ciks = sorted({cik for candidate in candidates.values() for cik in candidate["ciks"]})
    for cik in ciks:
        wanted = {accession for accession, candidate in candidates.items() if cik in candidate["ciks"]}
        primary_url = CAPTURE.sec_url_for_cik(cik)
        if primary_url not in payload_by_url:
            raise ValueError(f"Missing primary SEC Submissions response for CIK {cik}")
        required_urls.add(primary_url)
        payload = payload_by_url[primary_url]
        all_rows.extend(CAPTURE.parallel_submissions(payload, wanted))
        candidate_dates = {filed for candidate in candidates.values() if cik in candidate["ciks"] for filed in candidate["filedDates"]}
        for historical_url in CAPTURE.historical_urls(payload, candidate_dates):
            if historical_url not in payload_by_url:
                raise ValueError(f"Missing expected historical SEC submissions fragment: {historical_url}")
            required_urls.add(historical_url)
            all_rows.extend(CAPTURE.parallel_submissions(payload_by_url[historical_url], wanted))
    if set(response_by_url) != required_urls:
        raise ValueError("Capture contains responses outside the replayed candidate CIK/date scope")
    resolved, unresolved = CAPTURE.resolve_candidates(candidates, all_rows)
    if resolved != manifest.get("records") or unresolved != manifest.get("unresolved"):
        raise ValueError("SEC accession resolution does not replay from captured raw response bytes")
    if len(resolved) != manifest.get("resolvedAccessionCount") or len(unresolved) != manifest.get("unresolvedAccessionCount"):
        raise ValueError("Resolved/unresolved accession counts disagree with the capture manifest")
    if not retrieval_times:
        raise ValueError("Capture has no timestamped SEC raw responses")
    return {
        "status": "SEC_SUBMISSIONS_DATE_CAPTURE_REPLAY_PASSED",
        "generatedAt": datetime.now().astimezone().isoformat(),
        "auditBuilder": {"path": str(Path(__file__).resolve()), "sha256": sha256_file(Path(__file__))},
        "captureManifest": {"path": str(capture_manifest_path), "sha256": sha256_file(capture_manifest_path)},
        "captureContext": {"path": str(context_path), "sha256": context_sha, "execution": execution_context},
        "responseRetrievalWindow": {"first": min(retrieval_times).isoformat(), "last": max(retrieval_times).isoformat()},
        "rawResponseCount": len(raw_items),
        "candidateCounts": CAPTURE.candidate_summary(candidates),
        "resolvedAccessionCount": len(resolved),
        "unresolvedAccessionCount": len(unresolved),
        "resolvedCandidateFactRows": sum(row["candidateFactRows"] for row in resolved),
        "unresolvedReasons": {reason: sum(row.get("reason") == reason for row in unresolved)
                              for reason in sorted({row.get("reason") for row in unresolved})},
        "scopeOnlyCiks": sorted(only_ciks) if only_ciks is not None else None,
        "trainingEligible": False,
        "note": "This verifies current SEC metadata capture and exact-accession mapping only; it does not establish contemporaneous information availability or stock-level outcomes.",
    }


def write_report(report: dict, output: Path) -> None:
    output = output.resolve()
    manifest = Path(str(output) + ".manifest.json")
    if output.exists() or manifest.exists() or Path(str(output) + ".part").exists():
        raise FileExistsError(f"Refusing to overwrite date-capture audit: {output}")
    output.parent.mkdir(parents=True, exist_ok=True)
    temporary = Path(str(output) + ".part")
    temporary.write_text(json.dumps(report, indent=2, ensure_ascii=False, allow_nan=False) + "\n", encoding="utf-8")
    sidecar = {"status": report["status"], "output": {"path": str(output), "bytes": temporary.stat().st_size, "sha256": sha256_file(temporary)}}
    Path(str(manifest) + ".part").write_text(json.dumps(sidecar, indent=2) + "\n", encoding="utf-8")
    temporary.replace(output)
    Path(str(manifest) + ".part").replace(manifest)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--capture-manifest", required=True, type=Path)
    parser.add_argument("--companyfacts", type=Path)
    parser.add_argument("--companyfacts-manifest", type=Path)
    parser.add_argument("--fsds-archives", type=Path)
    parser.add_argument("--fsds-manifest", type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    report = replay(args.capture_manifest, args.companyfacts, args.companyfacts_manifest,
                    args.fsds_archives, args.fsds_manifest)
    write_report(report, args.output)
    print(json.dumps(report, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
