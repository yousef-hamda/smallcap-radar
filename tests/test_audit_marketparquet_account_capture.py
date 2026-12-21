from __future__ import annotations

import hashlib
import json
import sys
import tempfile
import unittest
from datetime import date
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / ".local-data" / "python-deps"))
import pyarrow as pa
import pyarrow.parquet as pq

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from research.audit_marketparquet_account_capture import audit_capture


class MarketParquetAccountCaptureAuditTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="marketparquet-account-audit-")
        self.root = Path(self.temp.name)
        self.rights_snapshot_root = self.root / "rights"
        self.rights_snapshot_root.mkdir(mode=0o700)
        self.rights_snapshot_path = self.rights_snapshot_root / "marketparquet" / "free-account-license.html"
        self.rights_snapshot_path.parent.mkdir(mode=0o700)
        self.rights_snapshot_bytes = b"synthetic captured provider terms fixture"
        self.rights_snapshot_path.write_bytes(self.rights_snapshot_bytes)
        self.rights_snapshot_path.chmod(0o600)
        self.provider_confirmation_path = self.rights_snapshot_root / "marketparquet" / "provider-confirmation.eml"
        self.provider_confirmation_bytes = b"synthetic provider-written confirmation fixture"
        self.provider_confirmation_path.write_bytes(self.provider_confirmation_bytes)
        self.provider_confirmation_path.chmod(0o600)
        self.capture_id = "2026-10-31T12-00-00-000Z"
        self.capture_dir = self.root / self.capture_id
        self.capture_dir.mkdir(mode=0o700)
        self.capture_dir.chmod(0o700)
        self.file_path = self.capture_dir / "2026-10-30.parquet"
        self.manifest_path = self.capture_dir / "manifest.json"

    def tearDown(self):
        self.temp.cleanup()

    def write_capture(self, symbols=("AAA", "BBB"), opens=(10.0, 20.0), highs=(11.0, 21.0)):
        table = pa.table({
            "date": pa.array([date(2026, 10, 30)] * len(symbols), type=pa.date32()),
            "symbol": pa.array(symbols, type=pa.string()),
            "asset_type": pa.array(["Stock"] * len(symbols), type=pa.string()),
            "open": pa.array(opens, type=pa.float64()),
            "high": pa.array(highs, type=pa.float64()),
            "low": pa.array([9.0] * len(symbols), type=pa.float64()),
            "close": pa.array([10.5] * len(symbols), type=pa.float64()),
            "volume": pa.array([100.0] * len(symbols), type=pa.float64()),
        })
        pq.write_table(table, self.file_path)
        self.file_path.chmod(0o600)
        raw = self.file_path.read_bytes()
        manifest = {
            "status": "CAPTURED_FREE_SAMPLE_QUARANTINED",
            "provider": "MarketParquet",
            "captureId": self.capture_id,
            "capturedAt": "2026-10-31T12:00:00.000Z",
            "query": {"assetType": "stock_daily", "start": "2026-10-30", "end": "2026-10-31", "providerReturnedFiles": 1},
            "source": {
                "api": "https://marketparquet.com/api/v1/manifest/stock_daily",
                "license": "https://marketparquet.com/license",
                "terms": "https://marketparquet.com/terms",
            },
            "rights": {
                "status": "CONFIRMED_BY_PINNED_PROVIDER_WRITTEN_SCOPE_REVIEW",
                "providerWrittenConfirmation": True,
                "permissions": {
                    "localModelTraining": True,
                    "persistentLocalStorage": True,
                    "retentionOfDerivedWeights": True,
                    "rawRedistribution": False,
                },
                "source": "MarketParquet free-account stock_daily",
                "scope": "Local research captures and derived model weights only; no redistribution.",
                "reviewer": "synthetic-test-reviewer",
                "license": "Synthetic fixture license assertion",
                "reviewedAt": "2026-10-31T12:00:00.000Z",
                "licenseEvidence": {
                    "url": "https://marketparquet.com/license",
                    "snapshotRef": "marketparquet/free-account-license.html",
                    "snapshotSha256": hashlib.sha256(self.rights_snapshot_bytes).hexdigest(),
                    "capturedAt": "2026-10-31T11:00:00.000Z",
                },
                "providerConfirmationEvidence": {
                    "source": "synthetic provider email",
                    "snapshotRef": "marketparquet/provider-confirmation.eml",
                    "snapshotSha256": hashlib.sha256(self.provider_confirmation_bytes).hexdigest(),
                    "capturedAt": "2026-10-31T11:30:00.000Z",
                },
            },
            "files": [{"date": "2026-10-30", "file": self.file_path.name, "bytes": len(raw), "sha256": hashlib.sha256(raw).hexdigest()}],
            "bytes": len(raw),
            "admission": {"trainingEligible": False, "productionEligible": False},
        }
        self.manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
        self.manifest_path.chmod(0o600)

    def test_valid_private_capture_passes_structural_audit(self):
        self.write_capture()
        report = audit_capture(self.manifest_path, self.rights_snapshot_root)
        self.assertEqual(report["status"], "MARKETPARQUET_ACCOUNT_CAPTURE_STRUCTURAL_AUDIT_PASSED")
        self.assertEqual(report["rowCount"], 2)
        self.assertEqual(report["validRows"], 2)
        self.assertEqual(report["uniqueSymbolsAcrossCapture"], 2)
        self.assertFalse(report["trainingEligible"])

    def test_malformed_ohlc_is_reported_but_quarantined(self):
        self.write_capture(opens=(10.0, 22.0), highs=(11.0, 21.0))
        report = audit_capture(self.manifest_path, self.rights_snapshot_root)
        self.assertEqual(report["status"], "MARKETPARQUET_ACCOUNT_CAPTURE_AUDITED_WITH_QUARANTINE")
        self.assertEqual(report["validRows"], 1)
        self.assertEqual(report["quarantinedOhlcvRows"], 1)
        self.assertEqual(report["files"][0]["quarantinedOhlcvExamples"][0]["symbol"], "BBB")

    def test_changed_parquet_hash_duplicate_keys_and_rights_promotion_fail(self):
        self.write_capture()
        self.file_path.write_bytes(self.file_path.read_bytes() + b"x")
        with self.assertRaisesRegex(ValueError, "SHA-256 mismatch"):
            audit_capture(self.manifest_path, self.rights_snapshot_root)
        self.write_capture(symbols=("AAA", "AAA"))
        with self.assertRaisesRegex(ValueError, "identity/key integrity"):
            audit_capture(self.manifest_path, self.rights_snapshot_root)
        self.write_capture()
        self.provider_confirmation_path.write_bytes(self.provider_confirmation_bytes)
        self.provider_confirmation_path.chmod(0o600)
        manifest = json.loads(self.manifest_path.read_text(encoding="utf-8"))
        manifest["rights"]["status"] = "CONFIRMED"
        self.manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "pinned provider written-scope review status"):
            audit_capture(self.manifest_path, self.rights_snapshot_root)

    def test_rights_assertion_requires_scoped_pinned_evidence_but_is_not_legal_validation(self):
        self.write_capture()
        manifest = json.loads(self.manifest_path.read_text(encoding="utf-8"))
        manifest["rights"]["permissions"]["rawRedistribution"] = True
        self.manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "local-only scope"):
            audit_capture(self.manifest_path, self.rights_snapshot_root)

        self.write_capture()
        manifest = json.loads(self.manifest_path.read_text(encoding="utf-8"))
        manifest["rights"]["licenseEvidence"]["snapshotSha256"] = "not-a-hash"
        self.manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "invalid snapshot SHA-256"):
            audit_capture(self.manifest_path, self.rights_snapshot_root)

        self.write_capture()
        manifest = json.loads(self.manifest_path.read_text(encoding="utf-8"))
        manifest["rights"].pop("providerConfirmationEvidence")
        self.manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "separately pinned provider-written confirmation"):
            audit_capture(self.manifest_path, self.rights_snapshot_root)

        self.write_capture()
        self.provider_confirmation_path.write_bytes(b"changed provider confirmation")
        with self.assertRaisesRegex(ValueError, "provider confirmation snapshot bytes do not match"):
            audit_capture(self.manifest_path, self.rights_snapshot_root)

        self.write_capture()
        self.provider_confirmation_path.write_bytes(self.provider_confirmation_bytes)
        self.provider_confirmation_path.chmod(0o600)
        manifest = json.loads(self.manifest_path.read_text(encoding="utf-8"))
        manifest["rights"]["providerConfirmationEvidence"]["capturedAt"] = "2026-10-31T12:01:00.000Z"
        self.manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "review predates the pinned provider confirmation"):
            audit_capture(self.manifest_path, self.rights_snapshot_root)

        self.write_capture()
        self.provider_confirmation_path.write_bytes(self.provider_confirmation_bytes)
        self.provider_confirmation_path.chmod(0o600)
        report = audit_capture(self.manifest_path, self.rights_snapshot_root)
        self.assertIn("does not authenticate the provider statement or interpret the license", report["scope"])

    def test_manifest_rejects_invalid_dates_or_training_eligibility(self):
        self.write_capture()
        manifest = json.loads(self.manifest_path.read_text(encoding="utf-8"))
        manifest["capturedAt"] = "2026-02-30T12:00:00.000Z"
        self.manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "real UTC ISO instant"):
            audit_capture(self.manifest_path, self.rights_snapshot_root)
        self.write_capture()
        manifest = json.loads(self.manifest_path.read_text(encoding="utf-8"))
        manifest["admission"]["trainingEligible"] = True
        self.manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "training- and production-ineligible"):
            audit_capture(self.manifest_path, self.rights_snapshot_root)

    def test_world_readable_raw_file_is_rejected(self):
        self.write_capture()
        self.file_path.chmod(0o644)
        with self.assertRaisesRegex(ValueError, "not private"):
            audit_capture(self.manifest_path, self.rights_snapshot_root)


if __name__ == "__main__":
    unittest.main()
