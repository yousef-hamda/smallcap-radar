import importlib.util
import io
import json
import tempfile
import unittest
import zipfile
from pathlib import Path

MODULE_PATH = Path(__file__).parents[1] / "research" / "build-sec-listing-event-candidates.py"
SPEC = importlib.util.spec_from_file_location("build_sec_listing_event_candidates", MODULE_PATH)
MODULE = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(MODULE)
AUDIT_PATH = Path(__file__).parents[1] / "research" / "audit-sec-listing-event-candidates.py"
AUDIT_SPEC = importlib.util.spec_from_file_location("audit_sec_listing_event_candidates", AUDIT_PATH)
AUDIT = importlib.util.module_from_spec(AUDIT_SPEC)
assert AUDIT_SPEC.loader is not None
AUDIT_SPEC.loader.exec_module(AUDIT)


def make_archive(main_recent=None, supplemental=None, older_ref="CIK0000000001-submissions-001.json"):
    if main_recent is None:
        main_recent = {
            "form": ["8-A", "8-A12B/A", "25", "25-NSE", "8-K"],
            "accessionNumber": [
                "0000000001-20-000001", "0000000001-20-000002", "0000000001-20-000003",
                "0000000001-20-000004", "0000000001-20-000005",
            ],
            "filingDate": ["2020-01-01", "2020-01-02", "2020-01-03", "2020-01-04", "2020-01-05"],
            "acceptanceDateTime": ["20200101120000", "20200102120000", "20200103120000", "20200104120000", "20200105120000"],
            "reportDate": ["", "", "", "", ""],
            "primaryDocument": ["a.htm", "b.htm", "c.htm", "d.htm", "e.htm"],
            "primaryDocDescription": ["A", "B", "C", "D", "E"],
        }
    if supplemental is None:
        supplemental = {
            "form": ["8-A12G"],
            "accessionNumber": ["0000000001-95-000006"],
            "filingDate": ["1995-02-01"],
            "primaryDocument": ["old.htm"],
        }
    main = {
        "cik": "0000000001",
        "name": "Example Issuer",
        "filings": {
            "recent": main_recent,
            "files": [{"name": older_ref, "filingFrom": "1995-01-01", "filingTo": "1995-12-31"}] if older_ref else [],
        },
    }
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("CIK0000000001.json", json.dumps(main))
        archive.writestr("CIK0000000001-submissions-001.json", json.dumps(supplemental))
    return buffer.getvalue()


class BuildSecListingEventCandidatesTests(unittest.TestCase):
    def test_exact_forms_yield_filing_candidates_without_claiming_listing_or_identity(self):
        with tempfile.TemporaryDirectory() as directory:
            archive_path = Path(directory) / "sample.zip"
            archive_path.write_bytes(make_archive())
            result = MODULE.build_candidates(archive_path, "a" * 64)
        rows = result["rows"]
        self.assertEqual(len(rows), 5)
        self.assertEqual({row["form"] for row in rows}, {"8-A", "8-A12B/A", "8-A12G", "25", "25-NSE"})
        self.assertNotIn("8-K", {row["form"] for row in rows})
        self.assertTrue(all(row["trainingEligible"] is False for row in rows))
        self.assertTrue(all(row["assertsActualListing"] is False for row in rows))
        self.assertTrue(all(row["assertsActualDelisting"] is False for row in rows))
        self.assertTrue(all(row["assertsSecurityIdentity"] is False for row in rows))
        self.assertTrue(all(row["issuerCik"] is None and row["securityId"] is None and row["shareClassId"] is None for row in rows))
        self.assertEqual(result["counts"]["expectedOlderHistoryReferences"], 1)
        self.assertEqual(result["counts"]["resolvedOlderHistoryReferences"], 1)
        old = next(row for row in rows if row["form"] == "8-A12G")
        self.assertEqual(old["filingDate"], "1995-02-01")
        self.assertTrue(old["archivesIndexUrl"].startswith("https://www.sec.gov/Archives/edgar/data/1/000000000195000006/"))

    def test_missing_older_file_reference_is_reported_instead_of_hidden(self):
        with tempfile.TemporaryDirectory() as directory:
            archive_path = Path(directory) / "sample.zip"
            archive_path.write_bytes(make_archive(older_ref="CIK0000000001-submissions-999.json"))
            result = MODULE.build_candidates(archive_path, "b" * 64)
        self.assertEqual(result["counts"]["expectedOlderHistoryReferences"], 1)
        self.assertEqual(result["counts"]["missingOlderHistoryReferences"], 1)
        self.assertEqual(result["missingOlderReferences"][0]["reason"], "not_in_bulk_zip")

    def test_same_accession_across_company_histories_preserves_contexts_without_confusing_accession_prefix_with_issuer(self):
        buffer = io.BytesIO()
        first = {
            "cik": "0000000001", "name": "Primary Filing Entity",
            "filings": {"recent": {"form": ["8-A"], "accessionNumber": ["0000000001-20-000001"], "filingDate": ["2020-01-01"], "primaryDocument": ["a.htm"]}, "files": []},
        }
        second = {
            "cik": "0000000002", "name": "Co-Registrant",
            "filings": {"recent": {"form": ["8-A"], "accessionNumber": ["0000000001-20-000001"], "filingDate": ["2020-01-01"], "primaryDocument": ["a.htm"]}, "files": []},
        }
        with zipfile.ZipFile(buffer, "w", compression=zipfile.ZIP_DEFLATED) as archive:
            archive.writestr("CIK0000000001.json", json.dumps(first))
            archive.writestr("CIK0000000002.json", json.dumps(second))
        with tempfile.TemporaryDirectory() as directory:
            archive_path = Path(directory) / "sample.zip"
            archive_path.write_bytes(buffer.getvalue())
            result = MODULE.build_candidates(archive_path, "e" * 64)
        self.assertEqual(len(result["rows"]), 1)
        row = result["rows"][0]
        self.assertEqual(row["accessionPrefixCik"], "0000000001")
        self.assertEqual(row["submissionContextCiks"], ["0000000001", "0000000002"])
        self.assertIsNone(row["issuerCik"])
        self.assertEqual(len(row["source"]["entries"]), 2)
        self.assertTrue(all(entry["submissionContextCikSource"] == "zip_member_filename" for entry in row["source"]["entries"]))
        self.assertEqual(result["counts"]["duplicateAccessionCopies"], 1)
        self.assertEqual(result["counts"]["conflictingDuplicateAccessions"], 0)

    def test_conflicting_duplicate_removal_recomputes_form_counts_from_final_rows(self):
        buffer = io.BytesIO()
        payloads = [
            ("CIK0000000001.json", {
                "cik": "0000000001", "name": "One",
                "filings": {"recent": {"form": ["8-A"], "accessionNumber": ["0000000001-20-000001"], "filingDate": ["2020-01-01"], "primaryDocument": ["a.htm"]}, "files": []},
            }),
            ("CIK0000000002.json", {
                "cik": "0000000002", "name": "Two",
                "filings": {"recent": {"form": ["25"], "accessionNumber": ["0000000001-20-000001"], "filingDate": ["2020-01-01"], "primaryDocument": ["a.htm"]}, "files": []},
            }),
        ]
        with zipfile.ZipFile(buffer, "w", compression=zipfile.ZIP_DEFLATED) as archive:
            for name, payload in payloads:
                archive.writestr(name, json.dumps(payload))
        with tempfile.TemporaryDirectory() as directory:
            archive_path = Path(directory) / "sample.zip"
            archive_path.write_bytes(buffer.getvalue())
            result = MODULE.build_candidates(archive_path, "f" * 64)
        self.assertEqual(result["rows"], [])
        self.assertEqual(result["counts"]["candidateFilings"], 0)
        self.assertEqual(result["counts"]["byForm"], {})
        self.assertEqual(result["counts"]["conflictingDuplicateAccessions"], 1)

    def test_impossible_filing_date_is_quarantined_and_bad_report_date_is_not_parsed(self):
        invalid_filing = {
            "form": ["8-A"], "accessionNumber": ["0000000001-20-000001"],
            "filingDate": ["2026-99-99"],
        }
        with tempfile.TemporaryDirectory() as directory:
            archive_path = Path(directory) / "bad-filing-date.zip"
            archive_path.write_bytes(make_archive(main_recent=invalid_filing, supplemental={"form": [], "accessionNumber": [], "filingDate": []}, older_ref=None))
            rejected = MODULE.build_candidates(archive_path, "1" * 64)
            report_date = {
                "form": ["25"], "accessionNumber": ["0000000001-20-000002"],
                "filingDate": ["2020-01-01"], "reportDate": ["2026-99-99"],
            }
            report_path = Path(directory) / "bad-report-date.zip"
            report_path.write_bytes(make_archive(main_recent=report_date, supplemental={"form": [], "accessionNumber": [], "filingDate": []}, older_ref=None))
            retained = MODULE.build_candidates(report_path, "2" * 64)
        self.assertEqual(rejected["rows"], [])
        self.assertIn("invalid filing date", rejected["invalidMembers"][0]["reason"])
        self.assertIsNone(retained["rows"][0]["reportDate"])
        self.assertEqual(retained["rows"][0]["metadataWarnings"], ["invalid_report_date"])

    def test_column_mismatch_is_quarantined_without_truncating_candidates(self):
        broken = {
            "form": ["8-A", "25"],
            "accessionNumber": ["0000000001-20-000001"],
            "filingDate": ["2020-01-01", "2020-01-02"],
        }
        with tempfile.TemporaryDirectory() as directory:
            archive_path = Path(directory) / "sample.zip"
            archive_path.write_bytes(make_archive(main_recent=broken, supplemental={"form": [], "accessionNumber": [], "filingDate": []}, older_ref=None))
            result = MODULE.build_candidates(archive_path, "c" * 64)
        self.assertEqual(result["rows"], [])
        self.assertEqual(result["counts"]["invalidMemberOrCandidateCount"], 1)
        self.assertIn("different lengths", result["invalidMembers"][0]["reason"])

    def test_unsafe_document_path_is_preserved_as_unavailable_not_linked(self):
        recent = {
            "form": ["25"],
            "accessionNumber": ["0000000001-20-000099"],
            "filingDate": ["2020-01-01"],
            "primaryDocument": ["../escape.htm"],
        }
        with tempfile.TemporaryDirectory() as directory:
            archive_path = Path(directory) / "sample.zip"
            archive_path.write_bytes(make_archive(main_recent=recent, supplemental={"form": [], "accessionNumber": [], "filingDate": []}, older_ref=None))
            result = MODULE.build_candidates(archive_path, "d" * 64)
        row = result["rows"][0]
        self.assertFalse(row["primaryDocumentPathSafe"])
        self.assertIsNone(row["primaryDocumentUrl"])

    def test_artifact_replay_audit_passes_then_detects_modified_jsonl_bytes(self):
        with tempfile.TemporaryDirectory() as directory:
            archive_path = Path(directory) / "submissions.zip"
            archive_path.write_bytes(make_archive())
            archive_hash = MODULE.sha256_file(archive_path)
            Path(str(archive_path) + ".manifest.json").write_text(json.dumps({
                "status": "SEC_SUBMISSIONS_ARCHIVE_VERIFIED",
                "output": {"sha256": archive_hash},
            }))
            output_path = Path(directory) / "candidates.jsonl"
            MODULE.write_artifact(archive_path, output_path)
            report = AUDIT.audit_artifact(output_path)
            self.assertEqual(report["status"], "PASS")
            self.assertFalse(report["trainingEligible"])

            output_path.write_bytes(output_path.read_bytes() + b"{}\n")
            with self.assertRaisesRegex(ValueError, "byte hash mismatch"):
                AUDIT.audit_artifact(output_path)


if __name__ == "__main__":
    unittest.main()
