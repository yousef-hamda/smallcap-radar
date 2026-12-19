import hashlib
import importlib.util
import json
import tempfile
import unittest
import zipfile
from pathlib import Path

MODULE_PATH = Path(__file__).resolve().parents[1] / "research" / "audit-boris-us-stocks.py"
SPEC = importlib.util.spec_from_file_location("audit_boris_us_stocks", MODULE_PATH)
AUDITOR = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(AUDITOR)


class BorisArchiveAuditTests(unittest.TestCase):
    def test_zip_paths_reject_traversal_and_empty_segments(self):
        self.assertFalse(AUDITOR._safe_name("../escape.txt"))
        self.assertFalse(AUDITOR._safe_name("Data//Stocks/a.us.txt"))
        self.assertTrue(AUDITOR._safe_name("Data/Stocks/", is_dir=True))

    def test_series_validates_prices_and_counts_zero_volume_placeholder_rows(self):
        raw = (
            "Date,Open,High,Low,Close,Volume,OpenInt\n"
            "2010-01-04,0,10,0,10,0,0\n"
            "2010-01-05,10,11,9,10.5,100,0\n"
            "2010-01-06,10,11,0,10.5,100,0\n"
        ).encode()
        result = AUDITOR.validate_series(raw, "abc")
        self.assertEqual(result["rows"], 1)
        self.assertEqual(result["noTradeZeroPriceRows"], 1)
        self.assertEqual(result["invalidNonpositivePriceRows"], 1)
        self.assertEqual(result["firstDate"], "2010-01-05")

    def test_series_rejects_out_of_order_rows_and_impossible_ohlc(self):
        out_of_order = (
            "Date,Open,High,Low,Close,Volume,OpenInt\n"
            "2010-01-05,10,11,9,10.5,100,0\n"
            "2010-01-04,10,11,9,10.5,100,0\n"
        ).encode()
        with self.assertRaisesRegex(ValueError, "unique, increasing"):
            AUDITOR.validate_series(out_of_order, "abc")
        impossible = (
            "Date,Open,High,Low,Close,Volume,OpenInt\n"
            "2010-01-04,10,9,8,10.5,100,0\n"
        ).encode()
        self.assertEqual(AUDITOR.validate_series(impossible, "abc")["invalidOhlcRows"], 1)

    def test_archive_replay_checks_metadata_duplicate_bytes_and_keeps_training_disabled(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            archive = root / "prices.zip"
            metadata_path = root / "metadata.json"
            capture_path = root / "capture.json"
            stock = b"Date,Open,High,Low,Close,Volume,OpenInt\n2010-01-04,10,11,9,10.5,100,0\n"
            etf = b"Date,Open,High,Low,Close,Volume,OpenInt\n2010-01-04,20,21,19,20.5,200,0\n"
            with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED) as output:
                output.writestr("Data/Stocks/abc.us.txt", stock)
                output.writestr("Stocks/abc.us.txt", stock)
                output.writestr("Data/ETFs/xyz.us.txt", etf)
                output.writestr("ETFs/xyz.us.txt", etf)
            metadata = {
                "ownerRefNullable": "borismarjanovic",
                "currentVersionNumberNullable": 3,
                "licenseNameNullable": "CC0: Public Domain",
                "totalBytesNullable": len(stock) + len(etf),
            }
            metadata_bytes = json.dumps(metadata).encode()
            metadata_path.write_bytes(metadata_bytes)
            archive_bytes = archive.read_bytes()
            capture = {
                "archiveSha256": hashlib.sha256(archive_bytes).hexdigest(),
                "archiveBytes": len(archive_bytes),
                "metadataSha256": hashlib.sha256(metadata_bytes).hexdigest(),
                "metadataUncompressedBytes": len(stock) + len(etf),
                "uniqueSeries": 2,
                "trainingEligible": False,
            }
            capture_path.write_text(json.dumps(capture))
            report = AUDITOR.audit_archive(archive_path=str(archive), metadata_path=str(metadata_path), capture_path=str(capture_path))
            self.assertEqual(report["status"], "QUARANTINED_PRICE_ARCHIVE_INTEGRITY_AUDIT_PASSED_NOT_TRAINING_DATA")
            self.assertFalse(report["trainingEligible"])
            self.assertEqual(report["counts"]["validPriceObservations"], 2)
            self.assertTrue(report["method"]["duplicateCopiesByteIdentical"])

    def test_archive_replay_rejects_mismatched_duplicate_copy(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            archive = root / "prices.zip"
            metadata_path = root / "metadata.json"
            capture_path = root / "capture.json"
            good = b"Date,Open,High,Low,Close,Volume,OpenInt\n2010-01-04,10,11,9,10.5,100,0\n"
            different = b"Date,Open,High,Low,Close,Volume,OpenInt\n2010-01-04,10,11,9,10.4,100,0\n"
            with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED) as output:
                output.writestr("Data/Stocks/abc.us.txt", good)
                output.writestr("Stocks/abc.us.txt", different)
                output.writestr("Data/ETFs/xyz.us.txt", good)
                output.writestr("ETFs/xyz.us.txt", good)
            metadata = {"ownerRefNullable": "borismarjanovic", "currentVersionNumberNullable": 3, "licenseNameNullable": "CC0: Public Domain", "totalBytesNullable": len(good) * 2}
            metadata_bytes = json.dumps(metadata).encode()
            metadata_path.write_bytes(metadata_bytes)
            archive_bytes = archive.read_bytes()
            capture_path.write_text(json.dumps({"archiveSha256": hashlib.sha256(archive_bytes).hexdigest(), "archiveBytes": len(archive_bytes), "metadataSha256": hashlib.sha256(metadata_bytes).hexdigest(), "metadataUncompressedBytes": len(good) * 2, "uniqueSeries": 2, "trainingEligible": False}))
            with self.assertRaisesRegex(ValueError, "duplicate series do not match"):
                AUDITOR.audit_archive(archive_path=str(archive), metadata_path=str(metadata_path), capture_path=str(capture_path))


if __name__ == "__main__":
    unittest.main()
