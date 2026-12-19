import hashlib
import email.utils
import http.client
import importlib.util
import json
import os
import shutil
import tempfile
import unittest
import urllib.error
from pathlib import Path
from datetime import datetime, timedelta, timezone

ROOT = Path(__file__).resolve().parents[1]


def load_module(path: Path, name: str):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    assert spec and spec.loader
    spec.loader.exec_module(module)
    return module


capture = load_module(ROOT / "research/capture-sec-candidate-filings.py", "capture_sec_candidate_filings")
audit = load_module(ROOT / "research/audit-sec-candidate-filings.py", "audit_sec_candidate_filings")


class MockResponse:
    def __init__(self, body: bytes, url: str):
        self.body = body
        self.offset = 0
        self.url = url
        self.status = 200
        self.headers = {"Content-Length": str(len(body)), "Content-Encoding": "identity"}

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False

    def read(self, size=-1):
        if size < 0:
            size = len(self.body) - self.offset
        result = self.body[self.offset:self.offset + size]
        self.offset += len(result)
        return result

    def geturl(self):
        return self.url


class CaptureSecCandidateFilingsTests(unittest.TestCase):
    def setUp(self):
        capture.REPORT_ROOT.mkdir(parents=True, exist_ok=True)
        seed = f"candidate-capture-test-{os.getpid()}-{id(self)}"

        def filing(accession, form, day_offset, filename, items=None):
            return {
                "accession": accession, "form": form, "dayOffsetFromDelistDate": day_offset,
                "items": items or "", "primaryDocument": filename,
                "filingDate": "2025-01-01", "acceptanceDateTime": "2025-01-01T12:00:00.000Z",
                "reportDate": "2025-01-01", "primaryDocumentAvailableLocally": False,
                "sourceResponse": {"path": "responses/CIK0000000001.json", "sha256": "a" * 64,
                    "sizeBytes": 100, "retrievedAt": "2026-10-28T00:00:00.000Z", "url": "https://data.sec.gov/submissions/CIK0000000001.json"},
                "eventVerified": False, "trainingEligible": False,
            }

        def case(event_digit, accession, form, day_offset, filename, items=None):
            event_id = event_digit * 64
            return {
                "eventId": event_id, "sourceRowHash": hashlib.sha256(f"source-{event_digit}".encode()).hexdigest(),
                "sec_id": f"FIGI-{event_digit}", "ticker": f"T{event_digit}", "issuerCik": "1",
                "bucket": "liquidation", "delistDate": "2025-01-11", "sourceDelistingAccession": f"0000000001-24-00000{event_digit}",
                "sourceDelistingFilingDate": "2024-12-01", "sourceDelistingForm": "25-NSE",
                "sourceStatus": "method=unknown", "candidateStatus": "CANDIDATE_ACCESSION_METADATA_ONLY",
                "discoveryStatus": "DISCOVERY_ONLY", "primaryDocumentAvailableLocally": False,
                "eventVerified": False, "trainingEligible": False,
                "candidateFilings": [filing(accession, form, day_offset, filename, items)],
            }

        first_accession = "0000000001-25-000001"
        self.report = {
            "schemaVersion": 1, "status": "SEC_TERMINAL_PAYOUT_CANDIDATE_DISCOVERY_ONLY",
            "eventVerified": False, "trainingEligible": False, "primaryDocumentAvailableLocally": False,
            "candidatePolicy": {"noPayoutInference": True},
            "caseRecords": [
                case("1", first_accession, "8-K", -10, "main.htm", "1.01,2.01"),
                case("2", first_accession, "8-K", 10, "main.htm", "1.01"),
                case("3", "0000000002-25-000002", "S-4", 30, "expected.htm"),
                case("4", "0000000003-25-000003", "8-K/A", -30, "amend.htm", "2.04"),
                case("5", "0000000004-25-000004", "DEFM14A/A", 0, "proxy.htm"),
                case("6", "0000000005-25-000005", "8-K", 31, "late.htm", "1.01"),
                case("7", "0000000006-25-000006", "8-K", 0, "excluded.htm", "5.01"),
                case("8", "0000000007-25-000007", "25-NSE", 0, "notice.htm"),
            ],
        }
        self.report_bytes = (json.dumps(self.report, sort_keys=True, separators=(",", ":")) + "\n").encode()
        self.report_sha = hashlib.sha256(self.report_bytes).hexdigest()
        self.report_path = capture.REPORT_ROOT / f"{self.report_sha}.json"
        self.report_path.write_bytes(self.report_bytes)
        os.chmod(self.report_path, 0o600)
        self.output_temp = tempfile.TemporaryDirectory(prefix="sec-candidate-test-", dir=".local-data")
        self.output = Path(self.output_temp.name).resolve() / "captures"
        self.output.mkdir(mode=0o700)

    def tearDown(self):
        self.report_path.unlink(missing_ok=True)
        self.output_temp.cleanup()

    @staticmethod
    def _submission(accession, form, docs, *, header_accession=None, header_form=None):
        header_accession = header_accession or accession
        header_form = header_form or form
        prefix = (f"<SEC-DOCUMENT>{header_accession}.txt : 20250101\n<SEC-HEADER>\n"
                  f"ACCESSION NUMBER:\t{header_accession}\nCONFORMED SUBMISSION TYPE:\t{header_form}\n</SEC-HEADER>\n")
        blocks = "".join(f"<DOCUMENT>\n<TYPE>{doc_form}\n<SEQUENCE>{i}\n<FILENAME>{filename}\n</DOCUMENT>\n"
                          for i, (doc_form, filename) in enumerate(docs, 1))
        return (prefix + blocks).encode()

    def opener(self, request, timeout=60):
        url = request.full_url
        accession = url.rsplit("/", 1)[-1].removesuffix(".txt")
        if accession == "0000000003-25-000003":
            raise urllib.error.HTTPError(url, 404, "Not Found", {}, None)
        fixtures = {
            "0000000001-25-000001": self._submission("0000000001-25-000001", "8-K", [("8-K", "main.htm")]),
            "0000000002-25-000002": self._submission("0000000002-25-000002", "S-4", [("S-4", "actual.htm")]),
            "0000000004-25-000004": self._submission("0000000004-25-000004", "DEFM14A/A", [("DEFM14A/A", "proxy.htm")]),
        }
        return MockResponse(fixtures[accession], url)

    def test_capture_replays_selection_links_and_primary_filename(self):
        result = capture.capture_candidate_filings(self.report_path, self.output, "CandidateTest (person@example.org)",
            opener=self.opener, pause=lambda _seconds: None, expected_report_sha256=self.report_sha)
        self.assertEqual(result["candidateCount"], 4)
        self.assertEqual(result["eventAccessionLinks"], 5)
        self.assertEqual(result["capturedCompleteSubmissions"], 3)
        self.assertEqual(result["matchedPrimaryDocumentMetadata"], 2)
        self.assertEqual(result["unresolved"], 2)
        report = audit.audit_candidate_capture(result["destination"], self.report_path, self.report_sha)
        self.assertEqual(report["status"], "SEC_PAYOUT_CANDIDATE_CAPTURE_AUDIT_PASSED")
        self.assertEqual(report["sourceEventLinks"], 5)
        self.assertEqual(report["exactPrimaryDocumentMatches"], 2)
        self.assertEqual(report["requestCount"], 4)
        self.assertEqual(report["terminalSettlementTextTriage"]["status"], "DISCOVERY_ONLY_UNREVIEWED")
        self.assertIs(report["terminalSettlementTextTriage"]["evidenceVerified"], False)
        self.assertIsNone(report["terminalSettlementTextTriage"]["terminalProceeds"])
        self.assertIs(report["terminalSettlementTextTriage"]["trainingEligible"], False)
        manifest = json.loads((Path(result["destination"]) / "manifest.json").read_text())
        self.assertEqual(len(manifest["records"][0]["sourceEventLinks"]), 2)
        self.assertEqual(manifest["records"][1]["status"], "primary_document_filename_mismatch")
        self.assertEqual(manifest["records"][2]["status"], "complete_submission_unavailable")
        self.assertEqual(manifest["records"][3]["status"], "candidate_primary_document_matched")
        self.assertFalse(manifest["eventVerified"])
        self.assertFalse(manifest["trainingEligible"])

    def test_rejects_wrong_report_hash_and_path(self):
        with self.assertRaisesRegex(ValueError, "candidate report hash/path mismatch"):
            capture.read_candidate_report(self.report_path, "0" * 64)
        wrong_path = capture.REPORT_ROOT / "wrong-hash.json"
        wrong_path.write_bytes(self.report_bytes)
        try:
            with self.assertRaisesRegex(ValueError, "candidate report hash/path mismatch"):
                capture.read_candidate_report(wrong_path, self.report_sha)
        finally:
            wrong_path.unlink(missing_ok=True)

    def test_supplemental_selector_captures_only_explicit_30day_forms(self):
        report = json.loads(json.dumps(self.report))
        report["caseRecords"].extend([
            {
                **report["caseRecords"][0],
                "eventId": "9" * 64,
                "candidateFilings": [
                    {**report["caseRecords"][0]["candidateFilings"][0],
                     "accession": "0000000008-25-000008", "form": "425", "primaryDocument": "deal.htm"},
                    {**report["caseRecords"][0]["candidateFilings"][0],
                     "accession": "0000000009-25-000009", "form": "SC TO-I", "primaryDocument": "tender.htm"},
                    {**report["caseRecords"][0]["candidateFilings"][0],
                     "accession": "0000000010-25-000010", "form": "8-K", "primaryDocument": "old.htm"},
                ],
            }
        ])
        selected, links = capture.select_report_candidates(
            report, "supplemental-30d", {"0000000008-25-000008"}
        )
        self.assertEqual([row["accession"] for row in selected], ["0000000009-25-000009"])
        self.assertEqual(links, 1)

    def test_per_response_byte_cap_rejects_before_reading_oversized_body_and_cleans_stage(self):
        from unittest.mock import patch

        bodies = []

        def large_response(request, timeout=60):
            body = self._submission("0000000001-25-000001", "8-K", [("8-K", "main.htm")])
            response = MockResponse(body, request.full_url)
            bodies.append(response)
            return response

        with patch.object(capture, "MAX_RESPONSE_BYTES", 32):
            with self.assertRaisesRegex(RuntimeError, "capture limit"):
                capture.capture_candidate_filings(self.report_path, self.output, "CandidateTest (person@example.org)",
                    opener=large_response, pause=lambda _seconds: None, expected_report_sha256=self.report_sha)
        self.assertEqual(bodies[0].offset, 0)
        self.assertEqual(list(self.output.iterdir()), [])

    def test_per_response_stream_cap_rejects_unknown_length_body(self):
        from unittest.mock import patch

        bodies = []

        def unknown_length_response(request, timeout=60):
            accession = request.full_url.rsplit("/", 1)[-1].removesuffix(".txt")
            body = self._submission(accession, "8-K", [("8-K", "main.htm")])
            response = MockResponse(body, request.full_url)
            response.headers.pop("Content-Length")
            bodies.append(response)
            return response

        with patch.object(capture, "MAX_RESPONSE_BYTES", 32):
            with self.assertRaisesRegex(RuntimeError, "capture limit"):
                capture.capture_candidate_filings(self.report_path, self.output, "CandidateTest (person@example.org)",
                    opener=unknown_length_response, pause=lambda _seconds: None, expected_report_sha256=self.report_sha)
        self.assertEqual(bodies[0].offset, 33)
        self.assertEqual(list(self.output.iterdir()), [])

    def test_aggregate_byte_cap_aborts_and_cleans_capture(self):
        from unittest.mock import patch

        requests = []

        def observed_responses(request, timeout=60):
            requests.append(request.full_url)
            return self.opener(request, timeout)

        first = self._submission("0000000001-25-000001", "8-K", [("8-K", "main.htm")])
        with patch.object(capture, "MAX_RESPONSE_BYTES", 10000), patch.object(capture, "MAX_CAPTURE_BYTES", len(first) + 1):
            with self.assertRaisesRegex(RuntimeError, "capture limit"):
                capture.capture_candidate_filings(self.report_path, self.output, "CandidateTest (person@example.org)",
                    opener=observed_responses, pause=lambda _seconds: None, expected_report_sha256=self.report_sha)
        self.assertEqual(len(requests), 2)
        self.assertEqual(list(self.output.iterdir()), [])

    def test_submission_form_mismatch_is_preserved_as_unresolved_and_auditable(self):
        def mismatched(request, timeout=60):
            url = request.full_url
            accession = url.rsplit("/", 1)[-1].removesuffix(".txt")
            if accession == "0000000001-25-000001":
                body = self._submission(accession, "8-K", [("8-K", "main.htm")], header_form="S-4")
                return MockResponse(body, url)
            return self.opener(request, timeout)

        result = capture.capture_candidate_filings(self.report_path, self.output, "CandidateTest (person@example.org)",
            opener=mismatched, pause=lambda _seconds: None, expected_report_sha256=self.report_sha)
        manifest = json.loads((Path(result["destination"]) / "manifest.json").read_text())
        self.assertEqual(manifest["records"][0]["status"], "submission_form_mismatch")
        self.assertEqual(manifest["records"][0]["submissionHeader"]["conformedSubmissionType"], "S-4")
        self.assertFalse(manifest["records"][0]["eventVerified"])
        self.assertFalse(manifest["records"][0]["trainingEligible"])
        audited = audit.audit_candidate_capture(Path(result["destination"]), self.report_path, self.report_sha)
        self.assertEqual(audited["status"], "SEC_PAYOUT_CANDIDATE_CAPTURE_AUDIT_PASSED")
        self.assertEqual(audited["unresolved"], 3)

    def test_submission_accession_mismatch_is_fatal_and_cleans_stage(self):
        def wrong_accession(request, timeout=60):
            url = request.full_url
            accession = url.rsplit("/", 1)[-1].removesuffix(".txt")
            body = self._submission("0000000099-25-999999", "8-K", [("8-K", "main.htm")])
            return MockResponse(body, url)

        with self.assertRaisesRegex(RuntimeError, "header accession does not match requested accession"):
            capture.capture_candidate_filings(self.report_path, self.output, "CandidateTest (person@example.org)",
                opener=wrong_accession, pause=lambda _seconds: None, expected_report_sha256=self.report_sha)
        self.assertEqual(list(self.output.iterdir()), [])

    def test_non_404_http_error_is_fatal_with_accession_and_url(self):
        def forbidden(request, timeout=60):
            raise urllib.error.HTTPError(request.full_url, 403, "Forbidden", {}, None)

        with self.assertRaisesRegex(RuntimeError, r"0000000001-25-000001.*https://www\.sec\.gov/.+\.txt"):
            capture.capture_candidate_filings(self.report_path, self.output, "CandidateTest (person@example.org)",
                opener=forbidden, pause=lambda _seconds: None, expected_report_sha256=self.report_sha)

    def test_retries_transient_sec_503_and_audits_attempt_count(self):
        attempts = {}

        def transient_once(request, timeout=60):
            accession = request.full_url.rsplit("/", 1)[-1].removesuffix(".txt")
            attempts[accession] = attempts.get(accession, 0) + 1
            if accession == "0000000001-25-000001" and attempts[accession] == 1:
                raise urllib.error.HTTPError(request.full_url, 503, "Service Unavailable", {}, None)
            return self.opener(request, timeout)

        result = capture.capture_candidate_filings(self.report_path, self.output, "CandidateTest (person@example.org)",
            opener=transient_once, pause=lambda _seconds: None, expected_report_sha256=self.report_sha)
        self.assertEqual(result["requestCount"], 4)
        self.assertEqual(result["httpRequestCount"], 5)
        audited = audit.audit_candidate_capture(result["destination"], self.report_path, self.report_sha)
        self.assertEqual(audited["httpRequestCount"], 5)
        self.assertEqual(attempts["0000000001-25-000001"], 2)

    def test_retries_interrupted_sec_read_and_audits_attempt_count(self):
        attempts = {}

        def interrupted_once(request, timeout=60):
            accession = request.full_url.rsplit("/", 1)[-1].removesuffix(".txt")
            attempts[accession] = attempts.get(accession, 0) + 1
            if accession == "0000000001-25-000001" and attempts[accession] == 1:
                raise http.client.IncompleteRead(b"partial")
            return self.opener(request, timeout)

        result = capture.capture_candidate_filings(self.report_path, self.output, "CandidateTest (person@example.org)",
            opener=interrupted_once, pause=lambda _seconds: None, expected_report_sha256=self.report_sha)
        self.assertEqual(result["httpRequestCount"], 5)
        audited = audit.audit_candidate_capture(result["destination"], self.report_path, self.report_sha)
        self.assertEqual(audited["httpRequestCount"], 5)
        self.assertEqual(attempts["0000000001-25-000001"], 2)

    def test_archive_path_uses_pinned_source_cik_and_falls_back_across_joint_filer_links(self):
        self.report["caseRecords"][1]["issuerCik"] = "2"
        self.report_bytes = (json.dumps(self.report, sort_keys=True, separators=(",", ":")) + "\n").encode()
        self.report_sha = hashlib.sha256(self.report_bytes).hexdigest()
        self.report_path.unlink()
        self.report_path = capture.REPORT_ROOT / f"{self.report_sha}.json"
        self.report_path.write_bytes(self.report_bytes)
        os.chmod(self.report_path, 0o600)

        def issuer_archive_aware(request, timeout=60):
            url = request.full_url
            accession = url.rsplit("/", 1)[-1].removesuffix(".txt")
            if accession == "0000000001-25-000001" and "/data/1/" in url:
                raise urllib.error.HTTPError(url, 404, "Not Found", {}, None)
            return self.opener(request, timeout)

        result = capture.capture_candidate_filings(self.report_path, self.output, "CandidateTest (person@example.org)",
            opener=issuer_archive_aware, pause=lambda _seconds: None, expected_report_sha256=self.report_sha)
        manifest = json.loads((Path(result["destination"]) / "manifest.json").read_text())
        first = manifest["records"][0]
        self.assertEqual(first["archiveCiks"], ["1", "2"])
        self.assertEqual([item["statusCode"] for item in first["completeSubmission"]["archiveAttempts"]], [404, 200])
        self.assertIn("/data/2/000000000125000001/", first["completeSubmission"]["requestedUrl"])
        replay = audit.audit_candidate_capture(result["destination"], self.report_path, self.report_sha)
        self.assertEqual(replay["httpRequestCount"], 5)

    def test_honors_http_date_retry_after(self):
        calls = {}
        pauses = []
        retry_after = email.utils.format_datetime(datetime.now(timezone.utc) + timedelta(seconds=45), usegmt=True)

        def retry_once(request, timeout=60):
            accession = request.full_url.rsplit("/", 1)[-1].removesuffix(".txt")
            calls[accession] = calls.get(accession, 0) + 1
            if accession == "0000000001-25-000001" and calls[accession] == 1:
                raise urllib.error.HTTPError(request.full_url, 503, "Service Unavailable", {"Retry-After": retry_after}, None)
            return self.opener(request, timeout)

        result = capture.capture_candidate_filings(self.report_path, self.output, "CandidateTest (person@example.org)",
            opener=retry_once, pause=pauses.append, expected_report_sha256=self.report_sha)
        self.assertGreaterEqual(max(pauses), 35)
        self.assertEqual(result["httpRequestCount"], 5)

    def test_shared_accession_attempts_obey_one_cumulative_four_request_budget(self):
        self.report["caseRecords"][1]["issuerCik"] = "2"
        self.report_bytes = (json.dumps(self.report, sort_keys=True, separators=(",", ":")) + "\n").encode()
        self.report_sha = hashlib.sha256(self.report_bytes).hexdigest()
        self.report_path.unlink()
        self.report_path = capture.REPORT_ROOT / f"{self.report_sha}.json"
        self.report_path.write_bytes(self.report_bytes)
        os.chmod(self.report_path, 0o600)
        issued = []

        def retry_forever(request, timeout=60):
            url = request.full_url
            accession = url.rsplit("/", 1)[-1].removesuffix(".txt")
            if accession == "0000000001-25-000001":
                issued.append(url)
                if "/data/1/" in url:
                    raise urllib.error.HTTPError(url, 404, "Not Found", {}, None)
                raise urllib.error.HTTPError(url, 503, "Service Unavailable", {}, None)
            return self.opener(request, timeout)

        with self.assertRaisesRegex(RuntimeError, "HTTP 503 after 3 attempt\\(s\\)"):
            capture.capture_candidate_filings(self.report_path, self.output, "CandidateTest (person@example.org)",
                opener=retry_forever, pause=lambda _seconds: None, expected_report_sha256=self.report_sha)
        self.assertEqual(len(issued), 4)
        self.assertEqual(list(self.output.iterdir()), [])

    def test_auditor_rejects_nonprivate_manifest_file(self):
        result = capture.capture_candidate_filings(self.report_path, self.output, "CandidateTest (person@example.org)",
            opener=self.opener, pause=lambda _seconds: None, expected_report_sha256=self.report_sha)
        manifest_path = Path(result["destination"]) / "manifest.json"
        os.chmod(manifest_path, 0o644)
        with self.assertRaisesRegex(ValueError, "manifest is not private"):
            audit.audit_candidate_capture(result["destination"], self.report_path, self.report_sha)


if __name__ == "__main__":
    unittest.main()
