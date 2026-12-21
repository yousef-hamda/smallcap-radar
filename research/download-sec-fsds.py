#!/usr/bin/env python3
"""Download official SEC FSDS quarter ZIPs using the configured operator UA.

This command requires a genuine monitored contact in SEC_USER_AGENT. It never
inventes an identity. It downloads one archive at a time and verifies each ZIP.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import time
import urllib.error
import urllib.request
import zipfile
from datetime import datetime, timezone
from pathlib import Path

URL_ROOT = "https://www.sec.gov/files/dera/data/financial-statement-data-sets"
QUARTER = re.compile(r"^(20\d{2})q([1-4])$", re.IGNORECASE)
USER_AGENT_FORMAT = re.compile(r"[^()@]+\s+\([^()\s]+@[^()\s]+\.[^()\s]+\)")
REQUIRED = {"sub.txt", "num.txt"}


def parse_quarter(value: str) -> tuple[int, int]:
    match = QUARTER.fullmatch(value.strip())
    if not match:
        raise ValueError(f"Invalid quarter {value!r}; expected YYYYqN")
    year, quarter = int(match.group(1)), int(match.group(2))
    if not 2009 <= year <= 2099:
        raise ValueError("SEC FSDS begins in 2009")
    return year, quarter


def quarter_range(start: str, end: str) -> list[str]:
    start_year, start_q = parse_quarter(start)
    end_year, end_q = parse_quarter(end)
    if (start_year, start_q) > (end_year, end_q):
        raise ValueError("start quarter must not follow end quarter")
    values = []
    year, quarter = start_year, start_q
    while (year, quarter) <= (end_year, end_q):
        values.append(f"{year}q{quarter}")
        quarter += 1
        if quarter == 5:
            year, quarter = year + 1, 1
    return values


def validate_user_agent(value: str | None) -> str:
    agent = (value or "").strip()
    if (not agent or len(agent) > 256 or not USER_AGENT_FORMAT.fullmatch(agent)
            or "noreply" in agent.lower() or any(ord(char) < 32 or ord(char) == 127 for char in agent)):
        raise ValueError("Set SEC_USER_AGENT to the application name and a genuine monitored contact in parentheses before downloading")
    return agent


def digest_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def verify_zip(path: Path) -> None:
    with zipfile.ZipFile(path) as archive:
        corrupt = archive.testzip()
        if corrupt:
            raise ValueError(f"Corrupt member in {path.name}: {corrupt}")
        names_list = [Path(name).name.lower() for name in archive.namelist()]
        names = set(names_list)
        if not REQUIRED.issubset(names):
            raise ValueError(f"{path.name} lacks SUB/NUM tables")
        if any(names_list.count(required) != 1 for required in REQUIRED):
            raise ValueError(f"{path.name} contains duplicate SUB/NUM tables")


def download_one(quarter: str, destination: Path, user_agent: str, opener=urllib.request.urlopen) -> dict:
    user_agent = validate_user_agent(user_agent)
    year, quarter_number = parse_quarter(quarter)
    quarter = f"{year}q{quarter_number}"
    destination.parent.mkdir(parents=True, exist_ok=True)
    url = f"{URL_ROOT}/{quarter}.zip"
    temporary = destination.with_suffix(destination.suffix + ".part")
    request = urllib.request.Request(url, headers={"User-Agent": user_agent, "Accept-Encoding": "gzip, deflate", "Accept": "application/zip, application/octet-stream"})
    last_error = None
    for attempt in range(4):
        try:
            with opener(request, timeout=180) as response, temporary.open("wb") as output:
                status = getattr(response, "status", 200)
                if status != 200:
                    raise OSError(f"SEC returned HTTP {status}")
                while True:
                    chunk = response.read(1024 * 1024)
                    if not chunk:
                        break
                    output.write(chunk)
            verify_zip(temporary)
            os.replace(temporary, destination)
            return {"quarter": quarter, "url": url, "path": str(destination), "bytes": destination.stat().st_size, "sha256": digest_file(destination), "retrievedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")}
        except urllib.error.HTTPError as error:
            last_error = error
            temporary.unlink(missing_ok=True)
            # Retry transient throttling/server failures, but fail fast on
            # permanent client errors such as the missing-contact 403 case.
            if error.code not in {429, 500, 502, 503, 504} or attempt == 3:
                break
            time.sleep(2 ** attempt)
        except (OSError, urllib.error.URLError, zipfile.BadZipFile, ValueError) as error:
            last_error = error
            temporary.unlink(missing_ok=True)
            if attempt == 3:
                break
            time.sleep(2 ** attempt)
    raise RuntimeError(f"Failed to download {quarter}: {last_error}") from last_error


def download(start: str, end: str, output_dir: Path, user_agent: str, opener=urllib.request.urlopen, pause=time.sleep) -> dict:
    user_agent = validate_user_agent(user_agent)
    quarters = quarter_range(start, end)
    output_dir.mkdir(parents=True, exist_ok=True)
    files = []
    for index, quarter in enumerate(quarters):
        destination = output_dir / f"{quarter}.zip"
        if destination.exists():
            verify_zip(destination)
            files.append({"quarter": quarter, "path": str(destination), "bytes": destination.stat().st_size, "sha256": digest_file(destination), "retrievedAt": None, "skippedExisting": True})
        else:
            files.append(download_one(quarter, destination, user_agent, opener))
        if index + 1 < len(quarters):
            pause(1.0)
    manifest = {"status": "SEC_FSDS_ARCHIVES_DOWNLOADED", "generatedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"), "userAgentIdentity": user_agent.split("(", 1)[0].strip(), "perRequestPauseSeconds": 1, "source": URL_ROOT, "files": files}
    (output_dir / "download-manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    return manifest


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--start", required=True, help="First quarter, such as 2009q1")
    parser.add_argument("--end", required=True, help="Last quarter, such as 2026q3")
    parser.add_argument("--output-dir", required=True, type=Path, help="Local archive directory; prefer ignored .local-data")
    args = parser.parse_args()
    user_agent = validate_user_agent(os.environ.get("SEC_USER_AGENT"))
    result = download(args.start, args.end, args.output_dir, user_agent)
    print(json.dumps({"status": result["status"], "quarters": len(result["files"]), "downloaded": sum(not row.get("skippedExisting") for row in result["files"]), "outputDir": str(args.output_dir)}, indent=2))


if __name__ == "__main__":
    main()
