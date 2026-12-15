import gzip
import importlib.util
import json
import sys
import tempfile
import unittest
from pathlib import Path


MODULE_PATH = Path(__file__).resolve().parents[1] / "research" / "download-sec-filing-review.py"
sys.path.insert(0, str(MODULE_PATH.parent))
SPEC = importlib.util.spec_from_file_location("download_sec_filing_review", MODULE_PATH)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class FakeResponse:
    status = 200

    def __init__(self, body):
        self.body = body
        self.headers = {}

    def read(self):
        return self.body

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False


class SecFilingReviewDownloadTests(unittest.TestCase):
    def test_index_keeps_instance_xml_and_excludes_taxonomy_linkbases(self):
        body = json.dumps({"directory": {"item": [
            {"name": "sample-20251231.xml"},
            {"name": "sample-20251231_cal.xml"},
            {"name": "sample-20251231_def.xml"},
            {"name": "sample-20251231_lab.xml"},
            {"name": "sample-20251231_pre.xml"},
            {"name": "FilingSummary.xml"},
            {"name": "R1.xml"},
            {"name": "primary.htm"},
            {"name": "../escape.xml"},
        ]}}).encode()
        self.assertEqual(MODULE.candidate_instance_names(body), ["sample-20251231.xml"])

    def test_report_accessions_are_validated_and_deduplicated(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "report.json"
            path.write_text(json.dumps({"numericCandidateDifferenceExamples": [
                {"cik": "000704440", "accession": "0001161697-17-000357", "form": "10-Q"},
                {"cik": 704440, "accession": "0001161697-17-000357", "form": "10-Q"},
            ]}), encoding="utf-8")
            self.assertEqual(MODULE.report_accessions(path), [{"cik": "704440", "accession": "0001161697-17-000357", "form": "10-Q"}])

    def test_fetch_rejects_non_sec_hosts_before_network(self):
        with self.assertRaisesRegex(ValueError, "Only official HTTPS SEC archive URLs"):
            MODULE.fetch("https://example.com/file.xml", "Research App (analyst@example.com)", opener=lambda *_args, **_kwargs: self.fail("network called"))

    def test_download_writes_hash_manifest_and_refuses_overwrite(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            report = root / "report.json"
            report.write_text(json.dumps({"numericCandidateDifferenceExamples": [
                {"cik": "704440", "accession": "0001161697-17-000357", "form": "10-Q"},
            ]}), encoding="utf-8")
            index = json.dumps({"directory": {"item": [
                {"name": "repr-20170630.xml"},
                {"name": "repr-20170630_cal.xml"},
            ]}}).encode()
            index_gzip = gzip.compress(index)
            calls = []

            def opener(request, timeout=60):
                calls.append((request.full_url, request.get_header("User-agent"), timeout))
                return FakeResponse(index_gzip if request.full_url.endswith("index.json") else b"<xbrli:xbrl></xbrli:xbrl>")

            output = root / "capture"
            result = MODULE.download_review_bundle(report, output, "Research App (analyst@example.com)", opener=opener, pause=lambda _delay: None)
            self.assertEqual(result["status"], "SEC_FILING_XBRL_REVIEW_CAPTURE_COMPLETE")
            self.assertEqual(len(calls), 2)
            self.assertTrue(all(call[1] == "Research App (analyst@example.com)" for call in calls))
            self.assertFalse(any("analyst@example.com" in path.read_text(encoding="utf-8") for path in output.rglob("*.json")))
            instance = output / "cik-704440" / "0001161697-17-000357" / "repr-20170630.xml"
            self.assertEqual(instance.read_bytes(), b"<xbrli:xbrl></xbrli:xbrl>")
            manifest = json.loads((output / "manifest.json").read_text(encoding="utf-8"))
            record = manifest["accessions"][0]["files"][1]
            self.assertEqual(record["sha256"], MODULE.sha256_file(instance))
            with self.assertRaises(FileExistsError):
                MODULE.download_review_bundle(report, output, "Research App (analyst@example.com)", opener=opener, pause=lambda _delay: None)


if __name__ == "__main__":
    unittest.main()
