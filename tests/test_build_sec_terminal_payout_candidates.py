import csv
import hashlib
import importlib.util
import json
import tempfile
import unittest
from pathlib import Path


SCRIPT = Path(__file__).resolve().parents[1] / 'research' / 'build-sec-terminal-payout-candidates.py'
spec = importlib.util.spec_from_file_location('build_sec_terminal_payout_candidates', SCRIPT)
module = importlib.util.module_from_spec(spec)
assert spec.loader
spec.loader.exec_module(module)


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


class CandidateBuilderTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.queue_root = self.root / 'frozen-queue-fixture'
        self.capture_root = self.root / 'sec-capture-fixture'
        (self.queue_root).mkdir()
        (self.capture_root / 'responses').mkdir(parents=True)
        self.queue_id = self.queue_root.name
        self.rows = [
            {'eventId': 'event-merger', 'sourceRowHash': 'source-a', 'sec_id': 'FIGI-A', 'ticker': 'AAA', 'cik': '123', 'bucket': 'merger', 'delist_date': '2020-01-01', 'sourceStatus': 'method=llm', 'delist_filing_accession': '0000000123-20-000001', 'delist_filing_form': '8-K', 'delist_filing_date': '2020-01-01'},
            {'eventId': 'event-alias', 'sourceRowHash': 'source-b', 'sec_id': 'FIGI-B', 'ticker': 'BBB', 'cik': '000123', 'bucket': 'merger', 'delist_date': '2020-01-01', 'sourceStatus': 'method=llm', 'delist_filing_accession': '', 'delist_filing_form': '', 'delist_filing_date': ''},
            {'eventId': 'event-no-root', 'sourceRowHash': 'source-c', 'sec_id': 'FIGI-C', 'ticker': 'CCC', 'cik': '456', 'bucket': 'merger', 'delist_date': '2020-01-01', 'sourceStatus': 'missing', 'delist_filing_accession': '', 'delist_filing_form': '', 'delist_filing_date': ''},
            {'eventId': 'event-adverse', 'sourceRowHash': 'source-d', 'sec_id': 'FIGI-D', 'ticker': 'DDD', 'cik': '123', 'bucket': 'liquidation', 'delist_date': '2020-01-01', 'sourceStatus': 'shumway', 'delist_filing_accession': '', 'delist_filing_form': '', 'delist_filing_date': ''},
        ]
        self.queue_bytes = self._write_queue()
        self.queue_manifest = {
            'snapshotId': self.queue_id,
            'queueSha256': digest(self.queue_bytes),
            'queueSizeBytes': len(self.queue_bytes),
            'queueRows': len(self.rows),
        }
        (self.queue_root / 'manifest.json').write_text(json.dumps(self.queue_manifest), encoding='utf-8')
        response = {
            'cik': 123,
            'filings': {'recent': {
                'form': ['8-K', 'DEFM14A', '8-K', '8-K', '8-K', '8-K', '25-NSE', '10-K'],
                'filingDate': ['2020-01-01', '2021-02-05', '2018-11-26', '2020-01-02', '2020-01-03', '2021-02-04', '2020-01-01', '2020-01-01'],
                'accessionNumber': ['0000000123-20-000010', '0000000123-21-000010', '0000000123-18-000010', '0000000123-20-000011', '0000000123-20-000012', '0000000123-21-000011', '0000000123-20-000013', '0000000123-20-000014'],
                'primaryDocument': ['deal.htm', 'proxy.htm', 'old.htm', 'bad-item.htm', 'duplicate.htm', 'boundary.htm', 'form25.htm', 'routine.htm'],
                'primaryDocDescription': ['', '', '', '', '', '', '', ''],
                'items': ['2.01,9.01', '', '2.01', '3.01,9.01', '2.01', '1.01', '3.01', ''],
                'reportDate': ['', '', '', '', '', '', '', ''],
                'acceptanceDateTime': ['2020-01-01T17:00:00.000Z'] * 8,
            }},
        }
        self.response_bytes = json.dumps(response, separators=(',', ':')).encode()
        self.response_path = 'responses/CIK0000000123.json'
        (self.capture_root / self.response_path).write_bytes(self.response_bytes)
        response_pin = {
            'path': self.response_path,
            'bytes': len(self.response_bytes),
            'sha256': digest(self.response_bytes),
            'retrievedAt': '2026-10-28T01:00:00.000Z',
            'url': 'https://data.sec.gov/submissions/CIK0000000123.json',
            'response': {'contentType': 'application/json', 'contentEncoding': 'identity'},
        }
        (self.capture_root / f'{self.response_path}.meta.json').write_text(json.dumps(response_pin), encoding='utf-8')
        self.capture_manifest = {
            'status': 'SEC_SUBMISSIONS_DATE_OVERLAY_CAPTURED',
            'generatedAt': '2026-10-28T01:10:00Z',
            'scope': 'Current metadata snapshot for a bounded accession scope.',
            'rawResponses': [response_pin],
            'limitations': ['Not a contemporaneous historical vintage.'],
        }
        manifest_bytes = json.dumps(self.capture_manifest, separators=(',', ':')).encode()
        (self.capture_root / 'manifest.json').write_bytes(manifest_bytes)
        (self.capture_root / 'manifest.json.sha256').write_text(f'{digest(manifest_bytes)}  manifest.json\n', encoding='utf-8')

    def tearDown(self):
        self.temp.cleanup()

    def _write_queue(self):
        target = self.queue_root / 'review-queue.csv'
        fields = list(self.rows[0])
        with target.open('w', encoding='utf-8', newline='') as output:
            writer = csv.DictWriter(output, fieldnames=fields)
            writer.writeheader()
            writer.writerows(self.rows)
        return target.read_bytes()

    def build(self):
        return module.build_report(self.queue_root, self.capture_root, self.queue_id)

    def test_preserves_cases_filters_forms_and_inclusive_date_window(self):
        report = self.build()
        self.assertEqual(report['coverage']['queueRows'], 4)
        self.assertEqual(report['coverage']['rowsWithExactCikRootResponse'], 3)
        self.assertEqual(report['coverage']['rowsWithoutCachedRootResponse'], 1)
        by_id = {case['eventId']: case for case in report['caseRecords']}
        self.assertEqual(len(by_id), 4)
        merger_candidates = by_id['event-merger']['candidateFilings']
        self.assertEqual([c['accession'] for c in merger_candidates], ['0000000123-20-000010', '0000000123-20-000012', '0000000123-21-000011'])
        # Same numeric CIK under a zero-padded alias gets the same pinned response,
        # but remains a separate event case.
        self.assertEqual([c['accession'] for c in by_id['event-alias']['candidateFilings']], [c['accession'] for c in merger_candidates])
        adverse_candidates = by_id['event-adverse']['candidateFilings']
        self.assertEqual([c['accession'] for c in adverse_candidates], ['0000000123-20-000010', '0000000123-20-000012', '0000000123-21-000011'])
        self.assertEqual(by_id['event-no-root']['candidateStatus'], 'NO_CACHED_ROOT_RESPONSE')
        self.assertEqual(by_id['event-no-root']['candidateFilings'], [])
        self.assertNotIn('0000000123-18-000010', [c['accession'] for c in merger_candidates])  # 401 days before
        self.assertNotIn('0000000123-20-000011', [c['accession'] for c in merger_candidates])  # unrelated 3.01 item
        self.assertNotIn('0000000123-20-000013', [c['accession'] for c in merger_candidates])  # Form 25 is excluded
        self.assertNotIn('0000000123-20-000014', [c['accession'] for c in merger_candidates])  # routine 10-K excluded
        candidate = merger_candidates[0]
        self.assertEqual(candidate['dayOffsetFromDelistDate'], 0)
        self.assertEqual(candidate['primaryDocument'], 'deal.htm')
        self.assertEqual(candidate['sourceResponse']['sha256'], digest(self.response_bytes))
        self.assertEqual(candidate['sourceResponse']['retrievedAt'], '2026-10-28T01:00:00.000Z')
        self.assertFalse(candidate['primaryDocumentAvailableLocally'])
        self.assertEqual(candidate['evidenceStatus'], 'ACCESSION_METADATA_ONLY')
        self.assertEqual(report['discoveryStatus'], 'DISCOVERY_ONLY')
        self.assertFalse(report['eventVerified'])
        self.assertFalse(report['trainingEligible'])

    def test_rejects_response_byte_hash_mismatch_before_parsing(self):
        (self.capture_root / self.response_path).write_bytes(self.response_bytes + b' ')
        with self.assertRaisesRegex(module.AuditError, 'pin mismatch'):
            self.build()

    def test_rejects_queue_manifest_hash_mismatch(self):
        (self.queue_root / 'review-queue.csv').write_bytes(self.queue_bytes + b'\n')
        with self.assertRaisesRegex(module.AuditError, 'queue size/SHA-256 pin mismatch'):
            self.build()

    def test_rejects_retrieval_timestamp_sidecar_mismatch(self):
        sidecar = self.capture_root / f'{self.response_path}.meta.json'
        pin = json.loads(sidecar.read_text(encoding='utf-8'))
        pin['retrievedAt'] = '2026-10-27T00:00:00Z'
        sidecar.write_text(json.dumps(pin), encoding='utf-8')
        with self.assertRaisesRegex(module.AuditError, 'sidecar mismatch'):
            self.build()


if __name__ == '__main__':
    unittest.main()
