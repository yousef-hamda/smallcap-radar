import csv
import gzip
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("sec_fsds_pit", ROOT / "research" / "sec-fsds-pit.py")
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)
DOWNLOAD_SPEC = importlib.util.spec_from_file_location("download_sec_fsds", ROOT / "research" / "download-sec-fsds.py")
DOWNLOAD_MODULE = importlib.util.module_from_spec(DOWNLOAD_SPEC)
DOWNLOAD_SPEC.loader.exec_module(DOWNLOAD_MODULE)
AUDIT_SPEC = importlib.util.spec_from_file_location("audit_sec_fsds_pit", ROOT / "research" / "audit-sec-fsds-pit.py")
AUDIT_MODULE = importlib.util.module_from_spec(AUDIT_SPEC)
AUDIT_SPEC.loader.exec_module(AUDIT_MODULE)
COMPANYFACTS_DL_SPEC = importlib.util.spec_from_file_location("download_sec_companyfacts", ROOT / "research" / "download-sec-companyfacts.py")
COMPANYFACTS_DL_MODULE = importlib.util.module_from_spec(COMPANYFACTS_DL_SPEC)
COMPANYFACTS_DL_SPEC.loader.exec_module(COMPANYFACTS_DL_MODULE)
FUNDAMENTALS_SPEC = importlib.util.spec_from_file_location("build_sec_pit_issuer_fundamentals", ROOT / "research" / "build-sec-pit-issuer-fundamentals.py")
FUNDAMENTALS_MODULE = importlib.util.module_from_spec(FUNDAMENTALS_SPEC)
FUNDAMENTALS_SPEC.loader.exec_module(FUNDAMENTALS_MODULE)
FEATURE_EVENTS_SPEC = importlib.util.spec_from_file_location("build_sec_pit_issuer_feature_events", ROOT / "research" / "build-sec-pit-issuer-feature-events.py")
FEATURE_EVENTS_MODULE = importlib.util.module_from_spec(FEATURE_EVENTS_SPEC)
FEATURE_EVENTS_SPEC.loader.exec_module(FEATURE_EVENTS_MODULE)
FEATURE_AUDIT_SPEC = importlib.util.spec_from_file_location("audit_sec_pit_issuer_feature_events", ROOT / "research" / "audit-sec-pit-issuer-feature-events.py")
FEATURE_AUDIT_MODULE = importlib.util.module_from_spec(FEATURE_AUDIT_SPEC)
FEATURE_AUDIT_SPEC.loader.exec_module(FEATURE_AUDIT_MODULE)
RECONCILE_SPEC = importlib.util.spec_from_file_location("reconcile_sec_companyfacts_fsds", ROOT / "research" / "reconcile-sec-companyfacts-fsds.py")
RECONCILE_MODULE = importlib.util.module_from_spec(RECONCILE_SPEC)
RECONCILE_SPEC.loader.exec_module(RECONCILE_MODULE)


def tsv(headers, rows):
    output = ["\t".join(headers)]
    for row in rows:
        output.append("\t".join(str(row.get(header, "")) for header in headers))
    return "\n".join(output) + "\n"


def make_zip(path, sub_rows, num_rows, include_segments=True):
    sub_headers = ["adsh", "cik", "name", "sic", "afs", "form", "period", "fy", "fp", "filed", "accepted", "prevrpt"]
    num_headers = ["adsh", "tag", "version", "ddate", "qtrs", "uom"]
    if include_segments:
        num_headers.append("segments")
    num_headers += ["coreg", "value", "footnote"]
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("SUB.txt", tsv(sub_headers, sub_rows))
        archive.writestr("NUM.txt", tsv(num_headers, num_rows))


class SecFsdsPitTests(unittest.TestCase):
    def test_converts_accession_facts_without_overwriting_amendments(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            input_dir = root / "input"
            input_dir.mkdir()
            accession1 = "0000123456-24-000001"
            accession2 = "0000123456-24-000002"
            sub = [
                {"adsh": accession1, "cik": "123456", "name": "Example Corp", "form": "10-Q", "period": "20240930", "filed": "20241030", "accepted": "2024-10-30 16:10:05.0", "prevrpt": "1", "fy": "2024", "fp": "Q3", "afs": "5-SML", "sic": "2834"},
                {"adsh": accession2, "cik": "123456", "name": "Example Corp", "form": "10-Q/A", "period": "20240930", "filed": "20241102", "accepted": "2024-11-02 09:10:05", "prevrpt": "0", "fy": "2024", "fp": "Q3"},
            ]
            num = [
                {"adsh": accession1, "tag": "RevenueFromContractWithCustomerExcludingAssessedTax", "version": "us-gaap/2024", "ddate": "20240930", "qtrs": "1", "uom": "USD", "segments": "", "coreg": "", "value": "1234567.1250", "footnote": ""},
                {"adsh": accession2, "tag": "RevenueFromContractWithCustomerExcludingAssessedTax", "version": "us-gaap/2024", "ddate": "20240930", "qtrs": "1", "uom": "USD", "segments": "", "coreg": "", "value": "1200000.0000", "footnote": "restated"},
            ]
            make_zip(input_dir / "2024q4.zip", sub, num)
            output = root / "facts.jsonl"
            manifest = MODULE.convert(input_dir, output)
            rows = [json.loads(line) for line in output.read_text().splitlines()]
            self.assertEqual(len(rows), 2)
            self.assertEqual(rows[0]["accession"], accession1)
            self.assertEqual(rows[1]["accession"], accession2)
            self.assertEqual(rows[0]["value"], "1234567.1250")
            self.assertEqual(rows[0]["cik10"], "0000123456")
            self.assertEqual(rows[0]["availableAtConservativeUtc"], "2024-10-31T12:00:00Z")
            self.assertTrue(rows[0]["sourceRevisionFlagCurrentSnapshot"])
            self.assertIn("/000012345624000001/", rows[0]["sourceUrl"])
            self.assertEqual(manifest["counts"]["factsEmitted"], 2)
            self.assertTrue(manifest["coverage"]["completeWithinRange"])
            self.assertEqual(manifest["output"]["sha256"], MODULE.sha256_file(output))
            self.assertTrue(output.with_suffix(".jsonl.manifest.json").exists())

    def test_accepts_pre_segments_layout_and_keeps_null_dimensions_empty(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            input_dir = root / "input"
            input_dir.mkdir()
            accession = "0000123456-24-000001"
            sub = [{"adsh": accession, "cik": "123456", "name": "Example Corp", "form": "10-K", "period": "20241231", "filed": "20250212", "accepted": "2025-02-12 15:00:00", "prevrpt": "0"}]
            num = [{"adsh": accession, "tag": "Assets", "version": "us-gaap/2024", "ddate": "20241231", "qtrs": "0", "uom": "USD", "coreg": "", "value": "10", "footnote": ""}]
            make_zip(input_dir / "2024q1.zip", sub, num, include_segments=False)
            output = root / "facts.jsonl"
            MODULE.convert(input_dir, output)
            row = json.loads(output.read_text().splitlines()[0])
            self.assertEqual(row["segments"], "")
            self.assertIsNone(row["coRegistrantReference"])

    def test_preserves_valid_long_duration_qtrs_count(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            input_dir = root / "input"
            input_dir.mkdir()
            accession = "0000123456-24-000001"
            sub = [{"adsh": accession, "cik": "123456", "form": "10-K", "period": "20241231", "filed": "20250212", "accepted": "2025-02-12 15:00:00"}]
            num = [{"adsh": accession, "tag": "Assets", "version": "us-gaap/2024", "ddate": "20241231", "qtrs": "12", "uom": "USD", "segments": "", "coreg": "", "value": "10", "footnote": ""}]
            make_zip(input_dir / "2025q1.zip", sub, num)
            output = root / "facts.jsonl"
            MODULE.convert(input_dir, output)
            self.assertEqual(json.loads(output.read_text())["quarters"], 12)

    def test_preserves_submission_with_optional_blank_period(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            input_dir = root / "input"
            input_dir.mkdir()
            accession = "0000123456-24-000001"
            sub = [{"adsh": accession, "cik": "123456", "form": "S-1", "period": "", "filed": "20250212", "accepted": "2025-02-12 15:00:00"}]
            num = [{"adsh": accession, "tag": "Assets", "version": "us-gaap/2024", "ddate": "20241231", "qtrs": "0", "uom": "USD", "segments": "", "coreg": "", "value": "10", "footnote": ""}]
            make_zip(input_dir / "2025q1.zip", sub, num)
            output = root / "facts.jsonl"
            report = MODULE.convert(input_dir, output)
            self.assertIsNone(json.loads(output.read_text())["period"])
            self.assertEqual(report["counts"]["submissionsMissingPeriod"], 1)

    def test_writes_hashable_gzip_jsonl_when_output_ends_in_gz(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            input_dir = root / "input"
            input_dir.mkdir()
            accession = "0000123456-24-000001"
            sub = [{"adsh": accession, "cik": "123456", "form": "10-K", "period": "20241231", "filed": "20250212", "accepted": "2025-02-12 15:00:00.0"}]
            num = [{"adsh": accession, "tag": "Assets", "version": "us-gaap/2024", "ddate": "20241231", "qtrs": "0", "uom": "USD", "segments": "", "coreg": "", "value": "10", "footnote": ""}]
            make_zip(input_dir / "2025q1.zip", sub, num)
            output = root / "facts.jsonl.gz"
            report = MODULE.convert(input_dir, output)
            with gzip.open(output, "rt", encoding="utf-8") as stream:
                row = json.loads(stream.readline())
            self.assertEqual(row["accession"], accession)
            self.assertEqual(report["compression"], "gzip-level-1")
            self.assertEqual(report["output"]["sha256"], MODULE.sha256_file(output))

    def test_rejects_nonfinite_values_and_malformed_acceptance_times(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            input_dir = root / "input"
            input_dir.mkdir()
            accession = "0000123456-24-000001"
            good_sub = [{"adsh": accession, "cik": "123456", "name": "Example Corp", "form": "10-K", "period": "20241231", "filed": "20250212", "accepted": "2025-02-12 15:00:00", "prevrpt": "0"}]
            bad_num = [{"adsh": accession, "tag": "Assets", "version": "us-gaap/2024", "ddate": "20241231", "qtrs": "0", "uom": "USD", "segments": "", "coreg": "", "value": "NaN", "footnote": ""}]
            make_zip(input_dir / "2025q1.zip", good_sub, bad_num)
            with self.assertRaisesRegex(ValueError, "non-numeric"):
                MODULE.convert(input_dir, root / "bad.jsonl")
            bad_sub = [dict(good_sub[0], accepted="not-a-time")]
            make_zip(input_dir / "2025q1.zip", bad_sub, [])
            with self.assertRaises(ValueError):
                MODULE.convert(input_dir, root / "bad-accepted.jsonl")

    def test_quarantines_unmatched_fact_and_rejects_overlong_cik(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            input_dir = root / "input"
            input_dir.mkdir()
            accession = "0000123456-24-000001"
            sub = [{"adsh": accession, "cik": "12345678901", "form": "10-K", "period": "20241231", "filed": "20250212", "accepted": "2025-02-12 15:00:00"}]
            make_zip(input_dir / "2025q1.zip", sub, [])
            with self.assertRaisesRegex(ValueError, "CIK"):
                MODULE.convert(input_dir, root / "bad-cik.jsonl")

            sub[0]["cik"] = "123456"
            num = [{"adsh": "0000123456-24-000002", "tag": "Assets", "version": "us-gaap/2024", "ddate": "20241231", "qtrs": "0", "uom": "USD", "segments": "", "coreg": "", "value": "10", "footnote": ""}]
            make_zip(input_dir / "2025q1.zip", sub, num)
            report = MODULE.convert(input_dir, root / "orphan.jsonl")
            row = json.loads((root / "orphan.jsonl").read_text())
            self.assertEqual(row["sourceJoinStatus"], "NUM_WITHOUT_SUB")
            self.assertIsNone(row["availableAtConservativeUtc"])
            self.assertEqual(report["status"], "SEC_FSDS_PIT_FACTS_NORMALIZED_WITH_ORPHANS")
            self.assertEqual(report["sourceJoinIntegrity"]["orphanFactCount"], 1)

    def test_marks_missing_quarters_and_rejects_duplicate_accessions_across_archives(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            input_dir = root / "input"
            input_dir.mkdir()
            accession = "0000123456-24-000001"
            sub = [{"adsh": accession, "cik": "123456", "form": "10-K", "period": "20241231", "filed": "20250212", "accepted": "2025-02-12 15:00:00"}]
            make_zip(input_dir / "2025q1.zip", sub, [])
            make_zip(input_dir / "2025q3.zip", [], [])
            report = MODULE.convert(input_dir, root / "sparse.jsonl")
            self.assertEqual(report["status"], "SEC_FSDS_PIT_FACTS_NORMALIZED_INCOMPLETE_COVERAGE")
            self.assertEqual(report["coverage"]["missingQuarters"], ["2025q2"])

            make_zip(input_dir / "2025q2.zip", sub, [])
            with self.assertRaisesRegex(ValueError, "multiple quarter archives"):
                MODULE.convert(input_dir, root / "duplicate.jsonl")


class SecFsdsDownloaderTests(unittest.TestCase):
    def test_quarter_range_and_contact_gate(self):
        self.assertEqual(DOWNLOAD_MODULE.quarter_range("2024q4", "2025q2"), ["2024q4", "2025q1", "2025q2"])
        with self.assertRaises(ValueError):
            DOWNLOAD_MODULE.validate_user_agent(None)
        with self.assertRaises(ValueError):
            DOWNLOAD_MODULE.validate_user_agent("Research (noreply@example.com)")
        with self.assertRaises(ValueError):
            DOWNLOAD_MODULE.validate_user_agent("leaked@example.org Research (operator@example.org)")
        self.assertEqual(DOWNLOAD_MODULE.validate_user_agent("Smallcap Radar (operator@example.org)"), "Smallcap Radar (operator@example.org)")

    def test_download_verifies_archive_and_sends_configured_user_agent(self):
        memory = io.BytesIO()
        with zipfile.ZipFile(memory, "w", zipfile.ZIP_DEFLATED) as archive:
            archive.writestr("SUB.txt", "adsh\n")
            archive.writestr("NUM.txt", "adsh\n")
        payload = memory.getvalue()
        requests = []

        def fake_opener(request, timeout):
            requests.append((request, timeout))
            return io.BytesIO(payload)

        with tempfile.TemporaryDirectory() as temporary:
            output_dir = Path(temporary) / "archives"
            report = DOWNLOAD_MODULE.download("2025q1", "2025q1", output_dir, "Smallcap Radar (operator@example.org)", opener=fake_opener)
            output = output_dir / "2025q1.zip"
            self.assertTrue(output.exists())
            self.assertEqual(report["files"][0]["sha256"], DOWNLOAD_MODULE.digest_file(output))
            self.assertEqual(requests[0][0].get_header("User-agent"), "Smallcap Radar (operator@example.org)")
            self.assertEqual(requests[0][1], 180)
            self.assertTrue((output_dir / "download-manifest.json").exists())
            manifest_text = (output_dir / "download-manifest.json").read_text(encoding="utf-8")
            self.assertIn("Smallcap Radar", manifest_text)
            self.assertNotIn("operator@example.org", manifest_text)

    def test_network_helpers_validate_contact_before_calling_opener(self):
        called = False

        def forbidden_opener(*args, **kwargs):
            nonlocal called
            called = True
            raise AssertionError("opener must not be called")

        with tempfile.TemporaryDirectory() as temporary:
            with self.assertRaisesRegex(ValueError, "genuine monitored contact"):
                DOWNLOAD_MODULE.download_one("2025q1", Path(temporary) / "q.zip", "", opener=forbidden_opener)
            with self.assertRaisesRegex(ValueError, "genuine monitored contact"):
                DOWNLOAD_MODULE.download("2025q1", "2025q1", Path(temporary) / "out", "", opener=forbidden_opener)
        self.assertFalse(called)

    def test_cli_refuses_to_create_output_or_contact_sec_without_real_user_agent(self):
        with tempfile.TemporaryDirectory() as temporary:
            output = Path(temporary) / "must-not-exist"
            env = dict(os.environ)
            env.pop("SEC_USER_AGENT", None)
            result = subprocess.run(
                [sys.executable, str(ROOT / "research" / "download-sec-fsds.py"), "--start", "2025q1", "--end", "2025q1", "--output-dir", str(output)],
                capture_output=True, text=True, env=env, check=False,
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("genuine monitored contact", result.stderr)
            self.assertFalse(output.exists())


class SecFsdsCoverageAuditTests(unittest.TestCase):
    def test_stream_audit_checks_manifest_hash_and_reports_point_in_time_coverage(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            facts = root / "facts.jsonl.gz"
            rows = [
                {"sourceJoinStatus": "MATCHED_SUB", "cik": 1, "availableAtConservativeUtc": "2024-05-11T12:00:00Z", "form": "10-K", "tag": "Revenues", "taxonomyVersion": "us-gaap/2023", "value": "100", "unit": "USD"},
                {"sourceJoinStatus": "MATCHED_SUB", "cik": 2, "availableAtConservativeUtc": "2025-02-02T12:00:00Z", "form": "10-Q", "tag": "Revenues", "taxonomyVersion": "issuer-extension/2024", "value": "5", "unit": "USD"},
                {"sourceJoinStatus": "NUM_WITHOUT_SUB", "cik": None, "availableAtConservativeUtc": None, "form": None, "tag": "NetIncomeLoss", "taxonomyVersion": "us-gaap/2024", "value": "-1", "unit": "USD"},
            ]
            with gzip.open(facts, "wt", encoding="utf-8") as stream:
                for row in rows:
                    stream.write(json.dumps(row) + "\n")
            manifest = root / "facts.manifest.json"
            manifest.write_text(json.dumps({
                "status": "SEC_FSDS_PIT_FACTS_NORMALIZED_WITH_ORPHANS",
                "output": {"bytes": facts.stat().st_size, "sha256": MODULE.sha256_file(facts)},
                "coverage": {"firstQuarter": "2024q1", "lastQuarter": "2025q1", "completeWithinRange": True, "missingQuarters": []},
            }), encoding="utf-8")
            report = AUDIT_MODULE.audit(facts, manifest)
            self.assertEqual(report["counts"]["factsRead"], 3)
            self.assertEqual(report["counts"]["factsWithoutSubmissionExcluded"], 1)
            self.assertEqual(report["matchedIssuerCount"], 2)
            self.assertEqual(report["conceptCoverageByIssuer"]["revenue"]["issuerCount"], 1)
            self.assertEqual(report["factsByAvailabilityYear"]["2024"]["issuerCount"], 1)
            self.assertEqual(report["factsByAvailabilityYear"]["2025"]["issuerCount"], 1)
            self.assertEqual(report["factsByTaxonomyOrExtension"]["distinctKeys"], 2)
            facts.write_bytes(facts.read_bytes() + b" ")
            with self.assertRaisesRegex(ValueError, "size or SHA-256"):
                AUDIT_MODULE.audit(facts, manifest)


class SecCompanyFactsDownloaderTests(unittest.TestCase):
    def test_download_checks_contact_zip_integrity_and_manifest_privacy(self):
        memory = io.BytesIO()
        with zipfile.ZipFile(memory, "w", zipfile.ZIP_DEFLATED) as archive:
            archive.writestr("CIK0000000001.json", json.dumps({"cik": 1, "facts": {}}))
        payload = memory.getvalue()
        requests = []

        class Response(io.BytesIO):
            status = 200
            headers = {}

        def opener(request, timeout):
            requests.append((request, timeout))
            return Response(payload)

        with tempfile.TemporaryDirectory() as temporary:
            destination = Path(temporary) / "companyfacts.zip"
            with self.assertRaisesRegex(ValueError, "genuine monitored contact"):
                COMPANYFACTS_DL_MODULE.download(destination, "operator@example.org Research (contact@example.org)", opener=opener)
            self.assertFalse(requests)
            result = COMPANYFACTS_DL_MODULE.download(destination, "Smallcap Research (operator@example.org)", opener=opener)
            manifest_text = Path(str(destination) + ".manifest.json").read_text(encoding="utf-8")
            self.assertEqual(result["status"], "SEC_COMPANYFACTS_ARCHIVE_VERIFIED")
            self.assertEqual(result["archive"]["jsonMemberCount"], 1)
            self.assertEqual(requests[0][0].get_header("User-agent"), "Smallcap Research (operator@example.org)")
            self.assertIn("Smallcap Research", manifest_text)
            self.assertNotIn("operator@example.org", manifest_text)

    def test_archive_rejects_empty_and_unsafe_paths(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "bad.zip"
            with zipfile.ZipFile(path, "w"):
                pass
            with self.assertRaisesRegex(ValueError, "empty"):
                COMPANYFACTS_DL_MODULE.inspect_archive(path)
            with zipfile.ZipFile(path, "w") as archive:
                archive.writestr("../escape.json", json.dumps({"cik": 1, "facts": {}}))
            with self.assertRaisesRegex(ValueError, "unsafe"):
                COMPANYFACTS_DL_MODULE.inspect_archive(path)

    def test_corrupt_partial_is_removed_before_retry(self):
        memory = io.BytesIO()
        with zipfile.ZipFile(memory, "w", zipfile.ZIP_DEFLATED) as archive:
            archive.writestr("CIK0000000001.json", json.dumps({"cik": 1, "facts": {}}))
        valid_payload = memory.getvalue()
        requests = []

        class Response(io.BytesIO):
            status = 200
            headers = {}

        def opener(request, timeout):
            requests.append(request)
            return Response(b"not a ZIP") if len(requests) == 1 else Response(valid_payload)

        original_sleep = COMPANYFACTS_DL_MODULE.time.sleep
        COMPANYFACTS_DL_MODULE.time.sleep = lambda _: None
        try:
            with tempfile.TemporaryDirectory() as temporary:
                destination = Path(temporary) / "companyfacts.zip"
                result = COMPANYFACTS_DL_MODULE.download(destination, "Smallcap Research (operator@example.org)", opener=opener)
                self.assertEqual(len(requests), 2)
                self.assertNotIn("Range", requests[1].headers)
                self.assertEqual(result["status"], "SEC_COMPANYFACTS_ARCHIVE_VERIFIED")
        finally:
            COMPANYFACTS_DL_MODULE.time.sleep = original_sleep


class SecPitFundamentalsTests(unittest.TestCase):
    @staticmethod
    def make_companyfacts_archive(path: Path, annual_amendment: bool = True) -> None:
        revenue = [
            {"start": "2024-01-01", "end": "2024-12-31", "val": 100, "filed": "2025-02-01", "form": "10-K", "accn": "0000000001-25-000001"},
            {"start": "2024-01-01", "end": "2024-03-31", "val": 20, "filed": "2024-05-01", "form": "10-Q", "accn": "0000000001-24-000001"},
            {"start": "2025-01-01", "end": "2025-03-31", "val": 30, "filed": "2025-05-01", "form": "10-Q", "accn": "0000000001-25-000002"},
            {"start": "2025-01-01", "end": "2025-03-31", "val": 500, "filed": "2025-05-01", "form": "10-Q"},
            {"start": "2025-01-01", "end": "2025-12-31", "val": 9000, "filed": "2025-05-01", "form": "10-K", "accn": "0000000001-25-000006"},
        ]
        if annual_amendment:
            revenue.append({"start": "2024-01-01", "end": "2024-12-31", "val": 90, "filed": "2025-06-01", "form": "10-K/A", "accn": "0000000001-25-000003"})
        payload = {
            "cik": "0000000001",
            "entityName": "Issuer at current archive",
            "facts": {
                "us-gaap": {
                    "Revenues": {"units": {"USD": revenue}},
                    "NetIncomeLoss": {"units": {"USD": [{"start": "2024-01-01", "end": "2024-12-31", "val": 10, "filed": "2025-02-01", "form": "10-K", "accn": "0000000001-25-000001"}]}},
                    "NetCashProvidedByUsedInOperatingActivities": {"units": {"USD": [{"start": "2024-01-01", "end": "2024-12-31", "val": 40, "filed": "2025-02-01", "form": "10-K", "accn": "0000000001-25-000001"}]}},
                    "NetCashProvidedByUsedInOperatingActivitiesContinuingOperations": {"units": {"USD": [{"start": "2024-01-01", "end": "2024-12-31", "val": 25, "filed": "2025-02-01", "form": "10-K", "accn": "0000000001-25-000001"}]}},
                    "CashAndCashEquivalentsAtCarryingValue": {"units": {"USD": [
                        {"end": "2025-03-31", "val": 50, "filed": "2025-05-01", "form": "10-Q", "accn": "0000000001-25-000002"},
                        {"end": "2025-06-30", "val": 60, "filed": "2025-08-01", "form": "10-Q", "accn": "0000000001-25-000005"},
                        {"end": "2025-12-31", "val": 9000, "filed": "2025-05-01", "form": "10-Q", "accn": "0000000001-25-000007"},
                    ]}},
                },
                "issuer-extension": {"Revenues": {"units": {"USD": [{"start": "2025-01-01", "end": "2025-03-31", "val": 10000, "filed": "2025-05-01", "form": "10-Q", "accn": "0000000001-25-000002"}]}}},
            },
        }
        with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as archive:
            archive.writestr("CIK0000000001.json", json.dumps(payload))
            archive.writestr("CIK0000000002.json", "{}")
            archive.writestr("CIK0000000003.json", json.dumps({"entityName": "No CIK field", "facts": {}}))
            archive.writestr("metadata.json", json.dumps({"generated": "fixture"}))

    def make_sec_submission_date_source(self, root, companyfacts_path, overrides=None, exclude_accessions=None):
        overrides = overrides or {}
        exclude_accessions = exclude_accessions or set()
        with zipfile.ZipFile(companyfacts_path) as archive:
            payloads = [json.loads(archive.read(info)) for info in archive.infolist() if info.filename.lower().endswith(".json") and info.filename.lower().startswith("cik")]
        submissions = {}
        for payload in payloads:
            cik_value = payload.get("cik") if isinstance(payload, dict) else None
            cik = int(cik_value) if str(cik_value or "").isdigit() else None
            if not cik:
                continue
            for facts in (payload.get("facts") or {}).values():
                for concept in facts.values():
                    if not isinstance(concept, dict):
                        continue
                    for observations in (concept.get("units") or {}).values():
                        for fact in observations:
                            if not isinstance(fact, dict) or not fact.get("accn"):
                                continue
                            accession = fact["accn"]
                            if accession in exclude_accessions:
                                continue
                            company_date = fact["filed"]
                            filing = overrides.get(accession, {})
                            submissions[accession] = {
                                "cik": filing.get("cik", cik),
                                "filed": filing.get("filedDate", company_date).replace("-", ""),
                                "accepted": filing.get("acceptedDate", company_date) + " 12:00:00.0",
                            }
        quarter_dir = root / "fsds"
        quarter_dir.mkdir(exist_ok=True)
        quarters = []
        headers = "adsh\tcik\tform\tperiod\tfiled\taccepted\tprevrpt\n"
        num_headers = "adsh\ttag\tversion\tddate\tqtrs\tuom\tcoreg\tvalue\tfootnote\n"
        rows = "".join(f"{accn}\t{item['cik']}\t10-Q\t20250331\t{item['filed']}\t{item['accepted']}\t0\n" for accn, item in sorted(submissions.items()))
        for index in range(71):
            year = 2009 + index // 4
            quarter = index % 4 + 1
            name = f"{year}q{quarter}.zip"
            path = quarter_dir / name
            with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as archive:
                archive.writestr("sub.txt", headers + (rows if index == 0 else ""))
                archive.writestr("num.txt", num_headers)
            quarters.append({"file": name, "bytes": path.stat().st_size, "sha256": FEATURE_EVENTS_MODULE.sha256_file(path)})
        manifest_path = root / "fsds-pit.manifest.json"
        manifest_path.write_text(json.dumps({
            "status": "SEC_FSDS_PIT_FACTS_NORMALIZED_WITH_ORPHANS",
            "coverage": {"completeWithinRange": True, "firstQuarter": "2009q1", "lastQuarter": "2026q3", "missingQuarters": []},
            "inputQuarters": quarters,
        }), encoding="utf-8")
        return FEATURE_EVENTS_MODULE.DATES.load_date_index(quarter_dir, manifest_path)

    def test_asof_cutoff_and_amendment_replay_are_point_in_time(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            source = root / "companyfacts.zip"
            self.make_companyfacts_archive(source)
            download_manifest = root / "companyfacts.zip.manifest.json"
            download_manifest.write_text(json.dumps({
                "status": "SEC_COMPANYFACTS_ARCHIVE_VERIFIED",
                "output": {"bytes": source.stat().st_size, "sha256": COMPANYFACTS_DL_MODULE.sha256_file(source)},
                "archive": {"jsonMemberCount": 4},
            }), encoding="utf-8")

            before_cutoff = root / "before.jsonl.gz"
            before = FUNDAMENTALS_MODULE.materialize(source, download_manifest, "2025-05-01", before_cutoff)
            self.assertEqual(before["counts"]["profilesEmitted"], 1)
            self.assertEqual(before["counts"]["jsonMembers"], 4)
            self.assertEqual(before["counts"]["issuerJsonFiles"], 3)
            self.assertEqual(before["counts"]["profilesExamined"], 2)
            self.assertEqual(before["counts"]["emptyCompanyFactFiles"], 1)
            revenue_coverage = before["metricCoverage"]["byMetric"]["revenue"]
            self.assertEqual(revenue_coverage["available"] + revenue_coverage["missing"] + revenue_coverage["conflict"], 2)
            self.assertEqual(before["metricCoverage"]["denominatorProfilesExamined"], 2)
            with gzip.open(before_cutoff, "rt", encoding="utf-8") as stream:
                before_profile = json.loads(stream.readline())
            self.assertEqual(before_profile["metrics"]["revenue"]["value"], "100")
            self.assertEqual(before_profile["metrics"]["operatingCashFlow"]["value"], "40")
            self.assertEqual(before_profile["metrics"]["operatingCashFlowContinuingOperations"]["value"], "25")
            self.assertNotEqual(before_profile["metrics"]["operatingCashFlow"]["sources"][0]["tag"], before_profile["metrics"]["operatingCashFlowContinuingOperations"]["sources"][0]["tag"])
            self.assertNotIn("entityNameAtCurrentBulkSnapshot", before_profile)
            self.assertEqual(before_profile["metrics"]["cash"]["status"], "missing")

            after_ytd = root / "after-ytd.jsonl.gz"
            ytd_manifest = FUNDAMENTALS_MODULE.materialize(source, download_manifest, "2025-05-31", after_ytd)
            self.assertGreaterEqual(ytd_manifest["counts"].get("futurePeriodFactsExcluded", 0) + ytd_manifest["counts"].get("periodEndAfterFilingDateExcluded", 0), 2)
            self.assertGreaterEqual(ytd_manifest["counts"].get("periodEndAfterFilingDateExcluded", 0), 1)
            self.assertGreaterEqual(ytd_manifest["counts"].get("missingOrInvalidAccessions", 0), 1)
            with gzip.open(after_ytd, "rt", encoding="utf-8") as stream:
                ytd_profile = json.loads(stream.readline())
            revenue = ytd_profile["metrics"]["revenue"]
            self.assertEqual(revenue["value"], "110")
            self.assertIsNone(revenue["periodStart"], "derived TTM must not claim one exact XBRL context start")
            self.assertEqual([source["periodStart"] for source in revenue["sources"]], ["2024-01-01", "2025-01-01", "2024-01-01"])
            self.assertEqual(ytd_profile["metrics"]["cash"]["value"], "50")
            self.assertNotIn("ticker", ytd_profile)
            after_ytd_again = root / "after-ytd-again.jsonl.gz"
            repeated_manifest = FUNDAMENTALS_MODULE.materialize(source, download_manifest, "2025-05-31", after_ytd_again)
            self.assertEqual(ytd_manifest["output"]["sha256"], repeated_manifest["output"]["sha256"])

            after_amendment = root / "after-amendment.jsonl.gz"
            FUNDAMENTALS_MODULE.materialize(source, download_manifest, "2025-06-02", after_amendment)
            with gzip.open(after_amendment, "rt", encoding="utf-8") as stream:
                amended_profile = json.loads(stream.readline())
            self.assertEqual(amended_profile["metrics"]["revenue"]["value"], "100")

    def test_same_day_conflicts_are_withheld_and_cik_mismatch_rejected(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            source = root / "companyfacts.zip"
            self.make_companyfacts_archive(source, annual_amendment=False)
            with zipfile.ZipFile(source, "r") as archive:
                payload = json.loads(archive.read("CIK0000000001.json"))
            payload["facts"]["us-gaap"]["Revenues"]["units"]["USD"].append({"start": "2025-01-01", "end": "2025-03-31", "val": 31, "filed": "2025-05-01", "form": "10-Q", "accn": "0000000001-25-000099"})
            with zipfile.ZipFile(source, "w", zipfile.ZIP_DEFLATED) as archive:
                archive.writestr("CIK0000000001.json", json.dumps(payload))
            manifest = root / "manifest.json"
            manifest.write_text(json.dumps({"status": "SEC_COMPANYFACTS_ARCHIVE_VERIFIED", "output": {"bytes": source.stat().st_size, "sha256": COMPANYFACTS_DL_MODULE.sha256_file(source)}, "archive": {"jsonMemberCount": 1}}), encoding="utf-8")
            output = root / "conflict.jsonl.gz"
            FUNDAMENTALS_MODULE.materialize(source, manifest, "2025-05-31", output)
            with gzip.open(output, "rt", encoding="utf-8") as stream:
                profile = json.loads(stream.readline())
            self.assertEqual(profile["metrics"]["revenue"]["status"], "conflict")
            self.assertIsNone(profile["metrics"]["revenue"]["value"])

            bad = root / "bad.zip"
            with zipfile.ZipFile(bad, "w", zipfile.ZIP_DEFLATED) as archive:
                archive.writestr("CIK0000000002.json", json.dumps({"cik": 9, "facts": {}}))
            bad_manifest = root / "bad.manifest.json"
            bad_manifest.write_text(json.dumps({"status": "SEC_COMPANYFACTS_ARCHIVE_VERIFIED", "output": {"bytes": bad.stat().st_size, "sha256": COMPANYFACTS_DL_MODULE.sha256_file(bad)}, "archive": {"jsonMemberCount": 1}}), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "does not match member filename"):
                FUNDAMENTALS_MODULE.materialize(bad, bad_manifest, "2025-05-31", root / "bad-output.jsonl.gz")

    def test_revenue_alias_precedence_is_stable_and_incorrect_ifrs_total_income_is_ignored(self):
        base = {"form": "10-K", "start": "2024-01-01", "end": "2024-12-31", "filed": "2025-02-01"}
        payload = {
            "cik": 4,
            "facts": {
                "us-gaap": {
                    "RevenueFromContractWithCustomerExcludingAssessedTax": {"units": {"USD": [{**base, "val": 80, "accn": "0000000004-25-000001"}]}},
                    "Revenues": {"units": {"USD": [{**base, "val": 100, "filed": "2025-03-01", "accn": "0000000004-25-000002"}]}},
                },
                "ifrs-full": {
                    "RevenueAndOperatingIncome": {"units": {"USD": [{**base, "val": 999, "accn": "0000000004-25-000003"}]}}
                },
            },
        }
        profile = FUNDAMENTALS_MODULE.build_profile(payload, FUNDAMENTALS_MODULE.date(2025, 4, 1), FUNDAMENTALS_MODULE.Counter())
        revenue = profile["metrics"]["revenue"]
        self.assertEqual(revenue["value"], "80", "preferred standard revenue concept must win over a later alias")
        self.assertEqual(revenue["sources"][0]["tag"], "RevenueFromContractWithCustomerExcludingAssessedTax")

        only_ifrs_total_income = {"cik": 5, "facts": {"ifrs-full": {
            "RevenueAndOperatingIncome": {"units": {"USD": [{**base, "val": 999, "accn": "0000000005-25-000001"}]}}
        }}}
        profile = FUNDAMENTALS_MODULE.build_profile(only_ifrs_total_income, FUNDAMENTALS_MODULE.date(2025, 4, 1), FUNDAMENTALS_MODULE.Counter())
        self.assertEqual(profile["metrics"]["revenue"]["status"], "missing")

    def test_observations_ending_after_their_filing_date_are_excluded(self):
        counters = FUNDAMENTALS_MODULE.Counter()
        facts = {"us-gaap": {"Revenues": {"units": {"USD": [
            {"start": "2024-01-01", "end": "2034-01-01", "val": 100, "filed": "2025-02-01", "form": "10-K", "accn": "0000000001-25-000001"}
        ]}}}}
        normalized = FUNDAMENTALS_MODULE.normalized_rows(1, facts, FUNDAMENTALS_MODULE.date.max, counters)
        self.assertEqual(normalized["revenue"], [])
        self.assertEqual(counters["periodEndAfterFilingDateExcluded"], 1)

    def test_conflicting_same_period_values_across_forms_are_withheld(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            source = root / "cross-form.zip"
            self.make_companyfacts_archive(source, annual_amendment=False)
            with zipfile.ZipFile(source, "r") as archive:
                payload = json.loads(archive.read("CIK0000000001.json"))
            payload["facts"]["us-gaap"]["Revenues"]["units"]["USD"].append({"start": "2025-01-01", "end": "2025-03-31", "val": 31, "filed": "2025-05-01", "form": "6-K", "accn": "0000000001-25-000099"})
            with zipfile.ZipFile(source, "w", zipfile.ZIP_DEFLATED) as archive:
                archive.writestr("CIK0000000001.json", json.dumps(payload))
            manifest = root / "manifest.json"
            manifest.write_text(json.dumps({"status": "SEC_COMPANYFACTS_ARCHIVE_VERIFIED", "output": {"bytes": source.stat().st_size, "sha256": COMPANYFACTS_DL_MODULE.sha256_file(source)}, "archive": {"jsonMemberCount": 1}}), encoding="utf-8")
            output = root / "cross-form.jsonl.gz"
            FUNDAMENTALS_MODULE.materialize(source, manifest, "2025-05-31", output)
            with gzip.open(output, "rt", encoding="utf-8") as stream:
                profile = json.loads(stream.readline())
            self.assertEqual(profile["metrics"]["revenue"]["status"], "conflict")
            self.assertEqual({source["accession"] for source in profile["metrics"]["revenue"]["sources"]}, {"0000000001-25-000001", "0000000001-25-000002", "0000000001-25-000099"})

    def test_equal_same_day_cross_form_values_keep_form_compatible_annual_source(self):
        base = {"start": "2024-01-01", "end": "2024-12-31", "filed": "2025-02-01", "val": 100}
        payload = {"cik": 11, "facts": {"us-gaap": {"Revenues": {"units": {"USD": [
            {**base, "form": "10-Q", "accn": "0000000011-25-000001"},
            {**base, "form": "10-K", "accn": "0000000011-25-000002"},
        ]}}}}}
        profile = FUNDAMENTALS_MODULE.build_profile(payload, FUNDAMENTALS_MODULE.date(2025, 2, 2), FUNDAMENTALS_MODULE.Counter())
        revenue = profile["metrics"]["revenue"]
        self.assertEqual(revenue["status"], "available")
        self.assertEqual(revenue["value"], "100")
        self.assertEqual(revenue["sources"][0]["form"], "10-K")

    def test_feature_event_history_replays_amendments_without_lookahead_and_audits(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            source = root / "companyfacts.zip"
            self.make_companyfacts_archive(source)
            source_manifest = root / "companyfacts.zip.manifest.json"
            source_manifest.write_text(json.dumps({
                "status": "SEC_COMPANYFACTS_ARCHIVE_VERIFIED",
                "output": {"bytes": source.stat().st_size, "sha256": COMPANYFACTS_DL_MODULE.sha256_file(source)},
                "archive": {"jsonMemberCount": 4, "memberCount": 4},
            }), encoding="utf-8")
            submission_dates, date_source = self.make_sec_submission_date_source(root, source)
            output = root / "events.jsonl.gz"
            manifest = FEATURE_EVENTS_MODULE.materialize(source, source_manifest, output, submission_dates, date_source)
            self.assertEqual(manifest["status"], "SEC_PIT_ISSUER_FEATURE_EVENTS_BUILT")
            self.assertGreater(manifest["counts"]["emittedStateEvents"], 1)
            with gzip.open(output, "rt", encoding="utf-8") as stream:
                events = [json.loads(line) for line in stream]
            self.assertTrue(all(event["cik"] == 1 for event in events))
            before_amendment = next(event for event in events if event["asOf"] == "2025-05-02T12:00:00Z")
            after_amendment = next(event for event in events if event["asOf"] == "2025-06-02T12:00:00Z")
            self.assertEqual(before_amendment["metrics"]["revenue"]["value"], "110")
            self.assertEqual(after_amendment["metrics"]["revenue"]["value"], "100")
            for event in events:
                as_of = FEATURE_AUDIT_MODULE.timestamp(event["asOf"])
                for metric in event["metrics"].values():
                    for fact_source in metric["sources"]:
                        self.assertLessEqual(FEATURE_AUDIT_MODULE.timestamp(fact_source["availableAtConservativeUtc"]), as_of)
                        self.assertLessEqual(fact_source["periodEnd"], event["asOf"][:10])
            audit = FEATURE_AUDIT_MODULE.audit(output)
            self.assertEqual(audit["status"], "SEC_PIT_ISSUER_FEATURE_EVENTS_REPLAY_AUDIT_PASSED")
            self.assertEqual(audit["events"], len(events))
            second = root / "events-again.jsonl.gz"
            repeated = FEATURE_EVENTS_MODULE.materialize(source, source_manifest, second, submission_dates, date_source)
            self.assertEqual(manifest["output"]["recordsSha256"], repeated["output"]["recordsSha256"])
            self.assertEqual(manifest["output"]["sha256"], repeated["output"]["sha256"])
            resumable = root / "recovered-events.jsonl.gz"
            Path(str(resumable) + ".part").write_bytes(b"interrupted gzip")
            Path(str(resumable) + ".manifest.json.part").write_text("interrupted manifest", encoding="utf-8")
            recovered = FEATURE_EVENTS_MODULE.materialize(source, source_manifest, resumable, submission_dates, date_source)
            self.assertEqual(recovered["output"]["sha256"], manifest["output"]["sha256"])
            self.assertEqual(FEATURE_AUDIT_MODULE.audit(resumable)["events"], len(events))

            resumable_manifest = Path(str(resumable) + ".manifest.json")
            interrupted_manifest = Path(str(resumable_manifest) + ".part")
            resumable_manifest.replace(interrupted_manifest)
            with self.assertRaisesRegex(FileExistsError, "Recovered the complete interrupted artifact manifest"):
                FEATURE_EVENTS_MODULE.materialize(source, source_manifest, resumable, submission_dates, date_source)
            self.assertTrue(resumable_manifest.exists())
            self.assertEqual(FEATURE_AUDIT_MODULE.audit(resumable)["events"], len(events))
            with self.assertRaises(FileExistsError):
                FEATURE_EVENTS_MODULE.materialize(source, source_manifest, output, submission_dates, date_source)

    def test_feature_event_history_emits_a_transition_that_invalidates_all_metrics(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            source = root / "invalidation.zip"
            fact = lambda start, end, value, filed, form, accn: {"start": start, "end": end, "val": value, "filed": filed, "form": form, "accn": accn}
            payload = {"cik": "0000000012", "facts": {"us-gaap": {"Revenues": {"units": {"USD": [
                fact("2023-01-01", "2023-12-31", 100, "2024-02-01", "10-K", "0000000012-24-000001"),
                fact("2024-01-01", "2024-03-31", 25, "2024-05-01", "10-Q", "0000000012-24-000002"),
            ]}}}}}
            with zipfile.ZipFile(source, "w", zipfile.ZIP_DEFLATED) as archive:
                archive.writestr("CIK0000000012.json", json.dumps(payload))
            source_manifest = root / "invalidation.manifest.json"
            source_manifest.write_text(json.dumps({
                "status": "SEC_COMPANYFACTS_ARCHIVE_VERIFIED",
                "output": {"bytes": source.stat().st_size, "sha256": COMPANYFACTS_DL_MODULE.sha256_file(source)},
                "archive": {"jsonMemberCount": 1, "memberCount": 1},
            }), encoding="utf-8")
            submission_dates, date_source = self.make_sec_submission_date_source(root, source)
            output = root / "invalidation-events.jsonl.gz"
            manifest = FEATURE_EVENTS_MODULE.materialize(source, source_manifest, output, submission_dates, date_source)
            with gzip.open(output, "rt", encoding="utf-8") as stream:
                events = [json.loads(line) for line in stream]
            self.assertEqual([row["asOf"] for row in events], ["2024-02-02T12:00:00Z", "2024-05-02T12:00:00Z"])
            self.assertEqual(events[0]["metrics"]["revenue"]["status"], "available")
            self.assertEqual(events[1]["eventType"], "all_metrics_unavailable")
            self.assertEqual(events[1]["metrics"]["revenue"]["status"], "missing")
            audit = FEATURE_AUDIT_MODULE.audit(output)
            self.assertEqual(audit["events"], 2)

    def test_feature_events_use_sec_acceptance_bound_and_quarantine_missing_submissions(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            source = root / "companyfacts.zip"
            access = "0000000013-25-000001"
            missing = "0000000013-25-000002"
            payload = {"cik": 13, "facts": {"us-gaap": {"CashAndCashEquivalentsAtCarryingValue": {"units": {"USD": [
                {"end": "2025-04-05", "val": 50, "filed": "2025-04-01", "form": "10-Q", "accn": access},
                {"end": "2025-04-06", "val": 999, "filed": "2025-04-07", "form": "10-Q", "accn": missing},
            ]}}}}}
            with zipfile.ZipFile(source, "w", zipfile.ZIP_DEFLATED) as archive:
                archive.writestr("CIK0000000013.json", json.dumps(payload))
            source_manifest = root / "companyfacts.manifest.json"
            source_manifest.write_text(json.dumps({"status": "SEC_COMPANYFACTS_ARCHIVE_VERIFIED", "output": {"bytes": source.stat().st_size, "sha256": COMPANYFACTS_DL_MODULE.sha256_file(source)}, "archive": {"jsonMemberCount": 1, "memberCount": 1}}), encoding="utf-8")
            submission_dates, date_source = self.make_sec_submission_date_source(root, source, {
                access: {"filedDate": "2025-04-01", "acceptedDate": "2025-04-10"},
            }, exclude_accessions={missing})
            output = root / "accepted-date-events.jsonl.gz"
            manifest = FEATURE_EVENTS_MODULE.materialize(source, source_manifest, output, submission_dates, date_source)
            self.assertTrue(manifest["trainingEligible"] is False)
            self.assertEqual(manifest["counts"]["normalizationAndSelection"]["factsWithoutSecSubmissionMetadataQuarantined"], 1)
            with gzip.open(output, "rt", encoding="utf-8") as stream:
                events = [json.loads(line) for line in stream]
            self.assertEqual(len(events), 1)
            self.assertEqual(events[0]["asOf"], "2025-04-11T12:00:00Z")
            cash = events[0]["metrics"]["cash"]
            self.assertEqual(cash["value"], "50")
            source_row = cash["sources"][0]
            self.assertEqual(source_row["filedDate"], "2025-04-01")
            self.assertEqual(source_row["secFiledDate"], "2025-04-01")
            self.assertEqual(source_row["secAcceptedDate"], "2025-04-10")
            self.assertEqual(source_row["availabilityBoundDate"], "2025-04-10")
            self.assertEqual(source_row["availableAtConservativeUtc"], "2025-04-11T12:00:00Z")
            self.assertEqual(FEATURE_AUDIT_MODULE.audit(output)["events"], 1)


class SecCompanyFactsFsdsReconciliationTests(unittest.TestCase):
    def test_reconciliation_surfaces_mismatches_and_period_variants_without_dimensioned_rows(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            accession_variant = "0000000001-25-000001"
            accession_mismatch = "0000000001-24-000001"
            accession_ambiguous = "0000000001-25-000002"
            accession_variant_collision = "0000000001-25-000003"
            facts = [
                {"start": "2024-01-01", "end": "2024-12-31", "val": 100, "filed": "2025-02-01", "form": "10-K", "accn": accession_variant},
                {"start": "2023-01-01", "end": "2023-12-31", "val": 50, "filed": "2024-02-01", "form": "10-K", "accn": accession_mismatch},
                {"start": "2024-01-01", "end": "2024-12-31", "val": 80, "filed": "2025-02-01", "form": "10-K", "accn": accession_ambiguous},
                {"start": "2024-01-02", "end": "2024-12-31", "val": 81, "filed": "2025-02-01", "form": "10-K", "accn": accession_ambiguous},
                {"start": "2024-01-01", "end": "2024-12-31", "val": 70, "filed": "2025-02-01", "form": "10-K", "accn": accession_variant_collision},
                {"start": "2024-01-02", "end": "2025-01-02", "val": 71, "filed": "2025-02-01", "form": "10-K", "accn": accession_variant_collision},
            ]
            companyfacts = root / "companyfacts.zip"
            with zipfile.ZipFile(companyfacts, "w", zipfile.ZIP_DEFLATED) as archive:
                archive.writestr("CIK0000000001.json", json.dumps({"cik": "0000000001", "facts": {"us-gaap": {"Revenues": {"units": {"USD": facts}}}}}))
            companyfacts_manifest = root / "companyfacts.zip.manifest.json"
            companyfacts_manifest.write_text(json.dumps({
                "status": "SEC_COMPANYFACTS_ARCHIVE_VERIFIED",
                "output": {"bytes": companyfacts.stat().st_size, "sha256": RECONCILE_MODULE.sha256_file(companyfacts)},
            }), encoding="utf-8")

            sources = [
                {"taxonomy": "us-gaap", "tag": "Revenues", "unit": "USD", "form": "10-K", "accession": accession_variant, "periodStart": "2024-01-01", "periodEnd": "2024-12-31", "filedDate": "2025-02-01"},
                {"taxonomy": "us-gaap", "tag": "Revenues", "unit": "USD", "form": "10-K", "accession": accession_mismatch, "periodStart": "2023-01-01", "periodEnd": "2023-12-31", "filedDate": "2024-02-01"},
                {"taxonomy": "us-gaap", "tag": "Revenues", "unit": "USD", "form": "10-K", "accession": accession_ambiguous, "periodStart": "2024-01-01", "periodEnd": "2024-12-31", "filedDate": "2025-02-01"},
                {"taxonomy": "us-gaap", "tag": "Revenues", "unit": "USD", "form": "10-K", "accession": accession_ambiguous, "periodStart": "2024-01-02", "periodEnd": "2024-12-31", "filedDate": "2025-02-01"},
                {"taxonomy": "us-gaap", "tag": "Revenues", "unit": "USD", "form": "10-K", "accession": accession_variant_collision, "periodStart": "2024-01-01", "periodEnd": "2024-12-31", "filedDate": "2025-02-01"},
                {"taxonomy": "us-gaap", "tag": "Revenues", "unit": "USD", "form": "10-K", "accession": accession_variant_collision, "periodStart": "2024-01-02", "periodEnd": "2025-01-02", "filedDate": "2025-02-01"},
            ]
            events = root / "events.jsonl.gz"
            with gzip.open(events, "wt", encoding="utf-8") as stream:
                stream.write(json.dumps({"cik": 1, "asOf": "2025-02-02T12:00:00Z", "metrics": {"revenue": {"status": "available", "sources": sources}}}) + "\n")
            events_manifest = root / "events.jsonl.gz.manifest.json"
            events_manifest.write_text(json.dumps({
                "status": "SEC_PIT_ISSUER_FEATURE_EVENTS_BUILT",
                "output": {"sha256": RECONCILE_MODULE.sha256_file(events)},
                "input": {"sha256": RECONCILE_MODULE.sha256_file(companyfacts)},
            }), encoding="utf-8")

            def fsds_row(accession, period_end, value, segments="", coreg="", filed_date="DEFAULT"):
                filed_dates = {
                    accession_variant: "2025-02-01",
                    accession_mismatch: "2024-02-02",  # Deliberate PIT date mismatch.
                    accession_ambiguous: "2025-02-01",
                    accession_variant_collision: "2025-02-01",
                }
                return {"cik": 1, "accession": accession, "taxonomyVersion": "us-gaap/2024", "tag": "Revenues", "unit": "USD", "form": "10-K", "quarters": 4, "periodEnd": period_end, "filedDate": filed_dates[accession] if filed_date == "DEFAULT" else filed_date, "value": str(value), "sourceJoinStatus": "MATCHED_SUB", "segments": segments, "coRegistrantReference": coreg}

            fsds = root / "fsds.jsonl.gz"
            with gzip.open(fsds, "wt", encoding="utf-8") as stream:
                for row in [
                    fsds_row(accession_variant, "2025-01-03", 100),  # three-day period-end difference
                    fsds_row(accession_variant, "2020-01-01", 100, filed_date=""),  # A valid row must not mask a missing date.
                    fsds_row(accession_variant, "2024-12-31", 1000, segments="[dimension]"),  # excluded
                    fsds_row(accession_mismatch, "2023-12-31", 40),  # >1% difference is surfaced
                    fsds_row(accession_ambiguous, "2024-12-31", 80),  # FSDS has no exact start date to disambiguate these contexts
                    fsds_row(accession_variant_collision, "2024-12-31", 70),
                    fsds_row(accession_variant_collision, "2025-01-02", 71),
                    fsds_row(accession_variant_collision, "2025-01-02", 71, filed_date="2025-02-02"),  # Conflicting SUB dates are ambiguous.
                    fsds_row(accession_variant_collision, "2024-12-30", 999),  # near-date collision must not override two exact matches
                ]:
                    stream.write(json.dumps(row) + "\n")
            fsds_manifest = root / "fsds.jsonl.gz.manifest.json"
            fsds_manifest.write_text(json.dumps({
                "status": "SEC_FSDS_PIT_FACTS_NORMALIZED_WITH_ORPHANS",
                "coverage": {"completeWithinRange": True},
                "output": {"bytes": fsds.stat().st_size, "sha256": RECONCILE_MODULE.sha256_file(fsds)},
            }), encoding="utf-8")

            report = RECONCILE_MODULE.reconcile(events, events_manifest, companyfacts, companyfacts_manifest, fsds, fsds_manifest, root / "reconciliation.json")
            self.assertEqual(report["counts"]["outcomes"]["period_end_variant_candidate_value_equal"], 1)
            self.assertEqual(report["counts"]["outcomes"]["exact_end_candidate_value_over_1pct"], 1)
            self.assertEqual(report["counts"]["outcomes"]["ambiguous_companyfacts_duration_context_for_fsds_candidate"], 2)
            self.assertEqual(report["counts"]["outcomes"]["exact_end_candidate_value_equal"], 2)
            self.assertEqual(report["byForm"]["10-K"]["exact_end_candidate_value_over_1pct"], 1)
            self.assertEqual(report["byForm"]["10-K"]["period_end_variant_candidate_value_equal"], 1)
            self.assertEqual(report["byForm"]["10-K"]["ambiguous_companyfacts_duration_context_for_fsds_candidate"], 2)
            self.assertFalse(any(category.startswith("exact_period_") for form in report["byForm"].values() for category in form))
            self.assertEqual(report["counts"]["fsdsCandidateScan"]["matchingDimensionedRowsExcluded"], 1)
            self.assertEqual(report["counts"]["fsdsCandidateScan"]["candidateRowsMatchedToSourceKey"], 5)
            self.assertEqual(report["filedDateParity"]["status"], "failed")
            self.assertTrue(report["filedDateParity"]["pitQualificationBlocked"])
            self.assertEqual(report["filedDateParity"]["counts"]["matchedFiledDate"], 2)
            self.assertEqual(report["filedDateParity"]["counts"]["mismatchedFiledDate"], 1)
            self.assertEqual(report["filedDateParity"]["counts"]["invalidOrMissingFsdsFilingDateRow"], 1)
            self.assertEqual(report["filedDateParity"]["counts"]["ambiguousFsdsFilingDate"], 2)
            self.assertTrue(any(example["accession"] == accession_mismatch and example["result"] == "mismatched_filed_date" for example in report["filedDateParity"]["examples"]))
            self.assertIn("50", [example["companyFactsValue"] for example in report["numericCandidateDifferenceExamples"]])
            self.assertGreater(float(report["numericCandidateDifferenceExamples"][0]["differencePct"]), 1)
            self.assertTrue(any(example["periodEndVariant"] and example["differencePct"] == "0" for example in report["numericCandidateDifferenceExamples"]))
            report_manifest = root / "reconciliation.json.manifest.json"
            report_manifest.unlink()  # simulate interruption after report rename, before manifest rename
            recovered = RECONCILE_MODULE.reconcile(events, events_manifest, companyfacts, companyfacts_manifest, fsds, fsds_manifest, root / "reconciliation.json")
            self.assertEqual(recovered["status"], report["status"])
            self.assertTrue(report_manifest.exists())


if __name__ == "__main__":
    unittest.main()
