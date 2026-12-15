#!/usr/bin/env python3
"""Replay and validate a Form 25 effective-date candidate artifact."""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from sec_form25_event_candidates import (
    INDEX_MANIFEST_PATH, INDEX_PATH, INDEX_SHA256, QUEUE_PATH, QUEUE_SHA256,
    audit_report, load_pinned_inputs,
)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", type=Path, required=True)
    parser.add_argument("--queue", type=Path, default=QUEUE_PATH)
    parser.add_argument("--submissions", type=Path, default=INDEX_PATH)
    parser.add_argument("--index-manifest", type=Path, default=INDEX_MANIFEST_PATH)
    parser.add_argument("--queue-sha256", default=QUEUE_SHA256)
    parser.add_argument("--submissions-sha256", default=INDEX_SHA256)
    args = parser.parse_args()
    try:
        queue, candidates, sources = load_pinned_inputs(
            args.queue, args.submissions, args.queue_sha256, args.submissions_sha256, args.index_manifest,
        )
        result = audit_report(args.input, queue, candidates, sources)
    except (OSError, ValueError, FileExistsError) as error:
        print(f"AUDIT_FAILED: {error}", file=sys.stderr)
        return 2
    print(json.dumps(result, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
