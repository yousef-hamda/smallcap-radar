import importlib.util
import io
import json
import tempfile
import unittest
import zipfile
from pathlib import Path

MODULE_PATH = Path(__file__).parents[1] / "research" / "download-sec-submissions.py"
SPEC = importlib.util.spec_from_file_location("download_sec_submissions", MODULE_PATH)
MODULE = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(MODULE)


def sample_zip(member_name="CIK0000000001.json", payload=None):
    if payload is None:
        payload = {
            "cik": "0000000001",
            "name": "Example Corporation",
            "filings": {"recent": {"form": ["8-A"], "accessionNumber": ["0000000001-26-000001"]}, "files": []},
        }
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        archive.writestr(member_name, json.dumps(payload))
    return buffer.getvalue()


class FakeResponse(io.BytesIO):
    def __init__(self, body, status=200, headers=None):
        super().__init__(body)
        self.status = status
        self.headers = headers or {}

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        self.close()


class DownloadSecSubmissionsTests(unittest.TestCase):
    def test_user_agent_requires_named_application_and_monitored_contact(self):
        self.assertEqual(MODULE.validate_user_agent("Radar (ops@example.com)"), "Radar (ops@example.com)")
        for value in (None, "Radar", "Radar (noreply@example.com)", "Radar (not-an-email)"):
            with self.subTest(value=value), self.assertRaises(ValueError):
                MODULE.validate_user_agent(value)

    def test_inspector_accepts_sec_submission_shape_and_rejects_unsafe_or_unrelated_archives(self):
        with tempfile.TemporaryDirectory() as directory:
            valid = Path(directory) / "valid.zip"
            valid.write_bytes(sample_zip())
            result = MODULE.inspect_archive(valid)
            self.assertEqual(result["cikJsonMemberCount"], 1)
            self.assertEqual(result["sampleCik"], "0000000001")

            unsafe = Path(directory) / "unsafe.zip"
            unsafe.write_bytes(sample_zip("../CIK0000000001.json"))
            with self.assertRaisesRegex(ValueError, "unsafe member path"):
                MODULE.inspect_archive(unsafe)

            unrelated = Path(directory) / "unrelated.zip"
            unrelated.write_bytes(sample_zip("README.txt"))
            with self.assertRaisesRegex(ValueError, "no CIK JSON"):
                MODULE.inspect_archive(unrelated)

            wrong_schema = Path(directory) / "wrong-schema.zip"
            wrong_schema.write_bytes(sample_zip(payload={"cik": 1, "filings": {"recent": {}}}))
            with self.assertRaisesRegex(ValueError, "expected company-submissions schema"):
                MODULE.inspect_archive(wrong_schema)

    def test_download_pins_archive_hash_and_never_persists_contact(self):
        body = sample_zip()
        requests = []

        def opener(request, timeout):
            requests.append((request, timeout))
            return FakeResponse(body)

        with tempfile.TemporaryDirectory() as directory:
            destination = Path(directory) / "submissions.zip"
            result = MODULE.download(destination, "Radar (ops@example.com)", opener, pause=lambda _seconds: None)
            self.assertEqual(result["status"], "SEC_SUBMISSIONS_ARCHIVE_VERIFIED")
            self.assertEqual(result["output"]["sha256"], MODULE.sha256_file(destination))
            self.assertEqual(requests[0][0].get_header("User-agent"), "Radar (ops@example.com)")
            self.assertEqual(requests[0][1], 600)
            manifest_text = Path(str(destination) + ".manifest.json").read_text()
            self.assertNotIn("ops@example.com", manifest_text)
            self.assertFalse(destination.with_suffix(".zip.part").exists())

    def test_existing_archive_is_verified_without_network(self):
        with tempfile.TemporaryDirectory() as directory:
            destination = Path(directory) / "submissions.zip"
            destination.write_bytes(sample_zip())

            def no_network(*_args, **_kwargs):
                raise AssertionError("existing verified archive should not be downloaded again")

            result = MODULE.download(destination, "Radar (ops@example.com)", no_network)
            self.assertTrue(result["resumedExisting"])
            self.assertEqual(result["output"]["sha256"], MODULE.sha256_file(destination))

    def test_invalid_download_never_installs_partial_file(self):
        with tempfile.TemporaryDirectory() as directory:
            destination = Path(directory) / "submissions.zip"
            with self.assertRaisesRegex(RuntimeError, "Failed to acquire"):
                MODULE.download(destination, "Radar (ops@example.com)", lambda *_args, **_kwargs: FakeResponse(b"not a zip"), pause=lambda _seconds: None)
            self.assertFalse(destination.exists())
            self.assertFalse(destination.with_suffix(".zip.part").exists())


if __name__ == "__main__":
    unittest.main()
