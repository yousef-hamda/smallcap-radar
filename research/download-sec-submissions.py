#!/usr/bin/env python3
"""Acquire and hash-pin the SEC's official all-filer Submissions API ZIP."""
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

URL = "https://www.sec.gov/Archives/edgar/daily-index/bulkdata/submissions.zip"
USER_AGENT_FORMAT = re.compile(r"[^()@]+\s+\([^()\s]+@[^()\s]+\.[^()\s]+\)")
TRANSIENT_HTTP = {408, 425, 429, 500, 502, 503, 504}
CIK_MEMBER = re.compile(r"^CIK\d{10}(?:-submissions-\d{3})?\.json$", re.IGNORECASE)
CIK_VALUE = re.compile(r"^\d{1,10}$")


def validate_user_agent(value: str | None) -> str:
    agent = (value or "").strip()
    if (not agent or len(agent) > 256 or not USER_AGENT_FORMAT.fullmatch(agent)
            or "noreply" in agent.lower()
            or any(ord(char) < 32 or ord(char) == 127 for char in agent)):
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
            raise ValueError("SEC Submissions ZIP is empty")
        names = [info.filename for info in infos]
        if len(names) != len(set(names)):
            raise ValueError("SEC Submissions ZIP contains duplicate member names")
        if any(Path(name).is_absolute() or ".." in Path(name).parts for name in names):
            raise ValueError("SEC Submissions ZIP contains an unsafe member path")
        cik_infos = [info for info in infos if CIK_MEMBER.fullmatch(Path(info.filename).name)]
        if not cik_infos:
            raise ValueError("SEC Submissions ZIP contains no CIK JSON members")
        # CRC verification covers the entire compressed archive; parse a bounded
        # member to confirm the expected SEC company-submissions shape.
        bad = archive.testzip()
        if bad:
            raise ValueError(f"Corrupt member in SEC Submissions ZIP: {bad}")
        sample = None
        for info in cik_infos:
            candidate = json.loads(archive.read(info))
            filings = candidate.get("filings") if isinstance(candidate, dict) else None
            recent = filings.get("recent") if isinstance(filings, dict) else None
            sample_cik = candidate.get("cik") if isinstance(candidate, dict) else None
            if (isinstance(candidate, dict)
                    and (isinstance(sample_cik, int) and sample_cik > 0
                         or isinstance(sample_cik, str) and CIK_VALUE.fullmatch(sample_cik))
                    and isinstance(recent, dict) and isinstance(recent.get("form"), list)
                    and isinstance(recent.get("accessionNumber"), list)):
                sample = (info, candidate)
                break
        if sample is None:
            raise ValueError("SEC Submissions ZIP contains no JSON with the expected company-submissions schema")
        sample_info, sample_payload = sample
        return {
            "memberCount": len(infos),
            "cikJsonMemberCount": len(cik_infos),
            "uncompressedBytes": sum(info.file_size for info in infos),
            "sampleMember": sample_info.filename,
            "sampleCik": sample_payload["cik"],
        }


def download(destination: Path, user_agent: str, opener=urllib.request.urlopen,
             progress: bool = False, pause=time.sleep) -> dict:
    user_agent = validate_user_agent(user_agent)
    destination.parent.mkdir(parents=True, exist_ok=True)
    manifest_path = Path(str(destination) + ".manifest.json")
    if destination.exists():
        archive_info = inspect_archive(destination)
        digest = sha256_file(destination)
        manifest = {
            "status": "SEC_SUBMISSIONS_ARCHIVE_VERIFIED",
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
    partial_meta_path = Path(str(partial) + ".meta.json")
    last_error: Exception | None = None
    for attempt in range(4):
        offset = partial.stat().st_size if partial.exists() else 0
        partial_meta = None
        if offset and partial_meta_path.exists():
            try:
                partial_meta = json.loads(partial_meta_path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                partial_meta = None
        if offset and (
            not isinstance(partial_meta, dict)
            or not (partial_meta.get("etag") or partial_meta.get("lastModified"))
        ):
            partial.unlink(missing_ok=True)
            partial_meta_path.unlink(missing_ok=True)
            offset = 0
        headers = {
            "User-Agent": user_agent,
            "Accept": "application/zip, application/octet-stream",
            "Accept-Encoding": "identity",
        }
        if offset:
            headers["Range"] = f"bytes={offset}-"
        request = urllib.request.Request(URL, headers=headers)
        try:
            with opener(request, timeout=600) as response:
                status = getattr(response, "status", 200)
                if status not in ({206} if offset else {200}):
                    if status == 200 and offset:
                        offset = 0
                    else:
                        raise OSError(f"SEC returned unexpected HTTP {status}")
                content_range = response.headers.get("Content-Range") if offset else None
                if offset and (not content_range or not content_range.startswith(f"bytes {offset}-")):
                    partial.unlink(missing_ok=True)
                    partial_meta_path.unlink(missing_ok=True)
                    raise OSError("SEC resume response has an invalid Content-Range")
                response_etag = response.headers.get("ETag")
                response_modified = response.headers.get("Last-Modified")
                if offset and (
                    (partial_meta.get("etag") and response_etag != partial_meta["etag"])
                    or (partial_meta.get("lastModified") and response_modified != partial_meta["lastModified"])
                ):
                    partial.unlink(missing_ok=True)
                    partial_meta_path.unlink(missing_ok=True)
                    raise OSError("SEC resume response belongs to a different archive version")
                if not offset:
                    raw_length = response.headers.get("Content-Length")
                    try:
                        content_length = int(raw_length) if raw_length is not None else None
                    except (TypeError, ValueError):
                        content_length = None
                    partial_meta = {
                        "url": URL,
                        "etag": response_etag,
                        "lastModified": response_modified,
                        "contentLength": content_length,
                    }
                    partial_meta_path.write_text(json.dumps(partial_meta, indent=2) + "\n", encoding="utf-8")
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
                            print(f"[sec-submissions] downloaded {received / (1024**3):.2f} GiB", flush=True)
                    output.flush()
                    os.fsync(output.fileno())
            if partial_meta and partial_meta.get("contentLength") is not None and partial.stat().st_size != partial_meta["contentLength"]:
                raise OSError("SEC archive response ended before the declared Content-Length")
            archive_info = inspect_archive(partial)
            digest = sha256_file(partial)
            os.replace(partial, destination)
            partial_meta_path.unlink(missing_ok=True)
            manifest = {
                "status": "SEC_SUBMISSIONS_ARCHIVE_VERIFIED",
                "source": URL,
                "retrievedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
                "resumedExisting": bool(offset),
                "output": {"path": str(destination), "bytes": destination.stat().st_size, "sha256": digest},
                "archive": archive_info,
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
            partial_meta_path.unlink(missing_ok=True)
            if attempt == 3:
                break
        except (OSError, urllib.error.URLError) as error:
            last_error = error
            if attempt == 3:
                break
        pause(min(2 ** attempt, 8))
    raise RuntimeError(f"Failed to acquire SEC Submissions archive: {last_error}") from last_error


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=True, type=Path, help="Local ZIP path; use ignored .local-data")
    args = parser.parse_args()
    user_agent = validate_user_agent(os.environ.get("SEC_USER_AGENT"))
    result = download(args.output, user_agent, progress=True)
    print(json.dumps({"status": result["status"], "output": str(args.output),
                      "bytes": result["output"]["bytes"], "sha256": result["output"]["sha256"],
                      "cikJsonMemberCount": result["archive"]["cikJsonMemberCount"]}, indent=2))


if __name__ == "__main__":
    main()
