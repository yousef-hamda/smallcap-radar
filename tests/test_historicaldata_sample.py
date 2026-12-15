import io
import hashlib
import json
import sys
import tempfile
import unittest
import zipfile
import warnings
from datetime import date, timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from research.audit_historicaldata_sample import CAPTURE_PATHS, DAILY_COLUMNS, EXPECTED_CAPTURE_SCOPE, PROJECT_CAPTURE, audit_capture, audit_retained_ko_source_binding, bind_daily_csv_source_rows, entry_share_equivalent_return, parse_daily_csv, safe_zip_members


def csv_row(**overrides):
    values = {
        "date": "2022-08-24", "open": "10", "high": "12", "low": "9", "close": "11", "volume": "100",
        "vwap": "10.5", "transactions": "10", "adj_open": "10", "adj_high": "12", "adj_low": "9", "adj_close": "11",
        "adj_volume": "100", "adj_vwap": "10.5", "dividend": "0", "dividend_type": "", "split": "",
    }
    values.update(overrides)
    return ",".join(values[column] for column in DAILY_COLUMNS)


class HistoricalDataSampleParserTest(unittest.TestCase):
    def test_source_row_binding_replays_exact_csv_bytes_and_raw_values(self):
        header = (",".join(DAILY_COLUMNS) + "\r\n").encode("ascii")
        first = (csv_row(date="2022-08-24", close="11", adj_close="10.56", dividend="") + "\r\n").encode("ascii")
        second = (csv_row(date="2022-08-25", close="12", high="13", adj_close="12", adj_high="13", dividend="0.44", dividend_type="CD") + "\r\n").encode("ascii")
        source = header + first + second
        digest = hashlib.sha256(source).hexdigest()
        binding = {"rowNumber": 3, "rawRowSha256": hashlib.sha256(second).hexdigest(), "date": "2022-08-25", "fields": {"close": "12", "dividend": "0.44", "dividend_type": "CD"}}
        verified = bind_daily_csv_source_rows(source, expected_file_sha256=digest, bindings=[binding], symbol="KO")
        self.assertEqual(verified, [{"sourceFileSha256": digest, "rowNumber": 3, "rawRowSha256": binding["rawRowSha256"], "date": "2022-08-25", "fields": {"close": "12", "dividend": "0.44", "dividend_type": "CD"}}])
        altered_fields = {**binding, "fields": {**binding["fields"], "close": "99"}}
        with self.assertRaisesRegex(ValueError, "bound raw field values"):
            bind_daily_csv_source_rows(source, expected_file_sha256=digest, bindings=[altered_fields], symbol="KO")
        with self.assertRaisesRegex(ValueError, "trusted file digest"):
            bind_daily_csv_source_rows(source.replace(b",12,", b",13,"), expected_file_sha256=digest, bindings=[binding], symbol="KO")
        with self.assertRaisesRegex(ValueError, "row digest"):
            bind_daily_csv_source_rows(source, expected_file_sha256=digest, bindings=[{**binding, "rawRowSha256": "0" * 64}], symbol="KO")

    def test_raw_action_path_maps_to_entry_share_equivalent_total_return(self):
        rows = [
            {"date": "2022-07-01", "open": 100, "close": 100, "dividend": 9, "split": ""},
            {"date": "2022-07-02", "open": 50, "close": 50, "dividend": "", "split": "1:2"},
            {"date": "2022-07-03", "open": 51, "close": 52, "dividend": "1", "split": ""},
            {"date": "2022-07-04", "open": 54, "close": 55, "dividend": "", "split": ""},
        ]
        outcome = entry_share_equivalent_return(rows, "2022-07-01", "2022-07-04")
        self.assertEqual(outcome["entryPrice"], 100)
        self.assertEqual(outcome["sharesAtExit"], 2)
        self.assertEqual(outcome["exitValuePerEntryShare"], 110)
        self.assertEqual(outcome["cashDividendsPerEntryShare"], 2)
        self.assertAlmostEqual(outcome["grossReturn"], 0.12)
        with self.assertRaisesRegex(ValueError, "exact entry and exit"):
            entry_share_equivalent_return(rows, "2022-07-01", "2022-07-05")

    def test_raw_daily_csv_is_parsed_and_only_action_metadata_is_returned(self):
        raw = (",".join(DAILY_COLUMNS) + "\r\n" + csv_row(adj_open="3.3333", adj_high="4", adj_low="3", adj_close="3.6667", adj_volume="300", adj_vwap="3.5") + "\r\n" + csv_row(date="2022-08-25", split="1:3") + "\r\n").encode("ascii")
        report = parse_daily_csv(raw, "TSLA")
        self.assertEqual((report["rows"], report["firstDate"], report["lastDate"]), (2, "2022-08-24", "2022-08-25"))
        self.assertEqual(report["splitEvents"], [{"date": "2022-08-25", "providerRatio": "1:3", "newSharesPerOldShare": 3.0}])
        self.assertNotIn("close", report)
        self.assertNotIn("adj_close", report)

    def test_dividend_requires_type_and_zero_dividend_forbids_type(self):
        header = ",".join(DAILY_COLUMNS)
        with self.assertRaisesRegex(ValueError, "without a type"):
            parse_daily_csv((header + "\n" + csv_row(dividend="0.44") + "\n").encode(), "KO")
        with self.assertRaisesRegex(ValueError, "type without a dividend"):
            parse_daily_csv((header + "\n" + csv_row(dividend_type="CD") + "\n").encode(), "KO")
        prior = csv_row(date="2022-08-24", adj_open="9.6", adj_high="11.52", adj_low="8.64", adj_close="10.56", adj_volume="104.166667", adj_vwap="10.08")
        event = csv_row(date="2022-08-25", dividend="0.44", dividend_type="CD")
        report = parse_daily_csv((header + "\n" + prior + "\n" + event + "\n").encode(), "KO")
        self.assertEqual(report["dividendEvents"], [{"date": "2022-08-25", "amount": 0.44, "type": "CD"}])
        self.assertEqual(report["inSampleAdjustmentBoundaryChecks"], [{"date": "2022-08-25", "boundaryReconciled": True}])
        blank_report = parse_daily_csv((header + "\n" + csv_row(dividend="") + "\n").encode(), "KO")
        self.assertEqual(blank_report["dividendEvents"], [])

    def test_rejects_bad_schema_dates_duplicate_order_and_ohlcv(self):
        header = ",".join(DAILY_COLUMNS)
        with self.assertRaisesRegex(ValueError, "columns differ"):
            parse_daily_csv(b"date,close\n2022-08-24,1\n", "BAD")
        with self.assertRaisesRegex(ValueError, "unexpected end of data"):
            parse_daily_csv((header + '\n"2022-08-24,10,12,9,11,100,10.5,10,10,12,9,11,100,10.5,,,\n').encode(), "BAD")
        with self.assertRaisesRegex(ValueError, "strictly increasing"):
            parse_daily_csv((header + "\n" + csv_row() + "\n" + csv_row() + "\n").encode(), "BAD")
        with self.assertRaisesRegex(ValueError, "strictly increasing"):
            parse_daily_csv((header + "\n" + csv_row(date="2022-08-25") + "\n" + csv_row() + "\n").encode(), "BAD")
        with self.assertRaisesRegex(ValueError, "OHLCV constraints"):
            parse_daily_csv((header + "\n" + csv_row(high="10") + "\n").encode(), "BAD")
        with self.assertRaisesRegex(ValueError, "adjusted OHLC constraints"):
            parse_daily_csv((header + "\n" + csv_row(adj_high="10") + "\n").encode(), "BAD")
        with self.assertRaisesRegex(ValueError, "malformed split"):
            parse_daily_csv((header + "\n" + csv_row(split="3-for-1") + "\n").encode(), "BAD")

    def test_safe_zip_rejects_traversal_and_duplicate_members(self):
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, "w") as archive:
            archive.writestr("../escape.csv", "x")
        with self.assertRaisesRegex(ValueError, "unsafe path"):
            safe_zip_members(buffer.getvalue())
        buffer = io.BytesIO()
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", UserWarning)
            with zipfile.ZipFile(buffer, "w") as archive:
                archive.writestr("same.csv", "a")
                archive.writestr("same.csv", "b")
        with self.assertRaisesRegex(ValueError, "duplicate member"):
            safe_zip_members(buffer.getvalue())

    def test_valid_zip_members_are_read_without_extracting(self):
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, "w") as archive:
            archive.writestr("day_by_symbol/AAA_day.csv", "data")
        self.assertEqual(safe_zip_members(buffer.getvalue()), {"day_by_symbol/AAA_day.csv": b"data"})

    def test_safe_zip_rejects_extreme_compression_ratio(self):
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, "w", compression=zipfile.ZIP_DEFLATED) as archive:
            archive.writestr("large.csv", b"A" * 100_000)
        with self.assertRaisesRegex(ValueError, "compression ratio"):
            safe_zip_members(buffer.getvalue())


class HistoricalDataCaptureAuditTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="historicaldata-audit-test-")
        self.root = Path(self.temp.name)
        self.capture_path = self.root / PROJECT_CAPTURE
        self.capture_path.parent.mkdir(parents=True)

        files = {}
        symbol_config = {
            "TSLA": ("day_by_symbol/TSLA_day.csv", 127, "2022-07-01", "2022-12-30", {"2022-08-25": ("split", "1:3")}),
            "KO": ("day_by_symbol/KO_day.csv", 127, "2022-07-01", "2022-12-30", {"2022-09-15": ("dividend", "0.44"), "2022-11-30": ("dividend", "0.44")}),
            "SPY": ("day_by_symbol/SPY_day.csv", 127, "2022-07-01", "2022-12-30", {"2022-09-16": ("dividend", "1.596398"), "2022-12-16": ("dividend", "1.7814")}),
            "TWTR": ("day_by_symbol/TWTR_day_delisted_2022-10-31.csv", 83, "2022-07-01", "2022-10-27", {}),
        }
        for symbol, (filename, count, first, last, actions) in symbol_config.items():
            files[filename] = self._daily_csv(symbol, count, first, last, actions)
        minute_names = ("TSLA_minute.csv", "KO_minute.csv", "SPY_minute.csv", "TWTR_minute_delisted_2022-10-31.csv")
        for filename in minute_names:
            files[f"minute_by_symbol/{filename}"] = b"synthetic minute fixture\n"
        entries = [{"name": name, "bytes": len(content), "sha256": hashlib.sha256(content).hexdigest()} for name, content in files.items()]
        provider_manifest = json.dumps({"files": entries}, sort_keys=True).encode()
        license_bytes, verifier_bytes, readme_bytes = b"synthetic evaluation license", b"synthetic local verifier", b"synthetic readme"
        all_members = {**files, "README.md": readme_bytes, "LICENSE.txt": license_bytes, "verify.py": verifier_bytes, "manifest.json": provider_manifest}
        archive_buffer = io.BytesIO()
        with zipfile.ZipFile(archive_buffer, "w", compression=zipfile.ZIP_DEFLATED) as archive:
            for name, content in all_members.items():
                archive.writestr(name, content)
        archive_bytes = archive_buffer.getvalue()
        for field, content in (("archivePath", archive_bytes), ("providerManifestPath", provider_manifest), ("bundledLicensePath", license_bytes), ("providerVerifierPath", verifier_bytes)):
            target = self.root / CAPTURE_PATHS[field]
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(content)
        self.capture = {
            "schema": "quarantined-market-data-sample-v1", "provider": "HistoricalData.net", "sourceUrl": "https://historicaldata.net/file/stocks_sample_2022H2.zip",
            "sampleDocs": "https://historicaldata.net/samples.html", "licenseEvidence": "https://historicaldata.net/terms.html#license", "scope": dict(EXPECTED_CAPTURE_SCOPE),
            **CAPTURE_PATHS, "archiveBytes": len(archive_bytes), "archiveSha256": hashlib.sha256(archive_bytes).hexdigest(),
            "providerManifestSha256": hashlib.sha256(provider_manifest).hexdigest(), "sampleLicenseSha256": hashlib.sha256(license_bytes).hexdigest(),
            "providerVerifierSha256": hashlib.sha256(verifier_bytes).hexdigest(),
        }
        self._write_capture()

    def tearDown(self):
        self.temp.cleanup()

    def _write_capture(self):
        self.capture_path.write_text(json.dumps(self.capture), encoding="utf-8")

    def _daily_csv(self, symbol, count, first, last, actions):
        start, finish = date.fromisoformat(first), date.fromisoformat(last)
        selected = {start, finish, *(date.fromisoformat(day) for day in actions)}
        candidate = start
        while len(selected) < count:
            if candidate <= finish:
                selected.add(candidate)
            candidate += timedelta(days=1)
        selected = sorted(selected)
        if len(selected) != count:
            raise AssertionError("synthetic daily fixture row selection did not reach the requested count")
        rows = []
        events = {}
        for day, (kind, value) in actions.items():
            if kind == "split":
                old, new = map(int, value.split(":"))
                events[day] = old / new
            else:
                events[day] = (11 - float(value)) / 11
        for i, day in enumerate(selected):
            day_text = day.isoformat()
            # The real sample demonstrates that adjusted history can contain
            # post-window actions. Simulate one for KO/SPY; boundary ratios
            # still cancel it, while the last-row diagnostic must detect it.
            later_factor = 0.9 if symbol in ("KO", "SPY") else 1.0
            for event_date, factor in events.items():
                if event_date > day_text:
                    later_factor *= factor
            values = {"date": day_text, "open": 10.0, "high": 12.0, "low": 9.0, "close": 11.0, "volume": 100.0,
                      "vwap": 10.5, "transactions": 10, "adj_open": round(10 * later_factor, 4), "adj_high": round(12 * later_factor, 4),
                      "adj_low": round(9 * later_factor, 4), "adj_close": round(11 * later_factor, 4), "adj_volume": round(100 / later_factor, 6),
                      "adj_vwap": round(10.5 * later_factor, 4), "dividend": "", "dividend_type": "", "split": ""}
            action = actions.get(day_text)
            if action:
                if action[0] == "split":
                    values["split"] = action[1]
                else:
                    values["dividend"], values["dividend_type"] = action[1], "CD"
            rows.append(",".join(str(values[key]) for key in DAILY_COLUMNS))
        return (",".join(DAILY_COLUMNS) + "\r\n" + "\r\n".join(rows) + "\r\n").encode("ascii")

    def test_audit_capture_verifies_hash_chain_actions_and_training_quarantine(self):
        report = audit_capture(self.capture_path, self.root)
        self.assertEqual(report["status"], "HISTORICALDATA_SAMPLE_DAILY_PARSER_AUDIT_PASSED")
        self.assertEqual(report["dailyRows"], 464)
        self.assertTrue(report["terminalPayoffObserved"] is False)
        self.assertFalse(report["trainingEligible"])
        self.assertTrue(all(item["inSampleAdjustmentBoundaryChecks"] for item in report["dailyFiles"] if item["symbol"] != "TWTR"))
        self.assertTrue(next(item for item in report["dailyFiles"] if item["symbol"] == "KO")["postWindowAdjustmentDetected"])
        self.assertTrue(next(item for item in report["dailyFiles"] if item["symbol"] == "SPY")["postWindowAdjustmentDetected"])
        self.assertFalse(next(item for item in report["dailyFiles"] if item["symbol"] == "TSLA")["postWindowAdjustmentDetected"])

    def test_audit_rejects_archive_manifest_license_verifier_and_scope_tampering(self):
        cases = (
            ("archiveSha256", "0" * 64, "ZIP byte count or SHA-256 mismatch"),
            ("providerManifestSha256", "0" * 64, "provider manifest file or SHA-256 mismatch"),
            ("sampleLicenseSha256", "0" * 64, "license file or SHA-256 mismatch"),
            ("providerVerifierSha256", "0" * 64, "verifier file or SHA-256 mismatch"),
        )
        for key, value, message in cases:
            with self.subTest(key=key):
                original = self.capture[key]
                self.capture[key] = value
                self._write_capture()
                with self.assertRaisesRegex(ValueError, message):
                    audit_capture(self.capture_path, self.root)
                self.capture[key] = original
        self.capture["scope"]["trainingEligible"] = True
        self._write_capture()
        with self.assertRaisesRegex(ValueError, "capture scope"):
            audit_capture(self.capture_path, self.root)


        self.capture["scope"] = dict(EXPECTED_CAPTURE_SCOPE, terminalProceedsIncluded=True)
        self._write_capture()
        with self.assertRaisesRegex(ValueError, "capture scope"):
            audit_capture(self.capture_path, self.root)

    def test_audit_rejects_path_escape_manifest_omission_and_symlink(self):
        self.capture["archivePath"] = "../../outside.zip"
        self._write_capture()
        with self.assertRaisesRegex(ValueError, "pinned quarantine-relative"):
            audit_capture(self.capture_path, self.root)
        self.capture["archivePath"] = CAPTURE_PATHS["archivePath"]
        self._write_capture()
        manifest_path = self.root / CAPTURE_PATHS["providerManifestPath"]
        manifest = json.loads(manifest_path.read_text())
        manifest["files"] = manifest["files"][:-1]
        manifest_path.write_text(json.dumps(manifest))
        with self.assertRaisesRegex(ValueError, "provider manifest file or SHA-256 mismatch"):
            audit_capture(self.capture_path, self.root)
        manifest_path.unlink()
        manifest_path.symlink_to(self.root / "elsewhere")
        with self.assertRaisesRegex(ValueError, "symlinks"):
            audit_capture(self.capture_path, self.root)


@unittest.skipUnless((Path(__file__).resolve().parents[1] / PROJECT_CAPTURE).is_file(), "retained HistoricalData sample is local-only")
class RetainedHistoricalDataSourceBindingTest(unittest.TestCase):
    def test_real_ko_source_rows_bind_and_tampering_is_rejected_without_exporting_rows(self):
        project_root = Path(__file__).resolve().parents[1]
        report = audit_retained_ko_source_binding(project_root / PROJECT_CAPTURE, project_root)
        self.assertEqual(report["status"], "VERIFIED_INTEGRITY_ONLY")
        self.assertEqual(report["integrity"], "VERIFIED_AGAINST_RETAINED_CAPTURE_HASH_CHAIN")
        self.assertEqual(report["authenticity"], "NOT_ESTABLISHED")
        self.assertEqual(report["rights"], "NOT_ASSESSED")
        self.assertFalse(report["trainingEligible"])
        self.assertTrue(report["modifiedProjectionRejected"])
        self.assertEqual(report["boundRows"], 2)
        self.assertEqual(report["dividendRows"], 2)
        self.assertEqual(report["persistedPriceRows"], 0)
        self.assertRegex(report["projectionSha256"], r"^[a-f0-9]{64}$")
        self.assertFalse(any(key in report for key in ("rows", "prices", "bars", "dates", "close", "dividends")))


if __name__ == "__main__":
    unittest.main()
