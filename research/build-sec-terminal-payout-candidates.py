#!/usr/bin/env python3
"""Build offline, metadata-only filing candidates for the frozen terminal queue.

This utility never accesses the network and never treats a candidate accession
as payout evidence. It only reads the pinned queue and locally captured SEC
Submissions root responses whose manifest and response hashes verify.
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
import os
import re
import sys
from datetime import date
from pathlib import Path
from typing import Any


REPO_ROOT = Path(__file__).resolve().parents[1]
LOCAL_ROOT = REPO_ROOT / '.local-data'
QUEUE_SNAPSHOT_ID = '2939fcc9411ba7a24630b1d7cedba0254fdb1fdadae3fc9aa0f6f5afdb11f222'
QUEUE_SNAPSHOT = LOCAL_ROOT / 'research' / 'delist-outcome-snapshots' / QUEUE_SNAPSHOT_ID
SUBMISSIONS_CAPTURE = LOCAL_ROOT / 'sec' / 'sec-submissions-date-capture-2026-10-28-v1'
OUTPUT_ROOT = LOCAL_ROOT / 'research' / 'sec-terminal-payout-candidates'
WINDOW_DAYS = 400

MERGER_FORMS = {
    '8-K', '8-K/A', 'DEFM14A', 'DEFM14A/A', 'PREM14A', 'PREM14A/A',
    'DEFC14A', 'DEFC14A/A', 'DEFA14A', 'DEFA14A/A', 'DEFM14C', 'DEFM14C/A',
    'SC 14D9', 'SC 14D9/A', 'SC TO-T', 'SC TO-T/A', 'SC TO-I', 'SC TO-I/A',
    'SC 13E3', 'SC 13E3/A', 'S-4', 'S-4/A', 'F-4', 'F-4/A', '425',
}
MERGER_8K_ITEMS = {'1.01', '2.01', '5.01'}
ADVERSE_FORMS = {'8-K', '8-K/A'}
ADVERSE_8K_ITEMS = {'1.01', '1.03', '2.01', '2.04'}
UNKNOWN_FORMS = MERGER_FORMS | ADVERSE_FORMS


class AuditError(ValueError):
    """Raised for any missing, unsafe, or unverifiable input artifact."""


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _safe_file(root: Path, relative: str) -> Path:
    if not isinstance(relative, str) or not relative or Path(relative).is_absolute():
        raise AuditError(f'unsafe relative input path: {relative!r}')
    if '\\' in relative or any(part in ('', '.', '..') for part in relative.split('/')):
        raise AuditError(f'unsafe relative input path: {relative!r}')
    root = root.resolve(strict=True)
    candidate = root.joinpath(*relative.split('/'))
    try:
        resolved = candidate.resolve(strict=True)
    except FileNotFoundError as exc:
        raise AuditError(f'missing input file: {relative}') from exc
    if not resolved.is_relative_to(root):
        raise AuditError(f'input escaped its root: {relative}')
    if candidate.is_symlink() or not resolved.is_file():
        raise AuditError(f'input is not a regular non-symlink file: {relative}')
    # Reject a symlink in any intermediate component, too.
    cursor = root
    for part in relative.split('/'):
        cursor = cursor / part
        if cursor.is_symlink():
            raise AuditError(f'symlink in input path: {relative}')
    return resolved


def _read_json(path: Path) -> tuple[dict[str, Any], bytes]:
    try:
        raw = path.read_bytes()
        value = json.loads(raw)
    except (OSError, json.JSONDecodeError) as exc:
        raise AuditError(f'cannot read JSON input {path}: {exc}') from exc
    if not isinstance(value, dict):
        raise AuditError(f'expected JSON object: {path}')
    return value, raw


def _verify_sha_sidecar(manifest_path: Path, manifest_bytes: bytes) -> str:
    sidecar = Path(f'{manifest_path}.sha256')
    try:
        text = sidecar.read_text(encoding='utf-8').strip()
    except OSError as exc:
        raise AuditError(f'missing SEC manifest SHA sidecar: {sidecar}') from exc
    match = re.fullmatch(r'([0-9a-f]{64})(?:\s+\*?manifest\.json)?', text)
    if not match or match.group(1) != _sha256(manifest_bytes):
        raise AuditError('SEC submissions manifest SHA-256 sidecar mismatch')
    return match.group(1)


def _parse_csv(raw: bytes, source: str) -> list[dict[str, str]]:
    try:
        text = raw.decode('utf-8-sig')
        reader = csv.DictReader(text.splitlines())
        if not reader.fieldnames or len(set(reader.fieldnames)) != len(reader.fieldnames):
            raise AuditError(f'invalid queue CSV header: {source}')
        rows = []
        for index, row in enumerate(reader, start=2):
            if None in row or any(value is None for value in row.values()):
                raise AuditError(f'invalid queue CSV row {index}: {source}')
            rows.append({key: value for key, value in row.items()})
        return rows
    except UnicodeDecodeError as exc:
        raise AuditError(f'queue is not UTF-8: {source}') from exc


def _normalize_cik(value: str | int | None) -> str | None:
    if value is None:
        return None
    text = str(value).strip()
    if not text or not text.isdigit():
        return None
    normalized = text.lstrip('0') or '0'
    if len(normalized) > 10:
        return None
    return normalized


def _padded_cik(value: str) -> str:
    return value.zfill(10)


def _event_date(value: str, label: str) -> date:
    try:
        parsed = date.fromisoformat(value)
        if parsed.isoformat() != value:
            raise ValueError('non-canonical date')
        return parsed
    except (TypeError, ValueError) as exc:
        raise AuditError(f'invalid {label}: {value!r}') from exc


def _form_allowed(bucket: str, form: str, items: str) -> bool:
    form = form.strip().upper()
    bucket = bucket.strip().lower()
    normalized_items = {part.strip() for part in (items or '').split(',') if part.strip()}
    if bucket == 'merger':
        if form not in MERGER_FORMS:
            return False
        if form in {'8-K', '8-K/A'}:
            return bool(normalized_items & MERGER_8K_ITEMS)
        return True
    if bucket in {'liquidation', 'compliance_failure'}:
        return form in ADVERSE_FORMS and bool(normalized_items & ADVERSE_8K_ITEMS)
    if bucket == 'unknown':
        if form in {'8-K', '8-K/A'}:
            return bool(normalized_items & (MERGER_8K_ITEMS | ADVERSE_8K_ITEMS))
        return form in UNKNOWN_FORMS - ADVERSE_FORMS
    return False


def _root_response_index(capture_manifest: dict[str, Any]) -> dict[str, dict[str, Any]]:
    raw_responses = capture_manifest.get('rawResponses')
    if not isinstance(raw_responses, list):
        raise AuditError('SEC manifest has no rawResponses pin list')
    index: dict[str, dict[str, Any]] = {}
    for record in raw_responses:
        if not isinstance(record, dict):
            raise AuditError('malformed rawResponses record')
        relative = record.get('path')
        if not isinstance(relative, str):
            raise AuditError('raw response record has no path')
        match = re.fullmatch(r'responses/CIK(\d{10})\.json', relative)
        if not match:
            continue  # Ignore sidecars and paginated submissions-* fragments.
        cik = _normalize_cik(match.group(1))
        if not cik:
            raise AuditError(f'invalid root response CIK path: {relative}')
        if cik in index:
            prior = index[cik]
            if (prior.get('sha256'), prior.get('bytes'), prior.get('retrievedAt')) != (
                record.get('sha256'), record.get('bytes'), record.get('retrievedAt')
            ):
                raise AuditError(f'ambiguous duplicate raw CIK root response: {cik}')
            continue
        index[cik] = record
    return index


def _verified_root_response(capture_root: Path, record: dict[str, Any], cik: str) -> tuple[dict[str, Any], dict[str, Any]]:
    relative = record.get('path')
    path = _safe_file(capture_root, relative)
    try:
        raw = path.read_bytes()
    except OSError as exc:
        raise AuditError(f'cannot read root response {relative}: {exc}') from exc
    if len(raw) != record.get('bytes') or _sha256(raw) != record.get('sha256'):
        raise AuditError(f'raw SEC response pin mismatch: {relative}')
    retrieved_at = record.get('retrievedAt')
    if not isinstance(retrieved_at, str) or not retrieved_at:
        raise AuditError(f'missing retrieval timestamp pin: {relative}')
    url = record.get('url')
    expected_url = f'https://data.sec.gov/submissions/CIK{_padded_cik(cik)}.json'
    if url != expected_url:
        raise AuditError(f'root response URL/CIK mismatch: {relative}')
    sidecar_path = _safe_file(capture_root, f'{relative}.meta.json')
    sidecar, _ = _read_json(sidecar_path)
    if (sidecar.get('path') != relative or sidecar.get('bytes') != len(raw)
        or sidecar.get('sha256') != _sha256(raw) or sidecar.get('retrievedAt') != retrieved_at
        or sidecar.get('url') != url):
        raise AuditError(f'raw response retrieval sidecar mismatch: {relative}')
    try:
        response = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise AuditError(f'malformed SEC root response: {relative}') from exc
    if not isinstance(response, dict) or _normalize_cik(response.get('cik')) != cik:
        raise AuditError(f'root response body CIK mismatch: {relative}')
    return response, {
        'path': relative,
        'sha256': _sha256(raw),
        'sizeBytes': len(raw),
        'retrievedAt': retrieved_at,
        'url': url,
    }


def _candidate_filings(row: dict[str, str], response: dict[str, Any], response_pin: dict[str, Any]) -> list[dict[str, Any]]:
    target = _event_date(row.get('delist_date', ''), 'queue delist_date')
    recent = response.get('filings', {}).get('recent', {})
    if not isinstance(recent, dict):
        raise AuditError(f'SEC recent filings is not an object for CIK {row.get("cik")}')
    fields = ['form', 'filingDate', 'accessionNumber', 'primaryDocument', 'primaryDocDescription', 'items', 'reportDate', 'acceptanceDateTime']
    arrays = {key: recent.get(key, []) for key in fields}
    if any(not isinstance(value, list) for value in arrays.values()):
        raise AuditError(f'SEC recent filing arrays malformed for CIK {row.get("cik")}')
    lengths = [len(value) for value in arrays.values()]
    if len(set(lengths)) > 1:
        raise AuditError(f'SEC recent filing arrays have inconsistent lengths for CIK {row.get("cik")}')
    found: dict[str, dict[str, Any]] = {}
    for index in range(lengths[0] if lengths else 0):
        form = arrays['form'][index] or ''
        filing_date = arrays['filingDate'][index] or ''
        accession = arrays['accessionNumber'][index] or ''
        if not re.fullmatch(r'\d{4}-\d{2}-\d{2}', filing_date):
            continue
        candidate_date = _event_date(filing_date, 'SEC filingDate')
        day_offset = (candidate_date - target).days
        if abs(day_offset) > WINDOW_DAYS:
            continue
        if not _form_allowed(row.get('bucket', ''), form, arrays['items'][index] or ''):
            continue
        if not re.fullmatch(r'\d{10}-\d{2}-\d{6}', accession):
            continue
        candidate = {
            'form': form,
            'filingDate': filing_date,
            'dayOffsetFromDelistDate': day_offset,
            'accession': accession,
            'primaryDocument': arrays['primaryDocument'][index] or None,
            'primaryDocDescription': arrays['primaryDocDescription'][index] or None,
            'items': arrays['items'][index] or None,
            'reportDate': arrays['reportDate'][index] or None,
            'acceptanceDateTime': arrays['acceptanceDateTime'][index] or None,
            'sourceResponse': response_pin,
            'primaryDocumentAvailableLocally': False,
            'evidenceStatus': 'ACCESSION_METADATA_ONLY',
            'eventVerified': False,
            'trainingEligible': False,
        }
        # Deduplicate any duplicate accession aliases in SEC's recent arrays,
        # retaining the deterministic first record.
        found.setdefault(accession, candidate)
    return sorted(found.values(), key=lambda c: (c['filingDate'], c['accession'], c['form']))


def build_report(
    queue_snapshot: Path = QUEUE_SNAPSHOT,
    submissions_capture: Path = SUBMISSIONS_CAPTURE,
    expected_queue_snapshot_id: str = QUEUE_SNAPSHOT_ID,
) -> dict[str, Any]:
    queue_snapshot = Path(queue_snapshot).resolve(strict=True)
    capture_root = Path(submissions_capture).resolve(strict=True)
    if Path(queue_snapshot).is_symlink() or Path(submissions_capture).is_symlink():
        raise AuditError('queue snapshot and SEC capture roots must not be symlinks')
    if queue_snapshot.name != expected_queue_snapshot_id:
        raise AuditError('queue snapshot directory is not the expected frozen snapshot')

    queue_manifest_path = _safe_file(queue_snapshot, 'manifest.json')
    queue_manifest, _ = _read_json(queue_manifest_path)
    if queue_manifest.get('snapshotId') != expected_queue_snapshot_id:
        raise AuditError('queue snapshot manifest ID mismatch')
    queue_raw = _safe_file(queue_snapshot, 'review-queue.csv').read_bytes()
    if len(queue_raw) != queue_manifest.get('queueSizeBytes') or _sha256(queue_raw) != queue_manifest.get('queueSha256'):
        raise AuditError('frozen queue size/SHA-256 pin mismatch')
    cases = _parse_csv(queue_raw, 'review-queue.csv')
    if len(cases) != queue_manifest.get('queueRows'):
        raise AuditError('frozen queue row count does not match its manifest')

    submissions_manifest_path = _safe_file(capture_root, 'manifest.json')
    capture_manifest, manifest_raw = _read_json(submissions_manifest_path)
    manifest_sha = _verify_sha_sidecar(submissions_manifest_path, manifest_raw)
    if capture_manifest.get('status') != 'SEC_SUBMISSIONS_OVERLAY_CAPTURED' and capture_manifest.get('status') != 'SEC_SUBMISSIONS_DATE_OVERLAY_CAPTURED':
        raise AuditError(f'unexpected SEC submissions capture status: {capture_manifest.get("status")}')
    capture_scope = capture_manifest.get('scope', '')
    root_index = _root_response_index(capture_manifest)

    results = []
    parsed_responses: dict[str, tuple[dict[str, Any], dict[str, Any]]] = {}
    for row in cases:
        cik = _normalize_cik(row.get('cik'))
        source_row = {
            'eventId': row.get('eventId'),
            'sourceRowHash': row.get('sourceRowHash'),
            'sec_id': row.get('sec_id'),
            'ticker': row.get('ticker'),
            'issuerCik': row.get('cik') or None,
            'bucket': row.get('bucket'),
            'delistDate': row.get('delist_date') or None,
            'sourceStatus': row.get('sourceStatus'),
            'sourceDelistingAccession': row.get('delist_filing_accession') or None,
            'sourceDelistingForm': row.get('delist_filing_form') or None,
            'sourceDelistingFilingDate': row.get('delist_filing_date') or None,
        }
        candidates: list[dict[str, Any]] = []
        response_pin = None
        if not cik:
            status = 'NO_VALID_QUEUE_CIK'
        elif cik not in root_index:
            status = 'NO_CACHED_ROOT_RESPONSE'
        else:
            if cik not in parsed_responses:
                parsed_responses[cik] = _verified_root_response(capture_root, root_index[cik], cik)
            response, response_pin = parsed_responses[cik]
            candidates = _candidate_filings(row, response, response_pin)
            status = 'CANDIDATE_ACCESSION_METADATA_ONLY' if candidates else 'NO_RELEVANT_FORM_WITHIN_WINDOW'
        results.append({
            **source_row,
            'candidateStatus': status,
            'rootResponse': response_pin,
            'candidateFilings': candidates,
            'primaryDocumentAvailableLocally': False,
            'discoveryStatus': 'DISCOVERY_ONLY',
            'eventVerified': False,
            'trainingEligible': False,
        })

    reports_with_candidates = sum(bool(case['candidateFilings']) for case in results)
    reports_with_response = sum(case['rootResponse'] is not None for case in results)
    return {
        'schemaVersion': 1,
        'status': 'SEC_TERMINAL_PAYOUT_CANDIDATE_DISCOVERY_ONLY',
        'queueSnapshot': {
            'snapshotId': expected_queue_snapshot_id,
            'path': str(queue_snapshot),
            'queueSha256': queue_manifest['queueSha256'],
            'queueSizeBytes': len(queue_raw),
            'queueRows': len(cases),
        },
        'submissionsCapture': {
            'path': str(capture_root),
            'manifestSha256': manifest_sha,
            'generatedAt': capture_manifest.get('generatedAt'),
            'status': capture_manifest.get('status'),
            'scope': capture_scope,
            'rawResponseRootCount': len(root_index),
            'metadataVintageOnly': True,
            'pointInTimeComplete': False,
            'limitations': capture_manifest.get('limitations', []),
        },
        'candidatePolicy': {
            'windowDaysBeforeAndAfterDelistDate': WINDOW_DAYS,
            'formsByBucket': {
                'merger': sorted(MERGER_FORMS),
                'merger8KItems': sorted(MERGER_8K_ITEMS),
                'liquidationAndComplianceFailure': sorted(ADVERSE_FORMS),
                'liquidationAndComplianceFailure8KItems': sorted(ADVERSE_8K_ITEMS),
                'unknown': sorted(UNKNOWN_FORMS),
                'excluded': ['25', '25-NSE'],
            },
            'formAndDateMetadataAreDiscoveryHintsOnly': True,
            'noPayoutInference': True,
            'noNetworkRequests': True,
        },
        'coverage': {
            'queueRows': len(results),
            'rowsWithExactCikRootResponse': reports_with_response,
            'rowsWithCandidateAccessions': reports_with_candidates,
            'candidateCaseFilingLinks': sum(len(case['candidateFilings']) for case in results),
            'distinctCandidateAccessions': len({
                candidate['accession']
                for case in results
                for candidate in case['candidateFilings']
            }),
            'rowsWithoutCachedRootResponse': sum(case['candidateStatus'] == 'NO_CACHED_ROOT_RESPONSE' for case in results),
            'rowsWithoutCandidates': sum(not case['candidateFilings'] for case in results),
        },
        'caseRecords': results,
        'primaryDocumentAvailableLocally': False,
        'discoveryStatus': 'DISCOVERY_ONLY',
        'eventVerified': False,
        'trainingEligible': False,
    }


def write_immutable_report(report: dict[str, Any], output_root: Path = OUTPUT_ROOT) -> Path:
    output_root = Path(output_root).resolve()
    if not output_root.is_relative_to(LOCAL_ROOT.resolve()):
        raise AuditError('report output must stay under .local-data')
    payload = json.dumps(report, ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode('utf-8') + b'\n'
    digest = _sha256(payload)
    output_root.mkdir(parents=True, exist_ok=True)
    destination = output_root / f'{digest}.json'
    try:
        fd = os.open(destination, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        if destination.read_bytes() != payload:
            raise AuditError('immutable report exists with different bytes')
        return destination
    with os.fdopen(fd, 'wb') as output:
        output.write(payload)
        output.flush()
        os.fsync(output.fileno())
    return destination


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--queue-snapshot', type=Path, default=QUEUE_SNAPSHOT)
    parser.add_argument('--submissions-capture', type=Path, default=SUBMISSIONS_CAPTURE)
    parser.add_argument('--output-root', type=Path, default=OUTPUT_ROOT)
    args = parser.parse_args(argv)
    try:
        report = build_report(args.queue_snapshot, args.submissions_capture)
        destination = write_immutable_report(report, args.output_root)
    except (AuditError, OSError, json.JSONDecodeError) as exc:
        print(f'candidate discovery failed: {exc}', file=sys.stderr)
        return 1
    print(json.dumps({'path': str(destination), 'sha256': destination.stem, 'coverage': report['coverage']}, indent=2))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
