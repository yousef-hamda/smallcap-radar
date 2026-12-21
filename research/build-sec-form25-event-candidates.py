#!/usr/bin/env python3
"""Build a pinned Form 25 / delisting-review date cross-check artifact."""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from sec_form25_event_candidates import (
    INDEX_MANIFEST_PATH, INDEX_PATH, INDEX_SHA256, QUEUE_PATH, QUEUE_SHA256,
    build_report, load_pinned_inputs, write_immutable_report,
)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--queue", type=Path, default=QUEUE_PATH)
    parser.add_argument("--submissions", type=Path, default=INDEX_PATH)
    parser.add_argument("--index-manifest", type=Path, default=INDEX_MANIFEST_PATH)
    parser.add_argument("--queue-sha256", default=QUEUE_SHA256)
    parser.add_argument("--submissions-sha256", default=INDEX_SHA256)
    parser.add_argument("--output", type=Path, required=True, help="new immutable JSON path under .local-data")
    args = parser.parse_args()
    try:
        queue, candidates, sources = load_pinned_inputs(
            args.queue, args.submissions, args.queue_sha256, args.submissions_sha256, args.index_manifest,
        )
        report = build_report(queue, candidates, sources)
        output = write_immutable_report(report, args.output)
    except (OSError, ValueError, FileExistsError) as error:
        print(f"BLOCKED: {error}", file=sys.stderr)
        return 2
    print(json.dumps({"status": report["status"], "output": str(output), "counts": report["counts"],
                      "trainingEligible": False}, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
