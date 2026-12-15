from __future__ import annotations

import importlib.util
import json
import tempfile
import unittest
import zipfile
from pathlib import Path

MODULE_PATH = Path(__file__).resolve().parents[1] / "research" / "capture-sec-submission-dates.py"
SPEC = importlib.util.spec_from_file_location("capture_sec_submission_dates_test", MODULE_PATH)
MODULE = importlib.util.module_from_spec(SPEC)
assert SPEC and SPEC.loader
SPEC.loader.exec_module(MODULE)


class FakeResponse:
    status = 200

    def __init__(self, payload: dict):
        self.body = json.dumps(payload).encode()
        self.headers = {"Content-Type": "application/json", "Content-Encoding": "identity"}

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return None

    def read(self):
        return self.body


def submissions(accessions: list[str], filed: list[str], accepted: list[str], forms: list[str]) -> dict:
    return {"filings": {"recent": {"accessionNumber": accessions, "filingDate": filed,
                                    "acceptanceDateTime": accepted, "form": forms}, "files": []}}


class CaptureSECSubmissionDateTests(unittest.TestCase):
    def test_selected_companyfacts_candidates_are_accession_keyed_and_deduplicated(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "facts.zip"
            payload = {"cik": 1750, "facts": {"us-gaap": {"RevenueFromContractWithCustomerExcludingAssessedTax": {
                "units": {"USD": [
                    {"accn": "0001104659-16-146237", "filed": "2016-09-23", "start": "2016-04-01", "end": "2016-06-30", "form": "10-Q", "val": 100},
                    {"accn": "0001104659-16-146237", "filed": "2016-09-23", "start": "2016-04-01", "end": "2016-06-30", "form": "10-Q", "val": 100},
                    {"accn": "0001104659-16-146238", "filed": "2016-09-24", "start": "2016-04-01", "end": "2016-06-30", "form": "10-Q", "val": 100},
                    {"accn": "0001104659-16-146240", "filed": "2016-09-24", "start": "2016-04-01", "end": "2016-06-30", "form": "DEF 14A", "val": 100},
                    {"accn": "0001104659-16-146241", "filed": "2016-09-23", "start": "2016-09-01", "end": "2016-09-30", "form": "10-Q", "val": 1},
                ]},
            }, "CustomRevenue": {"units": {"USD": [{"accn": "0001104659-16-146239", "filed": "2016-09-24", "end": "2016-06-30"}]}}}}}
            with zipfile.ZipFile(path, "w") as archive:
                archive.writestr("CIK0000001750.json", json.dumps(payload))
            rows = MODULE.derive_missing_accessions(path, {"0001104659-16-146238": {"filedDate": "2016-09-24"}})
        self.assertEqual(set(rows), {"0001104659-16-146237", "0001104659-16-146241"})
        self.assertEqual(rows["0001104659-16-146237"]["ciks"], {1750})
        self.assertEqual(rows["0001104659-16-146237"]["facts"], 2)

    def test_companyfacts_member_cik_mismatch_is_rejected(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "facts.zip"
            with zipfile.ZipFile(path, "w") as archive:
                archive.writestr("CIK0000001750.json", json.dumps({"cik": 1800, "facts": {}}))
            with self.assertRaises(ValueError):
                MODULE.derive_missing_accessions(path, {})

    def test_historical_submission_file_url_must_be_safe(self):
        payload = {"filings": {"files": [
            {"name": "CIK0000001750-submissions-001.json", "filingFrom": "2016-01-01", "filingTo": "2016-12-31"},
            {"name": "CIK0000001750-submissions-002.json", "filingFrom": "2017-01-01", "filingTo": "2017-12-31"},
        ]}}
        self.assertEqual(MODULE.historical_urls(payload), [MODULE.BASE_URL + "CIK0000001750-submissions-001.json", MODULE.BASE_URL + "CIK0000001750-submissions-002.json"])
        self.assertEqual(MODULE.historical_urls(payload, {"2016-09-23"}), [MODULE.BASE_URL + "CIK0000001750-submissions-001.json"])
        with self.assertRaises(ValueError):
            MODULE.historical_urls({"filings": {"files": [{"name": "../../secrets.json"}]}})

    def test_resolution_uses_exact_accession_and_preserves_cik_difference(self):
        candidate = {"0001104659-16-146237": {"ciks": {1750, 9999}, "filedDates": {"2016-09-23"}, "forms": {"10-Q"}, "facts": 4}}
        rows = [{"accessionNumber": "0001104659-16-146237", "filingDate": "2016-09-23",
                 "acceptanceDateTime": "2016-09-23T15:42:42.000Z", "form": "10-Q"}]
        resolved, unresolved = MODULE.resolve_candidates(candidate, rows)
        self.assertEqual(len(resolved), 1)
        self.assertEqual(resolved[0]["companyFactsCiks"], [1750, 9999])
        self.assertEqual(resolved[0]["secSubmittingCik"], 1104659)
        self.assertEqual(resolved[0]["availabilityBoundDate"], "2016-09-23")
        self.assertEqual(unresolved, [])

    def test_missing_conflicting_and_malformed_metadata_fail_closed(self):
        candidate = {"0000001750-16-000001": {"ciks": {1750}, "filedDates": {"2016-09-23"}, "forms": {"10-Q"}, "facts": 1}}
        rows = [
            {"accessionNumber": "0000001750-16-000001", "filingDate": "2016-09-23", "acceptanceDateTime": "2016-09-23T15:42:42Z", "form": "10-Q"},
            {"accessionNumber": "0000001750-16-000001", "filingDate": "2016-09-24", "acceptanceDateTime": "2016-09-23T15:42:42Z", "form": "10-Q"},
        ]
        resolved, unresolved = MODULE.resolve_candidates(candidate, rows)
        self.assertEqual(resolved, [])
        self.assertEqual(unresolved[0]["reason"], "missing_or_conflicting_sec_submission_rows")
        rows[0]["acceptanceDateTime"] = "2016-09-23 15:42:42"
        _resolved, unresolved = MODULE.resolve_candidates(candidate, rows[:1])
        self.assertEqual(unresolved[0]["reason"], "invalid_sec_acceptance_timestamp")

    def test_form_conflict_stays_unresolved(self):
        candidate = {"0000001750-16-000001": {"ciks": {1750}, "filedDates": {"2016-09-23"}, "forms": {"10-Q"}, "facts": 1}}
        row = {"accessionNumber": "0000001750-16-000001", "filingDate": "2016-09-23", "acceptanceDateTime": "2016-09-23T15:42:42Z", "form": "8-K"}
        resolved, unresolved = MODULE.resolve_candidates(candidate, [row])
        self.assertEqual(resolved, [])
        self.assertEqual(unresolved[0]["reason"], "sec_form_conflicts_with_companyfacts")

    def test_parallel_arrays_must_have_matching_lengths(self):
        with self.assertRaises(ValueError):
            MODULE.parallel_submissions(submissions(["0000001750-16-000001"], [], ["2016-09-23T00:00:00Z"], ["10-Q"]))

    def test_historical_fragment_root_level_parallel_arrays_are_supported(self):
        payload = {"accessionNumber": ["0000001750-16-000001"], "filingDate": ["2016-09-23"],
                   "acceptanceDateTime": ["2016-09-23T15:42:42.000Z"], "form": ["10-Q"]}
        rows = MODULE.parallel_submissions(payload)
        self.assertEqual(rows[0]["accessionNumber"], "0000001750-16-000001")

    def test_raw_response_capture_is_hash_checked_and_retains_retrieval_time(self):
        payload = submissions(["0000001750-16-000001"], ["2016-09-23"], ["2016-09-23T15:42:42.000Z"], ["10-Q"])
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            opener = lambda *_args, **_kwargs: FakeResponse(payload)
            first = MODULE.capture_response(MODULE.sec_url_for_cik(1750), root, "Small Cap Radar (contact@example.org)", opener=opener, sleep=lambda _delay: None)
            resumed = MODULE.capture_response(MODULE.sec_url_for_cik(1750), root, "Small Cap Radar (contact@example.org)", opener=opener, sleep=lambda _delay: None)
            self.assertEqual(first["sha256"], resumed["sha256"])
            self.assertTrue(resumed["resumed"])
            self.assertTrue(resumed["retrievedAt"])
            raw = root / first["path"]
            raw.write_bytes(raw.read_bytes() + b" ")
            with self.assertRaises(ValueError):
                MODULE.capture_response(MODULE.sec_url_for_cik(1750), root, "Small Cap Radar (contact@example.org)", opener=opener, sleep=lambda _delay: None)

    def test_date_index_accepts_only_raw_hash_verified_fallback_records(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            raw_path = root / "responses" / "CIK0000001750.json"
            raw_path.parent.mkdir()
            raw = json.dumps(submissions(["0001104659-16-146237"], ["2016-09-23"],
                                         ["2016-09-23T15:42:42.000Z"], ["10-Q"])).encode()
            raw_path.write_bytes(raw)
            record = {"accession": "0001104659-16-146237", "companyFactsCiks": [1750],
                      "secSubmittingCik": 1104659, "companyFactsFiledDates": ["2016-09-23"],
                      "secFiledDate": "2016-09-23", "secAcceptedAt": "2016-09-23T15:42:42.000Z",
                      "secAcceptedDate": "2016-09-23", "secForm": "10-Q", "availabilityBoundDate": "2016-09-23"}
            raw_metadata = {"url": MODULE.sec_url_for_cik(1750), "path": "responses/CIK0000001750.json",
                            "bytes": len(raw), "sha256": MODULE.sha256_bytes(raw),
                            "retrievedAt": "2026-10-28T00:00:00Z", "response": {"contentEncoding": "identity"}}
            (raw_path.parent / "CIK0000001750.json.meta.json").write_text(json.dumps(raw_metadata))
            manifest = {"status": "SEC_SUBMISSIONS_DATE_OVERLAY_CAPTURED", "captureRoot": str(root),
                        "rawResponses": [raw_metadata], "records": [record], "unresolvedAccessionCount": 0}
            context_path = root / "capture-context.json"
            context = {"status": "SEC_SUBMISSIONS_CAPTURE_CONTEXT", "captureRoot": str(root),
                       "builderHashes": {"capture.py": "a" * 64}}
            context_path.write_text(json.dumps(context))
            Path(str(context_path) + ".sha256").write_text(f"{MODULE.sha256_file(context_path)}  capture-context.json\n")
            manifest_path = root / "manifest.json"
            manifest_path.write_text(json.dumps(manifest))
            Path(str(manifest_path) + ".sha256").write_text(f"{MODULE.sha256_file(manifest_path)}  manifest.json\n")
            index = {}
            metadata = MODULE.DATES._load_sec_submissions_fallback(index, manifest_path)
            self.assertEqual(metadata["resolvedAccessionCount"], 1)
            self.assertEqual(index[record["accession"]]["acceptedDate"], "2016-09-23")
            raw_path.write_bytes(raw + b" ")
            with self.assertRaises(ValueError):
                MODULE.DATES._load_sec_submissions_fallback({}, manifest_path)

            raw_path.write_bytes(raw)
            manifest["records"][0]["secSubmittingCik"] = 1750
            manifest_path.write_text(json.dumps(manifest))
            Path(str(manifest_path) + ".sha256").write_text(f"{MODULE.sha256_file(manifest_path)}  manifest.json\n")
            with self.assertRaises(ValueError):
                MODULE.DATES._load_sec_submissions_fallback({}, manifest_path)


if __name__ == "__main__":
    unittest.main()
