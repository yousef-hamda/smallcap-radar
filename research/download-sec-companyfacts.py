#!/usr/bin/env python3
"""Download SEC's official nightly bulk Company Facts ZIP with a local manifest."""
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

URL = "https://www.sec.gov/Archives/edgar/daily-index/xbrl/companyfacts.zip"
USER_AGENT_FORMAT = re.compile(r"[^()@]+\s+\([^()\s]+@[^()\s]+\.[^()\s]+\)")
TRANSIENT_HTTP = {408, 425, 429, 500, 502, 503, 504}


def validate_user_agent(value: str | None) -> str:
    agent = (value or "").strip()
    if (not agent or len(agent) > 256 or not USER_AGENT_FORMAT.fullmatch(agent)
            or "noreply" in agent.lower() or any(ord(char) < 32 or ord(char) == 127 for char in agent)):
        raise ValueError("Set SEC_USER_AGENT to an application name and genuine monitored contact in parentheses")
    return agent


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def inspect_archive(path: Path) -> dict:
    with zipfile.ZipFile(path) as archive:
        infos = archive.infolist()
        if not infos:
            raise ValueError("SEC Company Facts ZIP is empty")
        names = [info.filename for info in infos]
        if len(names) != len(set(names)):
            raise ValueError("SEC Company Facts ZIP contains duplicate member names")
        if any(Path(name).is_absolute() or ".." in Path(name).parts for name in names):
            raise ValueError("SEC Company Facts ZIP contains an unsafe member path")
        bad = archive.testzip()
        if bad:
            raise ValueError(f"Corrupt member in SEC Company Facts ZIP: {bad}")
        json_infos = [info for info in infos if info.filename.lower().endswith(".json")]
        if not json_infos:
            raise ValueError("SEC Company Facts ZIP contains no JSON files")
        # Validate a bounded sample's content and shape; full member CRCs were
        # checked above. The ZIP's exact member schema is retained in manifest.
        sample = json.loads(archive.read(json_infos[0]))
        if not isinstance(sample, dict) or not ("cik" in sample or "facts" in sample):
            raise ValueError("SEC Company Facts ZIP JSON sample has an unexpected schema")
        return {
            "memberCount": len(infos),
            "jsonMemberCount": len(json_infos),
            "uncompressedBytes": sum(info.file_size for info in infos),
            "sampleMember": json_infos[0].filename,
        }


def download(destination: Path, user_agent: str, opener=urllib.request.urlopen, progress: bool = False) -> dict:
    user_agent = validate_user_agent(user_agent)
    destination.parent.mkdir(parents=True, exist_ok=True)
    manifest_path = Path(str(destination) + ".manifest.json")
    if destination.exists():
        archive_info = inspect_archive(destination)
        digest = sha256_file(destination)
        manifest = {
            "status": "SEC_COMPANYFACTS_ARCHIVE_VERIFIED",
            "source": URL,
            "retrievedAt": None,
            "resumedExisting": True,
            "output": {"path": str(destination), "bytes": destination.stat().st_size, "sha256": digest},
            "archive": archive_info,
            "userAgentIdentity": user_agent.split("(", 1)[0].strip(),
        }
        manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
        return manifest

    partial = destination.with_suffix(destination.suffix + ".part")
    last_error: Exception | None = None
    for attempt in range(4):
        offset = partial.stat().st_size if partial.exists() else 0
        headers = {
            "User-Agent": user_agent,
            "Accept": "application/zip, application/octet-stream",
            "Accept-Encoding": "identity",
        }
        if offset:
            headers["Range"] = f"bytes={offset}-"
        request = urllib.request.Request(URL, headers=headers)
        try:
            with opener(request, timeout=300) as response:
                status = getattr(response, "status", 200)
                if status not in ({206} if offset else {200}):
                    if status == 200 and offset:
                        offset = 0
                    else:
                        raise OSError(f"SEC returned unexpected HTTP {status}")
                content_range = response.headers.get("Content-Range") if offset else None
                if offset and (not content_range or not content_range.startswith(f"bytes {offset}-")):
                    partial.unlink(missing_ok=True)
                    raise OSError("SEC resume response has an invalid Content-Range")
                mode = "ab" if offset else "wb"
                received = offset
                with partial.open(mode) as output:
                    while True:
                        chunk = response.read(1024 * 1024)
                        if not chunk:
                            break
                        output.write(chunk)
                        received += len(chunk)
                        if progress and received and received % (256 * 1024 * 1024) < len(chunk):
                            print(f"[sec-companyfacts] downloaded {received / (1024**3):.2f} GiB", flush=True)
                    output.flush()
                    os.fsync(output.fileno())
            inspect = inspect_archive(partial)
            digest = sha256_file(partial)
            os.replace(partial, destination)
            manifest = {
                "status": "SEC_COMPANYFACTS_ARCHIVE_VERIFIED",
                "source": URL,
                "retrievedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
                "resumedExisting": bool(offset),
                "output": {"path": str(destination), "bytes": destination.stat().st_size, "sha256": digest},
                "archive": inspect,
                "userAgentIdentity": user_agent.split("(", 1)[0].strip(),
            }
            manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
            return manifest
        except urllib.error.HTTPError as error:
            last_error = error
            if partial.exists() and error.code not in TRANSIENT_HTTP:
                partial.unlink()
            if error.code not in TRANSIENT_HTTP or attempt == 3:
                break
        except (zipfile.BadZipFile, ValueError, json.JSONDecodeError) as error:
            last_error = error
            partial.unlink(missing_ok=True)
            if attempt == 3:
                break
        except (OSError, urllib.error.URLError) as error:
            last_error = error
            if attempt == 3:
                break
        time.sleep(min(2 ** attempt, 8))
    raise RuntimeError(f"Failed to acquire SEC Company Facts archive: {last_error}") from last_error


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True, help="Local archive path; prefer ignored .local-data")
    args = parser.parse_args()
    agent = validate_user_agent(os.environ.get("SEC_USER_AGENT"))
    result = download(args.output, agent, progress=True)
    print(json.dumps({"status": result["status"], "output": str(args.output), "bytes": result["output"]["bytes"], "jsonFiles": result["archive"]["jsonMemberCount"]}))


if __name__ == "__main__":
    main()
