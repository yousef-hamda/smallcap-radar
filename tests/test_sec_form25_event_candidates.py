from __future__ import annotations

import copy
import hashlib
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "research"))
from sec_form25_event_candidates import _cik, audit_report, build_report, write_immutable_report  # noqa: E402


def digest(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


def case(event_id: str, cik: str, date_value: str, source_accession: str | None = None) -> dict:
    return {
        "eventId": digest(event_id), "sourceRowHash": digest(f"row-{event_id}"),
        "issuerCik": cik, "delistDate": date_value, "ticker": f"T{event_id}",
        "sec_id": f"ID-{event_id}", "sourceDelistingAccession": source_accession,
    }


def candidate(form: str, accession: str, filing_date: str, context_ciks: list[str], prefix: str = "0000876661") -> dict:
    return {
        "form": form, "accessionNumber": accession, "filingDate": filing_date,
        "submissionContextCiks": context_ciks, "accessionPrefixCik": prefix,
        "primaryDocument": "xslF25X02/primary_doc.xml",
        "primaryDocumentUrl": f"https://www.sec.gov/Archives/edgar/data/{prefix}/{accession.replace('-', '')}/xslF25X02/primary_doc.xml",
        "candidateId": digest(accession), "assertsSecurityIdentity": False,
        "assertsActualDelisting": False, "trainingEligible": False,
    }


class Form25CandidateTest(unittest.TestCase):
    def setUp(self) -> None:
        self.queue = {
            "status": "SEC_TERMINAL_PAYOUT_CANDIDATE_DISCOVERY_ONLY",
            "eventVerified": False, "trainingEligible": False,
            "primaryDocumentAvailableLocally": False,
            "caseRecords": [
                case("a", "123", "2020-10-23", "0000876661-20-000911"),
                case("b", "456", "2020-05-01"),
                case("c", None, "2020-05-01"),
            ],
        }
        self.candidates = [
            candidate("25-NSE", "0000876661-20-000911", "2020-10-13", ["0000000123"]),
            candidate("25", "0000000456-20-000001", "2020-04-21", ["456"], "0000000456"),
            candidate("25/A", "0000000456-20-000002", "2020-04-21", ["456"], "0000000456"),
            candidate("8-A12B", "0000000456-20-000003", "2020-04-21", ["456"], "0000000456"),
            candidate("25", "0000000456-20-000004", "2020-04-17", ["456"], "0000000456"),
        ]
        self.sources = {"queue": {"path": "queue.json", "sha256": digest("queue")},
                        "candidateIndex": {"path": "index.jsonl", "sha256": digest("index"),
                                           "manifestPath": "index.manifest.json", "manifestSha256": digest("manifest"),
                                           "rowCount": len(self.candidates)}}

    def test_effective_date_and_exact_accession_link_stay_unverified(self) -> None:
        report = build_report(self.queue, self.candidates, self.sources, "2026-10-28T00:00:00Z")
        self.assertEqual(report["counts"]["queueCases"], 3)
        self.assertEqual(report["counts"]["matchedQueueCases"], 2)
        self.assertEqual(report["counts"]["uniqueMatchedForm25Accessions"], 3)
        self.assertEqual(report["counts"]["caseAccessionLinks"], 3)
        self.assertEqual(report["counts"]["queueCasesWithExactSourceAccessionMatch"], 1)
        row = next(item for item in report["links"] if item["tickerCandidate"] == "Ta")
        self.assertEqual(row["statutoryEffectiveDateCandidate"], "2020-10-23")
        self.assertEqual(row["eventDateOffsetDays"], 0)
        self.assertTrue(row["accessionMatchesQueueSource"])
        self.assertFalse(row["securityIdentityEstablished"])
        self.assertFalse(row["eventVerified"])
        self.assertFalse(row["trainingEligible"])

    def test_keeps_amendments_separate_and_ignores_filings_outside_tolerance(self) -> None:
        report = build_report(self.queue, self.candidates, self.sources, "2026-10-28T00:00:00Z")
        amendment = next(row for row in report["links"] if row["form"] == "25/A")
        self.assertTrue(amendment["isAmendment"])
        self.assertFalse(any(row["accessionNumber"] == "0000000456-20-000004" for row in report["links"]))

    def test_rejects_duplicate_accessions_invalid_calendar_dates_and_identity_claims(self) -> None:
        duplicate = self.candidates + [copy.deepcopy(self.candidates[0])]
        with self.assertRaisesRegex(ValueError, "repeats Form 25 accession"):
            build_report(self.queue, duplicate, self.sources, "2026-10-28T00:00:00Z")
        malformed = copy.deepcopy(self.candidates)
        malformed[0]["filingDate"] = "2020-02-30"
        with self.assertRaisesRegex(ValueError, "real ISO date"):
            build_report(self.queue, malformed, self.sources, "2026-10-28T00:00:00Z")
        promoted = copy.deepcopy(self.candidates)
        promoted[0]["assertsSecurityIdentity"] = True
        with self.assertRaisesRegex(ValueError, "prohibited identity"):
            build_report(self.queue, promoted, self.sources, "2026-10-28T00:00:00Z")
        bad_prefix = copy.deepcopy(self.candidates)
        bad_prefix[0]["accessionPrefixCik"] = "999"
        with self.assertRaisesRegex(ValueError, "accessionPrefixCik disagrees"):
            build_report(self.queue, bad_prefix, self.sources, "2026-10-28T00:00:00Z")

    def test_three_day_tolerance_boundary_and_exact_event_id_uniqueness(self) -> None:
        boundary_candidates = [candidate("25-NSE", "0000876661-20-000090", "2020-04-18", ["456"])]
        report = build_report(self.queue, boundary_candidates, self.sources, "2026-10-28T00:00:00Z")
        self.assertEqual(report["counts"]["matchedQueueCases"], 1)
        self.assertEqual(report["links"][0]["eventDateOffsetDays"], 3)
        duplicate_case = copy.deepcopy(self.queue)
        duplicate_case["caseRecords"].append(copy.deepcopy(duplicate_case["caseRecords"][0]))
        with self.assertRaisesRegex(ValueError, "duplicate eventId"):
            build_report(duplicate_case, self.candidates, self.sources, "2026-10-28T00:00:00Z")
        self.assertEqual(_cik("000123", "test"), "123")
        self.assertEqual(_cik(123, "test"), "123")
        for invalid in (0, "000", -1, "12345678901", True):
            with self.assertRaisesRegex(ValueError, "positive SEC CIK"):
                _cik(invalid, "test")

    def test_replay_audit_detects_mutation_and_accepts_exact_report(self) -> None:
        report = build_report(self.queue, self.candidates, self.sources, "2026-10-28T00:00:00Z")
        with tempfile.TemporaryDirectory(dir=".local-data") as directory:
            os.chmod(directory, 0o700)
            path = write_immutable_report(report, Path(directory) / "report.json")
            result = audit_report(path, self.queue, self.candidates, self.sources)
            self.assertEqual(result["status"], "SEC_FORM25_EFFECTIVE_DATE_CANDIDATE_REPLAY_AUDIT_PASSED")
            alias = Path(directory) / "report-link.json"
            alias.symlink_to(path)
            with self.assertRaisesRegex(ValueError, "symlink path rejected"):
                audit_report(alias, self.queue, self.candidates, self.sources)
            raw = path.read_bytes()
            changed = json.loads(raw)
            changed["links"][0]["eventVerified"] = True
            path.write_text(json.dumps(changed), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "prohibited promotion"):
                audit_report(path, self.queue, self.candidates, self.sources)
            path.write_bytes(raw)
            Path(str(path) + ".manifest.json").unlink()
            with self.assertRaisesRegex(ValueError, "absent or not a regular file"):
                audit_report(path, self.queue, self.candidates, self.sources)

    def test_refuses_overwrite_and_paths_outside_private_local_data(self) -> None:
        report = build_report(self.queue, self.candidates, self.sources, "2026-10-28T00:00:00Z")
        with tempfile.TemporaryDirectory(dir=".local-data") as directory:
            os.chmod(directory, 0o700)
            path = Path(directory) / "report.json"
            write_immutable_report(report, path)
            with self.assertRaises(FileExistsError):
                write_immutable_report(report, path)
            orphan_manifest_target = Path(str(path) + ".manifest.json")
            orphan_manifest_target.write_text("collision", encoding="utf-8")
            second = Path(directory) / "new-report.json"
            Path(str(second) + ".manifest.json").write_text("collision", encoding="utf-8")
            with self.assertRaises(FileExistsError):
                write_immutable_report(report, second)
            self.assertFalse(second.exists(), "a manifest collision must not leave an unmanifested report")
        with self.assertRaisesRegex(ValueError, "under .local-data"):
            write_immutable_report(report, Path("/tmp/unsafe-form25-report.json"))
        with tempfile.TemporaryDirectory(dir=".local-data") as target:
            alias = Path(".local-data/form25-output-symlink-test")
            try:
                alias.symlink_to(Path(target).resolve(), target_is_directory=True)
                with self.assertRaisesRegex(ValueError, "symlink path rejected"):
                    write_immutable_report(report, alias / "escape.json")
            finally:
                alias.unlink(missing_ok=True)


if __name__ == "__main__":
    unittest.main()
