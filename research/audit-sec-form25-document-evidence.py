#!/usr/bin/env python3
"""Replay the mechanically extracted Form 25 primary-document evidence."""
from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import os
import stat
import sys
from pathlib import Path

_BUILD_SPEC = importlib.util.spec_from_file_location("sec_form25_document_evidence_builder", Path(__file__).with_name("build-sec-form25-document-evidence.py"))
if _BUILD_SPEC is None or _BUILD_SPEC.loader is None:
    raise RuntimeError("Unable to load Form 25 evidence builder")
_BUILD = importlib.util.module_from_spec(_BUILD_SPEC)
_BUILD_SPEC.loader.exec_module(_BUILD)
build = _BUILD.build


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def audit(output_path: Path, capture_path: Path) -> dict:
    output_path = Path(os.path.abspath(output_path))
    root = Path(os.path.abspath(".local-data/research"))
    if not output_path.is_relative_to(root) or output_path == root:
        raise ValueError("evidence report path must be under .local-data/research")
    cursor = Path(output_path.anchor)
    for part in output_path.parts[1:]:
        cursor /= part
        if cursor.is_symlink():
            raise ValueError(f"symlink path rejected: {cursor}")
    if output_path.is_symlink() or not output_path.is_file() or stat.S_IMODE(output_path.stat().st_mode) & 0o077:
        raise ValueError("evidence report is absent, unsafe, or not private")
    if stat.S_IMODE(output_path.parent.stat().st_mode) & 0o077:
        raise ValueError("evidence report directory is not private")
    raw = output_path.read_bytes()
    try:
        actual = json.loads(raw)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ValueError("evidence report is invalid JSON") from error
    expected = build(capture_path)
    if actual != expected:
        raise ValueError("evidence report differs from a fresh audited capture replay")
    sidecar_path = Path(str(output_path) + ".manifest.json")
    if sidecar_path.is_symlink() or not sidecar_path.is_file() or stat.S_IMODE(sidecar_path.stat().st_mode) & 0o077:
        raise ValueError("evidence sidecar is absent, unsafe, or not private")
    sidecar_raw = sidecar_path.read_bytes()
    sidecar = json.loads(sidecar_raw)
    if (sidecar.get("schemaVersion") != "sec-form25-document-evidence-manifest-v12"
            or sidecar.get("status") != actual["status"]
            or sidecar.get("output", {}).get("path") != str(output_path.relative_to(Path.cwd()))
            or sidecar.get("output", {}).get("sha256") != sha256(raw)
            or sidecar.get("output", {}).get("bytes") != len(raw)
            or sidecar.get("output", {}).get("recordCount") != len(actual["records"])
            or sidecar.get("captureManifestSha256") != actual["source"]["captureManifestSha256"]
            or sidecar.get("trainingEligible") is not False):
        raise ValueError("evidence sidecar does not match report bytes and safety status")
    return {"status": "SEC_FORM25_DOCUMENT_EVIDENCE_REPLAY_AUDIT_PASSED",
            "reportSha256": sha256(raw), "manifestSha256": sha256(sidecar_raw),
            **actual["counts"], "eventVerified": False, "trainingEligible": False}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", type=Path, required=True)
    parser.add_argument("--capture", type=Path, required=True)
    args = parser.parse_args()
    try:
        result = audit(args.input, args.capture)
    except (OSError, ValueError, KeyError, TypeError, json.JSONDecodeError) as error:
        print(f"AUDIT_FAILED: {error}", file=sys.stderr)
        return 2
    print(json.dumps(result, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
