import gzip
import hashlib
import importlib.util
import json
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("audit_sec_companyfacts_fsds_filed_dates", ROOT / "research" / "audit-sec-companyfacts-fsds-filed-dates.py")
AUDIT = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = AUDIT
SPEC.loader.exec_module(AUDIT)


class SecCompanyFactsFsdsFiledDateAuditTests(unittest.TestCase):
    def test_compares_accession_dates_and_reports_later_fsds_date(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            events = root / "events.jsonl.gz"
            event_rows = [
                {"cik": 2098, "metrics": {"revenue": {"status": "available", "sources": [{"accession": "0001564590-20-038456", "filedDate": "2020-08-07", "availabilityBoundDate": "2020-08-10", "availableAtConservativeUtc": "2020-08-11T12:00:00Z"}]}}},
                {"cik": 3146, "metrics": {"revenue": {"status": "available", "sources": [{"accession": "0001564590-20-038456", "filedDate": "2020-08-07", "availabilityBoundDate": "2020-08-10", "availableAtConservativeUtc": "2020-08-11T12:00:00Z"}]}}},  # Co-filer CIK shares the accession date.
                {"cik": 9999, "metrics": {"revenue": {"status": "available", "sources": [{"accession": "0000009999-20-000001", "filedDate": "2020-08-07"}]}}},
            ]
            with gzip.open(events, "wt", encoding="utf-8") as stream:
                for row in event_rows:
                    stream.write(json.dumps(row) + "\n")
            events_manifest = root / "events.jsonl.gz.manifest.json"
            events_manifest.write_text(json.dumps({"status": "SEC_PIT_ISSUER_FEATURE_EVENTS_BUILT", "output": {"bytes": events.stat().st_size, "sha256": AUDIT.sha256_file(events)}, "counts": {"normalizationAndSelection": {"factsWithoutSecSubmissionMetadataQuarantined": 7}}}), encoding="utf-8")

            archives_dir = root / "archives"
            archives_dir.mkdir()
            quarters = []
            for index in range(71):
                year = 2009 + index // 4
                quarter = index % 4 + 1
                name = f"{year}q{quarter}.zip"
                archive_path = archives_dir / name
                with zipfile.ZipFile(archive_path, "w", zipfile.ZIP_DEFLATED) as archive:
                    submissions = "adsh\tcik\tform\tperiod\tfiled\taccepted\tprevrpt\n"
                    if index == 0:
                        submissions += "0001564590-20-038456\t2098\t10-Q\t20200630\t20200810\t2020-08-07 20:12:00.0\t0\n"
                    archive.writestr("sub.txt", submissions)
                    archive.writestr("num.txt", "adsh\ttag\tversion\tddate\tqtrs\tuom\tcoreg\tvalue\tfootnote\n")
                quarters.append({"file": name, "bytes": archive_path.stat().st_size, "sha256": AUDIT.sha256_file(archive_path)})
            fsds_manifest = root / "fsds.manifest.json"
            fsds_manifest.write_text(json.dumps({"status": "SEC_FSDS_PIT_FACTS_NORMALIZED_WITH_ORPHANS", "coverage": {"completeWithinRange": True, "missingQuarters": []}, "inputQuarters": quarters}), encoding="utf-8")

            _date_index, date_source = AUDIT.DATES.load_date_index(archives_dir, fsds_manifest)
            events_manifest.write_text(json.dumps({"status": "SEC_PIT_ISSUER_FEATURE_EVENTS_BUILT", "output": {"bytes": events.stat().st_size, "sha256": AUDIT.sha256_file(events)}, "fsdsSubmissionDateSource": date_source, "counts": {"normalizationAndSelection": {"factsWithoutSecSubmissionMetadataQuarantined": 7}}}), encoding="utf-8")

            report = AUDIT.compare(events, events_manifest, archives_dir, fsds_manifest)
            self.assertEqual(report["counts"]["selectedCikAccessions"], 3)
            self.assertEqual(report["counts"]["results"]["event_availability_corrected_to_sec_bound"], 2)
            self.assertEqual(report["counts"]["results"]["missing_fsds_submission"], 1)
            self.assertEqual(report["counts"]["secAvailabilityBoundMinusCompanyFactsDays"], {"3": 2})
            self.assertEqual(report["counts"]["diagnostics"]["companyFactsCikNotInFsdsPrimarySubmissionCik"], 1)
            self.assertEqual(report["counts"]["upstreamFactsWithoutSecSubmissionMetadataQuarantined"], 7)
            self.assertEqual(report["pitQualification"]["status"], "blocked")
            self.assertEqual(report["pitQualification"]["qualifiedScope"], "emitted selected sources only; upstream quarantined facts are excluded")
            self.assertFalse(report["trainingEligible"])

    def test_requires_upstream_quarantine_count_to_be_pinned(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            events = root / "events.jsonl.gz"
            with gzip.open(events, "wt", encoding="utf-8"):
                pass
            manifest = root / "events.jsonl.gz.manifest.json"
            manifest.write_text(json.dumps({"status": "SEC_PIT_ISSUER_FEATURE_EVENTS_BUILT", "output": {"bytes": events.stat().st_size, "sha256": AUDIT.sha256_file(events)}}), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "factsWithoutSecSubmissionMetadataQuarantined"):
                AUDIT.compare(events, manifest, root, root / "missing-fsds-manifest.json")


if __name__ == "__main__":
    unittest.main()
