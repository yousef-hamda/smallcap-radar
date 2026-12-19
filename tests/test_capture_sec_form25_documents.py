from __future__ import annotations

import importlib.util
import hashlib
import io
import json
import os
import shutil
import sys
import tempfile
import time
import urllib.error
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "research"))


def load_script(name: str, filename: str):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).resolve().parents[1] / "research" / filename)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Unable to import {filename}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


capture = load_script("form25_capture_test", "capture-sec-form25-documents.py")
audit = load_script("form25_capture_audit_test", "audit-sec-form25-document-capture.py")


class MockResponse(io.BytesIO):
    status = 200

    def __init__(self, body: bytes, url: str):
        super().__init__(body)
        self.headers = {"Content-Length": str(len(body)), "Content-Encoding": "identity"}
        self.url = url

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        self.close()

    def geturl(self):
        return self.url


def submission(accession: str, form: str = "25-NSE", filename: str = "primary_doc.xml") -> bytes:
    return (f"""<SEC-DOCUMENT>{accession}.txt
ACCESSION NUMBER: {accession}
CONFORMED SUBMISSION TYPE: {form}
<DOCUMENT>
<TYPE>{form}
<SEQUENCE>1
<FILENAME>{filename}
<DESCRIPTION>FORM 25
<TEXT>
<SEC-DOCUMENT-BODY>content</SEC-DOCUMENT-BODY>
</TEXT>
</DOCUMENT>
""").encode("latin-1")


class Form25CaptureTest(unittest.TestCase):
    def setUp(self) -> None:
        self.old_loader = capture.load_pinned_candidates
        self.old_audit_global_loader = audit.load_pinned_candidates
        self.old_audit_loader = audit._CAPTURE.load_pinned_candidates
        self.old_report_hashes = (capture.REPORT_SHA256, capture.REPORT_MANIFEST_SHA256,
                                  audit.REPORT_SHA256, audit.REPORT_MANIFEST_SHA256)
        self.accession = "0000876661-20-000911"
        self.candidate = {
            "accession": self.accession, "form": "25-NSE", "primaryDocument": "xslF25X02/primary_doc.xml",
            "accessionPrefixCik": "876661", "archiveCiks": ["1567892", "876661"],
            "links": [{"eventId": "event", "sourceRowHash": "hash", "issuerCikCandidate": "1567892",
                       "eventDateCandidate": "2020-10-23", "statutoryEffectiveDateCandidate": "2020-10-23",
                       "eventDateOffsetDays": 0, "accessionMatchesQueueSource": True}],
        }
        self.report = {"status": "SEC_FORM25_EFFECTIVE_DATE_CROSSCHECK_DISCOVERY_ONLY"}
        self.report_bytes = b'{"status":"SEC_FORM25_EFFECTIVE_DATE_CROSSCHECK_DISCOVERY_ONLY"}\n'
        report_hash = hashlib.sha256(self.report_bytes).hexdigest()
        manifest_hash = hashlib.sha256(b"synthetic manifest").hexdigest()
        capture.REPORT_SHA256 = audit.REPORT_SHA256 = report_hash
        capture.REPORT_MANIFEST_SHA256 = audit.REPORT_MANIFEST_SHA256 = manifest_hash
        loader = lambda *_args, **_kwargs: (self.report, self.report_bytes, [self.candidate])
        capture.load_pinned_candidates = loader
        audit.load_pinned_candidates = loader
        audit._CAPTURE.load_pinned_candidates = loader
        self.root = Path(tempfile.mkdtemp(prefix="form25-capture-test-", dir=".local-data")).resolve()
        os.chmod(self.root, 0o700)

    def tearDown(self) -> None:
        capture.load_pinned_candidates = self.old_loader
        audit.load_pinned_candidates = self.old_audit_global_loader
        audit._CAPTURE.load_pinned_candidates = self.old_audit_loader
        (capture.REPORT_SHA256, capture.REPORT_MANIFEST_SHA256,
         audit.REPORT_SHA256, audit.REPORT_MANIFEST_SHA256) = self.old_report_hashes
        output = Path(".local-data/research") / f"{self.root.name}-reconciliation.json"
        output.unlink(missing_ok=True)
        Path(str(output) + ".manifest.json").unlink(missing_ok=True)
        shutil.rmtree(self.root, ignore_errors=True)

    def test_falls_back_from_issuer_cik_to_accession_prefix_and_replays(self) -> None:
        called = []

        def opener(request, timeout=60):
            url = request.full_url
            called.append(url)
            if "/data/1567892/" in url:
                raise urllib.error.HTTPError(url, 404, "Not Found", {}, None)
            return MockResponse(submission(self.accession), url)

        result = capture.capture_form25_documents(
            output_root=self.root / "captures", user_agent="SmallCapRadar tests (test@example.com)",
            opener=opener, pause=time.sleep,
        )
        self.assertEqual(result["candidateCount"], 1)
        self.assertEqual(result["capturedSubmissions"], 1)
        self.assertEqual(result["matchedPrimaryDocumentMetadata"], 1)
        self.assertEqual(len(called), 2)
        capture_path = Path(result["destination"])
        manifest = json.loads((capture_path / "manifest.json").read_text())
        row = manifest["records"][0]
        self.assertEqual([item["statusCode"] for item in row["completeSubmission"]["archiveAttempts"]], [404, 200])
        self.assertFalse(manifest["contactStored"])
        self.assertFalse(row["eventVerified"])
        self.assertFalse(row["trainingEligible"])
        self.assertEqual(row["primaryDocumentMatchMethod"], "sec_generated_xsl_path_basename")
        self.assertEqual(os.stat(capture_path / "manifest.json").st_mode & 0o777, 0o600)
        replay = audit.audit_capture(capture_path, self.root / "captures")
        self.assertEqual(replay["status"], "SEC_FORM25_COMPLETE_SUBMISSION_REPLAY_AUDIT_PASSED")
        self.assertEqual(replay["matchedPrimaryDocumentMetadata"], 1)
        output = Path(".local-data/research") / f"{self.root.name}-reconciliation.json"
        audit.write_reconciliation_report(replay, output, capture_path)
        saved = json.loads(output.read_text(encoding="utf-8"))
        self.assertEqual(saved["matches"][0]["matchMethod"], "sec_generated_xsl_path_basename")
        self.assertFalse(saved["semantics"]["trainingEligible"])
        self.assertEqual(os.stat(output).st_mode & 0o777, 0o600)

    def test_wrong_accession_header_aborts_without_publishing_capture(self) -> None:
        bad = submission("0000876661-20-000912")

        def opener(request, timeout=60):
            return MockResponse(bad, request.full_url)

        with self.assertRaisesRegex(ValueError, "header accession does not match"):
            capture.capture_form25_documents(
                output_root=self.root / "captures", user_agent="SmallCapRadar tests (test@example.com)",
                opener=opener, pause=lambda _delay: None,
            )
        output_root = self.root / "captures"
        self.assertEqual(list(output_root.iterdir()), [])

    def test_archive_cik_order_is_issuer_context_then_accession_prefix(self) -> None:
        self.assertEqual(capture.order_archive_ciks(["1567892", "1567892"], "876661"),
                         ["1567892", "876661"])

    def test_symlink_output_root_is_rejected_before_any_directory_write(self) -> None:
        alias = self.root / "capture-alias"
        alias.symlink_to(self.root, target_is_directory=True)
        with self.assertRaisesRegex(ValueError, "symlink capture output root rejected"):
            capture.capture_form25_documents(
                output_root=alias, user_agent="SmallCapRadar tests (test@example.com)",
                opener=lambda *_args, **_kwargs: self.fail("network call must not occur"),
                pause=lambda _delay: None,
            )

    def test_replay_rejects_changed_capture_bytes(self) -> None:
        def opener(request, timeout=60):
            return MockResponse(submission(self.accession), request.full_url)

        result = capture.capture_form25_documents(
            output_root=self.root / "captures", user_agent="SmallCapRadar tests (test@example.com)",
            opener=opener, pause=lambda _delay: None,
        )
        path = Path(result["destination"]) / "filings" / self.accession.replace("-", "") / "complete-submission.txt"
        path.write_bytes(path.read_bytes() + b"tamper")
        with self.assertRaisesRegex(ValueError, "bytes/size/hash mismatch"):
            audit.audit_capture(Path(result["destination"]), self.root / "captures")

    def test_replay_rejects_inconsistent_http_and_captured_file_lineage(self) -> None:
        def opener(request, timeout=60):
            return MockResponse(submission(self.accession), request.full_url)

        result = capture.capture_form25_documents(
            output_root=self.root / "captures", user_agent="SmallCapRadar tests (test@example.com)",
            opener=opener, pause=lambda _delay: None,
        )
        capture_path = Path(result["destination"])
        manifest_path = capture_path / "manifest.json"
        original = json.loads(manifest_path.read_text(encoding="utf-8"))
        mutations = []
        missing_bytes = json.loads(json.dumps(original))
        missing_row = missing_bytes["records"][0]
        missing_row["completeSubmission"]["file"] = None
        missing_row["completeSubmission"]["bytes"] = None
        missing_row["completeSubmission"]["sha256"] = None
        missing_row["submissionHeader"] = None
        missing_row["primaryDocumentMatches"] = []
        missing_row["status"] = "complete_submission_unavailable"
        mutations.append((missing_bytes, "successful SEC HTTP status has no captured submission bytes"))
        file_after_404 = json.loads(json.dumps(original))
        file_after_404["records"][0]["completeSubmission"]["archiveAttempts"][-1]["statusCode"] = 404
        mutations.append((file_after_404, "captured submission bytes lack a final successful HTTP response"))
        off_domain = json.loads(json.dumps(original))
        off_domain["records"][0]["completeSubmission"]["archiveAttempts"][0]["finalUrl"] = "https://example.invalid/capture"
        mutations.append((off_domain, "final response URL differs"))
        impossible_status = json.loads(json.dumps(original))
        impossible_status["records"][0]["completeSubmission"]["archiveAttempts"][0]["statusCode"] = 999
        mutations.append((impossible_status, "impossible SEC HTTP status"))
        for mutated, message in mutations:
            with self.subTest(message=message):
                manifest_path.write_text(json.dumps(mutated), encoding="utf-8")
                with self.assertRaisesRegex(ValueError, message):
                    audit.audit_capture(capture_path, self.root / "captures")
        manifest_path.write_text(json.dumps(original), encoding="utf-8")


if __name__ == "__main__":
    unittest.main()
