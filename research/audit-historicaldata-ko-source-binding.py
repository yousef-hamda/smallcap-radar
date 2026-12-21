#!/usr/bin/env python3
"""Verify retained KO sample rows and persist only an aggregate integrity report."""
import json
from pathlib import Path

from audit_historicaldata_sample import PROJECT_CAPTURE, audit_retained_ko_source_binding


def main() -> None:
    project_root = Path(__file__).resolve().parents[1]
    capture_path = project_root / PROJECT_CAPTURE
    output = project_root / ".local-data/research/historicaldata-ko-source-binding-20261029.json"
    report = audit_retained_ko_source_binding(capture_path, project_root)
    serialized = json.dumps(report, indent=2, sort_keys=True, allow_nan=False) + "\n"

    parent = output.parent
    cursor = project_root
    for part in parent.relative_to(project_root).parts:
        cursor = cursor / part
        if cursor.is_symlink():
            raise ValueError("local aggregate report path must not traverse symlinks")
    parent.mkdir(parents=True, exist_ok=True)
    if output.is_symlink():
        raise ValueError("local aggregate report must not be a symlink")
    if output.exists():
        if output.read_text(encoding="utf-8") != serialized:
            raise FileExistsError(f"Refusing to overwrite differing aggregate report: {output}")
    else:
        try:
            with output.open("x", encoding="utf-8") as stream:
                stream.write(serialized)
        except FileExistsError:
            if output.is_symlink() or output.read_text(encoding="utf-8") != serialized:
                raise FileExistsError(f"Refusing to overwrite differing aggregate report: {output}")
    print(json.dumps(report, sort_keys=True))


if __name__ == "__main__":
    main()
