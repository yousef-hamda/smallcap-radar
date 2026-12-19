import csv
import hashlib
import importlib.util
import io
import json
import os
import re
import tempfile
import unittest
import urllib.error
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def load_module(path: Path, name: str):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    assert spec and spec.loader
    spec.loader.exec_module(module)
    return module


capture = load_module(ROOT / "research/capture-sec-terminal-filings.py", "capture_sec_terminal_filings")
audit = load_module(ROOT / "research/audit-sec-terminal-filings.py", "audit_sec_terminal_filings")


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


class CaptureSecTerminalFilingsTests(unittest.TestCase):
    def setUp(self):
        Path(".local-data").mkdir(exist_ok=True)
        self.temp = tempfile.TemporaryDirectory(prefix="terminal-sec-test-", dir=".local-data")
        self.root = Path(self.temp.name).resolve()
        self.snapshot = self.root / "snapshot-abc123"
        self.snapshot.mkdir(mode=0o700)
        self.rows = [
            {"eventId": "1" * 64, "sourceRowHash": "a" * 64, "sec_id": "FIGI-1", "delist_date": "2020-01-01", "ticker": "AAA", "cik": "1000000", "bucket": "liquidation", "delist_filing_form": "8-K", "delist_filing_accession": "0001000000-20-000001", "eventVerified": "false", "trainingEligible": "false"},
            {"eventId": "2" * 64, "sourceRowHash": "b" * 64, "sec_id": "FIGI-2", "delist_date": "2020-02-01", "ticker": "BBB", "cik": "1000001", "bucket": "unknown", "delist_filing_form": "8-K", "delist_filing_accession": "0001000001-20-000002", "eventVerified": "false", "trainingEligible": "false"},
            {"eventId": "3" * 64, "sourceRowHash": "c" * 64, "sec_id": "FIGI-3", "delist_date": "2020-03-01", "ticker": "CCC", "cik": "1000002", "bucket": "bankrupt", "delist_filing_form": "25-NSE", "delist_filing_accession": "0001000002-20-000003", "eventVerified": "false", "trainingEligible": "false"},
            {"eventId": "4" * 64, "sourceRowHash": "d" * 64, "sec_id": "FIGI-4", "delist_date": "2020-04-01", "ticker": "DDD", "cik": "1000003", "bucket": "liquidation", "delist_filing_form": "", "delist_filing_accession": "", "eventVerified": "false", "trainingEligible": "false"},
            {"eventId": "5" * 64, "sourceRowHash": "e" * 64, "sec_id": "FIGI-5", "delist_date": "2020-05-01", "ticker": "EEE", "cik": "1000004", "bucket": "merger", "delist_filing_form": "8-K", "delist_filing_accession": "0001000004-20-000005", "eventVerified": "false", "trainingEligible": "false"},
            {"eventId": "6" * 64, "sourceRowHash": "f" * 64, "sec_id": "FIGI-6", "delist_date": "2020-06-01", "ticker": "FFF", "cik": "1000006", "bucket": "liquidation", "delist_filing_form": "8-K", "delist_filing_accession": "0001000006-20-000006", "eventVerified": "false", "trainingEligible": "false"},
            {"eventId": "7" * 64, "sourceRowHash": "7" * 64, "sec_id": "FIGI-7", "delist_date": "2020-07-01", "ticker": "GGG", "cik": "1000007", "bucket": "bankrupt", "delist_filing_form": "8-K", "delist_filing_accession": "0001000007-20-000007", "eventVerified": "false", "trainingEligible": "false"},
            {"eventId": "8" * 64, "sourceRowHash": "8" * 64, "sec_id": "FIGI-8", "delist_date": "2020-08-01", "ticker": "HHH", "cik": "1000008", "bucket": "unknown", "delist_filing_form": "8-K", "delist_filing_accession": "0001000008-20-000008", "eventVerified": "false", "trainingEligible": "false"},
        ]
        queue_buffer = io.StringIO()
        writer = csv.DictWriter(queue_buffer, fieldnames=list(self.rows[0]))
        writer.writeheader()
        writer.writerows(self.rows)
        self.queue_bytes = queue_buffer.getvalue().encode()
        output_bytes = b"sec_id,delist_date\nFIGI-1,2020-01-01\n"
        (self.snapshot / "review-queue.csv").write_bytes(self.queue_bytes)
        (self.snapshot / "delistings.csv").write_bytes(output_bytes)
        utility_path = ROOT / "research/delist-outcome-review-queue.mjs"
        utility_bytes = utility_path.read_bytes()
        manifest = {
            "schemaVersion": 1,
            "snapshotId": self.snapshot.name,
            "queueSha256": hashlib.sha256(self.queue_bytes).hexdigest(),
            "queueSizeBytes": len(self.queue_bytes),
            "queueRows": len(self.rows),
            "policy": "Review queue only; source rows are not adjudicated and are never considered verified.",
            "outputSnapshot": [{"path": "delistings.csv", "sizeBytes": len(output_bytes), "sha256": hashlib.sha256(output_bytes).hexdigest()}],
            "sourceInputs": [],
            "utility": {"path": "research/delist-outcome-review-queue.mjs", "sizeBytes": len(utility_bytes), "sha256": hashlib.sha256(utility_bytes).hexdigest()},
        }
        (self.snapshot / "manifest.json").write_text(json.dumps(manifest))
        self.output = self.root / "captures"
        self.output.mkdir(mode=0o700)

    def tearDown(self):
        self.temp.cleanup()

    def fake_opener(self, request, timeout=60):
        url = request.full_url
        filename = url.rsplit("/", 1)[-1]
        if not filename.endswith(".txt"):
            raise AssertionError("expected a complete-submission text file")
        accession = filename.removesuffix(".txt")
        if not re.fullmatch(r"\d{10}-\d{2}-\d{6}", accession):
            raise AssertionError("SEC complete-submission filename must preserve accession dashes")
        compact_accession = accession.replace("-", "")
        if compact_accession == "000100000620000006":
            raise urllib.error.HTTPError(url, 404, "Not Found", {}, None)
        submissions = {
            "000100000020000001": b"""<DOCUMENT>
<TYPE>8-K
<SEQUENCE>1
<FILENAME>aaa-8k.htm
<DESCRIPTION>FORM 8-K
<TEXT>example
</TEXT>
</DOCUMENT>
<DOCUMENT>
<TYPE>EX-10
<SEQUENCE>2
<FILENAME>ex10.htm
<DESCRIPTION>EXHIBIT
<TEXT>example
</TEXT>
</DOCUMENT>
</SEC-DOCUMENT>""",
            "000100000120000002": b"""<DOCUMENT>
<TYPE>EX-99
<SEQUENCE>1
<FILENAME>only-exhibit.htm
<DESCRIPTION>EXHIBIT
</DOCUMENT>""",
            "000100000220000003": b"""<DOCUMENT>
<TYPE>25-NSE
<SEQUENCE>1
<FILENAME>primary_doc.xml
<DESCRIPTION>PRIMARY DOCUMENT
</DOCUMENT>
<DOCUMENT>
<TYPE>25-NSE
<SEQUENCE>2
<FILENAME>ruleprovisionnotice.htm
<DESCRIPTION>NOTICE
</DOCUMENT>""",
            "000100000720000007": b"""<DOCUMENT>
<TYPE>8-K
<SEQUENCE>1
<DESCRIPTION>NO FILENAME FIELD
</DOCUMENT>""",
            "000100000820000008": b"""<DOCUMENT>
<TYPE>8-K
<SEQUENCE>1
<FILENAME>last-8k.htm
<DESCRIPTION>FORM 8-K
</DOCUMENT>""",
        }
        accessions = {
            "000100000020000001": "0001000000-20-000001",
            "000100000120000002": "0001000001-20-000002",
            "000100000220000003": "0001000002-20-000003",
            "000100000720000007": "0001000007-20-000007",
            "000100000820000008": "0001000008-20-000008",
        }
        forms = {
            "000100000020000001": "8-K", "000100000120000002": "8-K",
            "000100000220000003": "25-NSE", "000100000720000007": "8-K",
            "000100000820000008": "8-K",
        }
        accession_header = accessions[compact_accession]
        header = (f"<SEC-DOCUMENT>{accession_header}.txt : 20201001\n"
                  f"<SEC-HEADER>\nACCESSION NUMBER:\t{accession_header}\n"
                  f"CONFORMED SUBMISSION TYPE:\t{forms[compact_accession]}\n</SEC-HEADER>\n").encode()
        body = header + submissions[compact_accession]
        return MockResponse(body, url)

    def test_capture_and_offline_audit_preserve_unresolved_cases(self):
        result = capture.capture_terminal_filings(self.snapshot, self.output, "Research Tool (person@example.org)", opener=self.fake_opener, pause=lambda _seconds: None)
        self.assertEqual(result["candidates"], 6)
        self.assertEqual(result["captured"], 5)
        self.assertEqual(result["matchedPrimaryDocumentMetadata"], 2)
        self.assertEqual(result["unresolved"], 5)  # four unresolved SEC outcomes + one malformed queue case
        report = audit.audit_capture(Path(result["destination"]), self.snapshot)
        self.assertEqual(report["status"], "SEC_TERMINAL_COMPLETE_SUBMISSION_AUDIT_PASSED")
        self.assertEqual(report["capturedCompleteSubmissions"], 5)
        self.assertEqual(report["uniqueTypeFilenameMatches"], 2)
        self.assertEqual(report["unresolvedCases"], 5)
        self.assertEqual(report["requestCount"], 6)
        manifest = json.loads((Path(result["destination"]) / "manifest.json").read_text())
        self.assertEqual(manifest["records"][0]["status"], "primary_document_type_matched")
        self.assertEqual(manifest["records"][1]["status"], "primary_document_not_found")
        self.assertEqual(manifest["records"][2]["status"], "primary_document_ambiguous")
        self.assertEqual(manifest["records"][2]["primaryDocumentMatches"][0]["filename"], "primary_doc.xml")
        self.assertEqual(manifest["records"][2]["primaryDocumentMatches"][1]["filename"], "ruleprovisionnotice.htm")
        self.assertEqual(manifest["records"][3]["status"], "complete_submission_unavailable")
        self.assertEqual(manifest["records"][3]["completeSubmission"]["statusCode"], 404)
        self.assertIsNone(manifest["records"][3]["completeSubmission"]["bytes"])
        self.assertEqual(manifest["records"][0]["submissionHeader"], {
            "secDocumentAccession": "0001000000-20-000001",
            "accessionNumber": "0001000000-20-000001",
            "conformedSubmissionType": "8-K",
        })
        self.assertEqual(manifest["records"][5]["status"], "primary_document_type_matched")
        self.assertEqual(manifest["records"][4]["status"], "primary_document_metadata_incomplete")
        self.assertEqual(manifest["excludedCases"][0]["reason"], "invalid_or_missing_accession+form")
        self.assertFalse(manifest["eventVerified"])
        self.assertFalse(manifest["trainingEligible"])

    def test_capture_rejects_bad_user_agent_and_symlinked_review_snapshot(self):
        with self.assertRaises(ValueError):
            capture.capture_terminal_filings(self.snapshot, self.output, "unmonitored", opener=self.fake_opener, pause=lambda _seconds: None)
        link = self.root / "snapshot-link"
        link.symlink_to(self.snapshot, target_is_directory=True)
        with self.assertRaises(ValueError):
            capture.capture_terminal_filings(link, self.output, "Research Tool (person@example.org)", opener=self.fake_opener, pause=lambda _seconds: None)

    def test_capture_rejects_queue_mutation_and_out_of_workspace_target(self):
        with self.assertRaisesRegex(ValueError, "child of .local-data"):
            capture.capture_terminal_filings(self.snapshot, Path(tempfile.gettempdir()) / "outside-sec-capture", "Research Tool (person@example.org)", opener=self.fake_opener, pause=lambda _seconds: None)
        (self.snapshot / "review-queue.csv").write_bytes(self.queue_bytes + b"\n")
        with self.assertRaisesRegex(ValueError, "queue bytes"):
            capture.capture_terminal_filings(self.snapshot, self.output, "Research Tool (person@example.org)", opener=self.fake_opener, pause=lambda _seconds: None)

    def test_non_404_errors_are_fatal_with_accession_and_url_context(self):
        def forbidden(request, timeout=60):
            raise urllib.error.HTTPError(request.full_url, 403, "Forbidden", {}, None)

        with self.assertRaisesRegex(RuntimeError, r"0001000000-20-000001.*https://www\.sec\.gov/.+\.txt"):
            capture.capture_terminal_filings(self.snapshot, self.output, "Research Tool (person@example.org)", opener=forbidden, pause=lambda _seconds: None)

    def test_sec_index_type_text_gif_is_not_used_as_primary_form_type(self):
        index_fixture = {"directory": {"item": [
            {"name": "primary_doc.xml", "type": "text.gif"},
            {"name": "ruleprovisionnotice.htm", "type": "text.gif"},
        ]}}
        self.assertTrue(all(item["type"] == "text.gif" for item in index_fixture["directory"]["item"]))
        submission = b"<DOCUMENT>\n<TYPE>25-NSE\n<FILENAME>primary_doc.xml\n</DOCUMENT>"
        self.assertEqual(capture.matching_primary_documents(submission, "25-NSE"), [
            {"type": "25-NSE", "sequence": "", "filename": "primary_doc.xml", "description": ""},
        ])

    def test_complete_submission_header_rejects_accession_and_form_mismatches(self):
        accession = "0001000000-20-000001"
        body = (f"<SEC-DOCUMENT>{accession}.txt : 20201001\n<SEC-HEADER>\n"
                f"ACCESSION NUMBER:\t{accession}\nCONFORMED SUBMISSION TYPE:\t25-NSE\n</SEC-HEADER>\n"
                "<DOCUMENT>\n<TYPE>8-K\n<FILENAME>main.htm\n</DOCUMENT>\n").encode()
        with self.assertRaisesRegex(ValueError, "header form does not match"):
            capture.validate_complete_submission_header(body, accession, "8-K")
        with self.assertRaisesRegex(ValueError, "header accession does not match"):
            capture.validate_complete_submission_header(body, "0001000000-20-000002", "25-NSE")

    def test_complete_submission_header_accepts_sec_forms_with_internal_spaces(self):
        accession = "0001193125-10-119996"
        body = (f"<SEC-DOCUMENT>{accession}.txt : 20100514\n<SEC-HEADER>\n"
                f"ACCESSION NUMBER:\t{accession}\nCONFORMED SUBMISSION TYPE:\tSC 14D9/A\n</SEC-HEADER>\n"
                "<DOCUMENT>\n<TYPE>SC 14D9/A\n<FILENAME>dsc14d9a.htm\n</DOCUMENT>\n").encode()
        header = capture.validate_complete_submission_header(body, accession, "SC 14D9/A")
        self.assertEqual(header["conformedSubmissionType"], "SC 14D9/A")
        self.assertEqual(capture.matching_primary_documents(body, "SC 14D9/A")[0]["filename"], "dsc14d9a.htm")


if __name__ == "__main__":
    unittest.main()
