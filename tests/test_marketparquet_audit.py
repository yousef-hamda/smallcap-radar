import hashlib
import json
import sys
import tempfile
import unittest
from datetime import date
from pathlib import Path
from unittest.mock import patch

import pyarrow as pa
import pyarrow.parquet as pq

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from research.audit_marketparquet_sample import audit_capture


class MarketParquetAuditTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="marketparquet-audit-test-")
        self.root = Path(self.temp.name)
        self.capture_dir = self.root / "2026-10-28T12-00-01-123Z"
        self.capture_dir.mkdir(mode=0o700)
        self.data_path = self.capture_dir / "2026-10-26.parquet"
        self.manifest_path = self.capture_dir / "manifest.json"

    def tearDown(self):
        self.temp.cleanup()

    def write_fixture(self, opens=(10.0, 20.0), highs=(11.0, 21.0), symbols=("AAA", "BBB"), open_type=pa.float64()):
        table = pa.table({
            "date": pa.array([date(2026, 10, 26)] * len(symbols), type=pa.date32()),
            "symbol": pa.array(symbols, type=pa.string()),
            "asset_type": pa.array(["Stock"] * len(symbols), type=pa.string()),
            "open": pa.array(opens, type=open_type),
            "high": pa.array(highs, type=pa.float64()),
            "low": pa.array([9.0] * len(symbols), type=pa.float64()),
            "close": pa.array([10.5] * len(symbols), type=pa.float64()),
            "volume": pa.array([100.0] * len(symbols), type=pa.float64()),
        })
        pq.write_table(table, self.data_path)
        self.data_path.chmod(0o600)
        raw = self.data_path.read_bytes()
        self.manifest_path.write_text(json.dumps({
            "status": "PROSPECTIVE_PRICE_CAPTURE_QUARANTINED",
            "provider": "MarketParquet",
            "captureId": "2026-10-28T12-00-01-123Z",
            "capturedAt": "2026-10-28T12:00:01.123Z",
            "source": {"url": "https://marketparquet.com/api/data/download/stock_daily", "licenseUrl": "https://marketparquet.com/license", "finalUrlsStored": False},
            "files": [{"date": "2026-10-26", "path": str(self.data_path), "bytes": len(raw), "sha256": hashlib.sha256(raw).hexdigest()}],
            "admission": {"trainingEligible": False},
        }), encoding="utf-8")

    def test_valid_rows_pass_and_are_counted(self):
        self.write_fixture()
        parquet_reader = pq.ParquetFile
        with patch("research.audit_marketparquet_sample.pq.ParquetFile", wraps=parquet_reader) as reader:
            report = audit_capture(self.manifest_path)
        self.assertIsInstance(reader.call_args.args[0], pa.BufferReader)
        self.assertEqual(report["status"], "MARKETPARQUET_SAMPLE_STRUCTURAL_AUDIT_PASSED")
        self.assertEqual(report["rowCount"], 2)
        self.assertEqual(report["validRows"], 2)
        self.assertEqual(report["quarantinedOhlcvRows"], 0)
        self.assertEqual(report["manifestSha256"], hashlib.sha256(self.manifest_path.read_bytes()).hexdigest())

    def test_invalid_ohlc_is_counted_as_quarantine_not_silently_admitted(self):
        self.write_fixture(opens=(10.0, 22.0), highs=(11.0, 21.0))
        report = audit_capture(self.manifest_path)
        self.assertEqual(report["status"], "MARKETPARQUET_SAMPLE_AUDIT_PASSED_WITH_QUARANTINE")
        self.assertEqual(report["validRows"], 1)
        self.assertEqual(report["quarantinedOhlcvRows"], 1)
        self.assertEqual(report["files"][0]["invalidOhlcv"], 1)
        example = report["files"][0]["quarantinedOhlcvExamples"][0]
        self.assertEqual(example["symbol"], "BBB")
        self.assertEqual(example["issues"], ["high_below_open_close_or_low"])
        self.assertEqual(example["open"], 22.0)

    def test_duplicate_identity_key_fails_closed(self):
        self.write_fixture(symbols=("AAA", "AAA"))
        with self.assertRaisesRegex(ValueError, "identity/key integrity"):
            audit_capture(self.manifest_path)

    def test_changed_parquet_bytes_fail_hash_verification(self):
        self.write_fixture()
        self.data_path.write_bytes(self.data_path.read_bytes() + b"x")
        with self.assertRaisesRegex(ValueError, "SHA-256 mismatch"):
            audit_capture(self.manifest_path)

    def test_boolean_ohlc_column_is_rejected_by_exact_arrow_schema(self):
        self.write_fixture(opens=(True, False), open_type=pa.bool_())
        with self.assertRaisesRegex(ValueError, "column open has type bool"):
            audit_capture(self.manifest_path)

    def test_manifest_rejects_path_traversal_and_duplicate_dates(self):
        self.write_fixture()
        manifest = json.loads(self.manifest_path.read_text(encoding="utf-8"))
        manifest["files"][0]["path"] = str(self.root.parent / "outside.parquet")
        self.manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "escapes the immutable capture directory"):
            audit_capture(self.manifest_path)
        manifest["files"][0]["path"] = str(self.data_path)
        manifest["files"].append(dict(manifest["files"][0]))
        self.manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "duplicate daily dates"):
            audit_capture(self.manifest_path)

    def test_manifest_rejects_impossible_capture_timestamp(self):
        self.write_fixture()
        manifest = json.loads(self.manifest_path.read_text(encoding="utf-8"))
        manifest["capturedAt"] = "2026-02-30T12:00:01.123Z"
        self.manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "not a real UTC instant"):
            audit_capture(self.manifest_path)

    def test_manifest_rejects_more_than_seven_daily_files(self):
        self.write_fixture()
        manifest = json.loads(self.manifest_path.read_text(encoding="utf-8"))
        manifest["files"] = manifest["files"] * 8
        self.manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "between 1 and 7 files"):
            audit_capture(self.manifest_path)

    def test_raw_price_file_must_remain_private(self):
        self.write_fixture()
        self.data_path.chmod(0o644)
        with self.assertRaisesRegex(ValueError, "not private"):
            audit_capture(self.manifest_path)


if __name__ == "__main__":
    unittest.main()
