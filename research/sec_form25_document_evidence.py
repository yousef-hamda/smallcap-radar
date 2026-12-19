"""Extract conservative Form 25 primary-document fields from audited SEC bytes."""
from __future__ import annotations

import hashlib
import html
import json
import os
import re
import stat
import tempfile
import xml.etree.ElementTree as ET
from bisect import bisect_left, bisect_right
from html.parser import HTMLParser
from pathlib import Path
from typing import Any

from sec_form25_event_candidates import sha256


class _TableRows(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.rows: list[str] = []
        self._in_row = False
        self._parts: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag.lower() == "tr":
            self._in_row = True
            self._parts = []

    def handle_endtag(self, tag: str) -> None:
        if tag.lower() == "tr" and self._in_row:
            self.rows.append(" ".join(" ".join(self._parts).split()))
            self._in_row = False

    def handle_data(self, data: str) -> None:
        if self._in_row:
            self._parts.append(data)


def _blocks(raw: bytes) -> list[dict[str, Any]]:
    text = raw.decode("latin-1")
    found = []
    # SEC complete-submission delimiters are SGML control lines. Anchoring both
    # ends prevents delimiter-looking text inside a filing body from truncating it.
    for match in re.finditer(r"(?ims)^[ \t]*<DOCUMENT>[ \t]*\r?\n(.*?)^[ \t]*</DOCUMENT>[ \t]*(?:\r?\n|$)", text):
        body = match.group(1)
        def field(name: str) -> str:
            m = re.search(rf"(?im)^\s*<{name}>\s*([^\r\n<]*)", body)
            return m.group(1).strip() if m else ""
        payloads = re.findall(r"(?ims)^[ \t]*<TEXT>[ \t]*\r?\n(.*?)^[ \t]*</TEXT>[ \t]*(?:\r?\n|$)", body)
        if len(payloads) != 1:
            raise ValueError("SEC document block must contain exactly one line-delimited TEXT payload")
        found.append({"type": field("TYPE"), "filename": field("FILENAME"),
                      "description": field("DESCRIPTION"),
                      # Preserve exact TEXT payload for byte counts and hashes.
                      "body": payloads[0]})
    if not found:
        raise ValueError("complete submission contains no line-delimited SEC DOCUMENT blocks")
    return found


def _xml_fields(body: str) -> dict[str, Any] | None:
    match = re.search(r"(?is)<XML>\s*(.*?)\s*</XML>", body)
    if not match:
        return None
    try:
        root = ET.fromstring(match.group(1).strip())
    except ET.ParseError:
        return None

    def local(element: ET.Element) -> str:
        return element.tag.split("}")[-1].lower()

    def text_of(element: ET.Element | None) -> str | None:
        if element is None or element.text is None:
            return None
        value = " ".join(element.text.split())
        return value or None

    exchange = next((element for element in root.iter() if local(element) == "exchange"), None)
    issuer = next((element for element in root.iter() if local(element) == "issuer"), None)
    descendants = lambda parent, key: next((item for item in parent.iter() if local(item) == key), None) if parent is not None else None
    return {
        "issuerCikInForm": text_of(descendants(issuer, "cik")),
        "issuerNameInForm": text_of(descendants(issuer, "entityname")),
        "exchangeCikInForm": text_of(descendants(exchange, "cik")),
        "exchangeNameInForm": text_of(descendants(exchange, "entityname")),
        "classDescriptionInForm": text_of(descendants(root, "descriptionclasssecurity")),
        "ruleProvisionInForm": text_of(descendants(root, "ruleprovision")),
        "signatureDateInForm": text_of(descendants(root, "signaturedate")),
        "commissionFileNumberInForm": text_of(descendants(issuer, "filenumber")),
    }


def _html_fields(body: str) -> dict[str, Any]:
    parser = _TableRows()
    parser.feed(body)
    rows = parser.rows
    values: dict[str, Any] = {
        "issuerCikInForm": None,
        "issuerNameInForm": None,
        "exchangeCikInForm": None,
        "exchangeNameInForm": None,
        "classDescriptionInForm": None,
        "ruleProvisionInForm": None,
        "signatureDateInForm": None,
        "commissionFileNumberInForm": None,
    }
    for index, row in enumerate(rows):
        low = row.casefold()
        if "exact name of issuer" in low and "name of exchange" in low and index >= 2:
            values["issuerNameInForm"] = rows[index - 2] or None
            values["exchangeNameInForm"] = rows[index - 1] or None
        if "description of class of securities" in low and index >= 1:
            values["classDescriptionInForm"] = rows[index - 1] or None
        commission = re.search(r"commission file number\s+([0-9-]{3,30})", row, re.IGNORECASE)
        if commission:
            values["commissionFileNumberInForm"] = commission.group(1)
    visible = " ".join(rows)
    rule = re.search(r"17\s*CFR\s*240\.12d2-2\s*\([a-d]\s*\(\s*\d+\s*\)\s*\)", visible, re.IGNORECASE)
    if not rule:
        rule = re.search(r"17\s*CFR\s*240\.12d2-2\s*\([a-d]\)", visible, re.IGNORECASE)
    if rule:
        values["ruleProvisionInForm"] = " ".join(rule.group(0).split())
    return values


def class_wording_triage(description: str | None) -> str:
    """Lexical review queue hint; never an instrument identity determination."""
    if not isinstance(description, str) or not description.strip():
        return "MISSING_CLASS_TEXT"
    value = description.casefold()
    common = bool(re.search(r"\b(common|ordinary)\b", value))
    other = bool(re.search(r"\b(preferred|warrant|option|depositary|rights?|units?|notes?|debentures?|bonds?)\b", value))
    if common and not other:
        return "COMMON_OR_ORDINARY_WORDING_CANDIDATE"
    if common and other:
        return "MIXED_COMMON_AND_OTHER_TERMS_REVIEW"
    if other:
        return "NON_COMMON_INSTRUMENT_WORDING_CANDIDATE"
    return "OTHER_CLASS_WORDING_REVIEW"


_XML_FIELD_TAGS = {
    "issuerCikInForm": ("issuer", "cik"),
    "issuerNameInForm": ("issuer", "entityname"),
    "exchangeCikInForm": ("exchange", "cik"),
    "exchangeNameInForm": ("exchange", "entityname"),
    "classDescriptionInForm": (None, "descriptionclasssecurity"),
    "ruleProvisionInForm": (None, "ruleprovision"),
    "signatureDateInForm": ("signaturedata", "signaturedate"),
    "commissionFileNumberInForm": ("issuer", "filenumber"),
}
_TRADING_EVENT_TERMS = re.compile(
    r"\b(?:trading\s+(?:was|were|is|are|will\s+be|has\s+been|had\s+been)?\s+suspended|"
    r"suspended\s+trading|suspension\s+of\s+trading|"
    r"suspend(?:ed|ing)?\s+(?:trading|the\s+(?:common\s+)?(?:stock|shares|securities)|"
    r"(?:the\s+)?(?:common\s+)?(?:stock|shares|securities)\s+from\s+trading)|"
    r"last\s+(?:day|date)\s+of\s+trading|final\s+(?:day|date)\s+of\s+trading|"
    r"trading\s+(?:will\s+)?cease(?:d)?|ceased\s+trading)\b", re.IGNORECASE)
_DATE_TEXT = re.compile(
    r"\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|"
    r"Aug(?:ust)?|Sept?(?:ember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)"
    r"\.?\s+\d{1,2},?\s+20\d{2}\b|\b20\d{2}-\d{2}-\d{2}\b", re.IGNORECASE)
_SENTENCE_BOUNDARY = re.compile(r"[.!?](?=\s|$)|(?:\r?\n){2,}|</(?:p|div|li)\s*>", re.IGNORECASE)
_FOLLOWING_WORD = re.compile(r"\s*([A-Za-z]+)")
_FOLLOWING_INITIALISM = re.compile(r"[A-Za-z]\.")
_FOLLOWING_TOKEN_LOOKAHEAD = 128
_NONTERMINAL_PERIOD_WORDS = {
    "jan", "feb", "mar", "apr", "jun", "jul", "aug", "sep", "sept", "oct", "nov", "dec",
    "u.s", "e.g", "i.e", "d.c", "a.m", "p.m",
}
_COMPOUND_INITIAL_STARTERS = {"u", "e", "i", "d", "a", "p"}
_CORPORATE_ABBREVIATIONS = {"inc", "corp", "co", "ltd"}
_TERMINAL_ENTITLEMENT_TERMS = re.compile(
    r"\b(?:converted\s+into\s+(?:the\s+)?right\s+to\s+receive|"
    r"right\s+to\s+receive|entitled\s+to\s+receive|"
    r"will\s+receive|cash\s+consideration\s+of)\b", re.IGNORECASE)
_TERMINAL_SETTLEMENT_TERMS = re.compile(
    r"\b(?:(?:merger|cash|transaction)?\s*consideration\s+(?:has\s+been|was|were)\s+paid\s+to\s+"
    r"(?:(?:the|all)\s+)?(?:eligible\s+)?(?:holders|shareholders|stockholders)|"
    r"(?:consideration|payments?|distributions?)\s+(?:has\s+been|was|were)\s+"
    r"(?:paid|distributed|made|completed)\s+to\s+"
    r"(?:(?:the|all)\s+)?(?:eligible\s+)?(?:holders|shareholders|stockholders)|"
    r"(?:holders|shareholders|stockholders)\s+(?:have\s+(?:received|been\s+paid)|were\s+(?:paid|distributed)))\b",
    re.IGNORECASE)
_TERMINAL_CANDIDATE_LIMIT = 50


def _sentence_boundaries(body: str) -> tuple[list[tuple[int, int]], list[int], list[int]]:
    """Precompute punctuation/paragraph boundaries once per attachment payload."""
    boundaries = []
    for match in _SENTENCE_BOUNDARY.finditer(body):
        if match.group(0)[:1] == ".":
            prefix = body[max(0, match.start() - 12):match.start()]
            token_match = re.search(r"([A-Za-z]+(?:\.[A-Za-z]+)*)\s*$", prefix)
            token = token_match.group(1).casefold() if token_match else ""
            following_word_match = _FOLLOWING_WORD.match(
                body, match.end(), min(len(body), match.end() + _FOLLOWING_TOKEN_LOOKAHEAD))
            following_word_raw = following_word_match.group(1) if following_word_match else ""
            # Preserve the first dot in initialisms such as U.S. and E.g.
            # Single-letter periods otherwise remain boundaries: initials and
            # company class labels are too ambiguous for safe auto-merging.
            starts_compound = (token in _COMPOUND_INITIAL_STARTERS
                               and bool(_FOLLOWING_INITIALISM.match(body, match.end())))
            if (token in _NONTERMINAL_PERIOD_WORDS or starts_compound
                    or (token in _CORPORATE_ABBREVIATIONS and following_word_raw
                        and following_word_raw[0].islower())):
                continue
        boundaries.append((match.start(), match.end()))
    starts = [start for start, _ in boundaries]
    ends = [end for _, end in boundaries]
    return boundaries, starts, ends


def _sentence_span(body: str, position: int,
                   boundaries: tuple[list[tuple[int, int]], list[int], list[int]]) -> tuple[int, int]:
    """Approximate a source sentence; caller retains this only as a review hint."""
    spans, starts, ends = boundaries
    previous = bisect_right(ends, position) - 1
    following = bisect_left(starts, position)
    start = spans[previous][1] if previous >= 0 else 0
    end = spans[following][0] if following < len(spans) else len(body)
    return start, end


def _terminal_settlement_text_candidates(body: str) -> dict[str, Any]:
    """Flag entitlement/settlement language for review; never establish payoff.

    Offsets refer to the exact Latin-1-decoded SEC TEXT payload. Even a past-
    tense payment match can describe terms, a limited holder class, or a failed
    payment. It therefore remains a candidate and is never a payoff record.
    """
    matches = []
    for pattern, status in (
        (_TERMINAL_SETTLEMENT_TERMS, "settlement_evidence_candidate"),
        (_TERMINAL_ENTITLEMENT_TERMS, "contractual_entitlement_only"),
    ):
        matches.extend((status, match) for match in pattern.finditer(body))
    total = len(matches)
    candidates: list[dict[str, Any]] = []
    if not matches:
        return {
            "candidateLimit": _TERMINAL_CANDIDATE_LIMIT,
            "totalCandidateCount": 0,
            "truncated": False,
            "status": "no_settlement_evidence",
            "candidates": [],
            "evidenceVerified": False,
            "terminalProceeds": None,
            "trainingEligible": False,
        }
    boundaries = _sentence_boundaries(body)
    for status, match in matches[:_TERMINAL_CANDIDATE_LIMIT]:
        start, end = _sentence_span(body, match.start(), boundaries)
        candidates.append({
            "status": status,
            "termText": match.group(0),
            "termStart": match.start(),
            "termEnd": match.end(),
            "statementStart": start,
            "statementEnd": end,
            "statementSnippet": body[start:end],
            "humanReviewed": False,
            "settlementVerified": False,
            "trainingEligible": False,
            "offsetBasis": "latin1_decoded_TEXT_payload_character_offsets",
        })
    candidates.sort(key=lambda item: (item["termStart"], item["status"]))
    return {
        "candidateLimit": _TERMINAL_CANDIDATE_LIMIT,
        "totalCandidateCount": total,
        "truncated": total > _TERMINAL_CANDIDATE_LIMIT,
        "status": ("settlement_evidence_candidate" if any(item["status"] == "settlement_evidence_candidate" for item in candidates)
                   else "contractual_entitlement_only" if candidates else "no_settlement_evidence"),
        "candidates": candidates,
        "evidenceVerified": False,
        "terminalProceeds": None,
        "trainingEligible": False,
    }


def terminal_settlement_submission_summary(raw: bytes) -> dict[str, Any]:
    """Return hash-bound lexical triage for every document in a captured SEC submission."""
    if not isinstance(raw, bytes):
        raise TypeError("SEC submission must be retained as raw bytes")
    submission_hash = sha256(raw)
    blocks = _blocks(raw)
    documents = []
    candidates = []
    for block in blocks:
        payload = block["body"].encode("latin-1")
        result = _terminal_settlement_text_candidates(block["body"])
        if not result["candidates"]:
            continue
        document = {
            "type": block["type"], "filename": block["filename"],
            "textPayloadSha256": sha256(payload), "textPayloadBytes": len(payload),
            "status": result["status"], "candidateCount": len(result["candidates"]),
            "totalCandidateCount": result["totalCandidateCount"],
            "truncated": result["truncated"],
        }
        documents.append(document)
        for candidate in result["candidates"]:
            candidates.append({
                "type": block["type"], "filename": block["filename"],
                "textPayloadSha256": document["textPayloadSha256"],
                "status": candidate["status"], "termText": candidate["termText"],
                "termStart": candidate["termStart"], "termEnd": candidate["termEnd"],
                "statementStart": candidate["statementStart"], "statementEnd": candidate["statementEnd"],
            })
    return {
        "submissionSha256": submission_hash,
        "documentCount": len(blocks),
        "candidateDocumentCount": len(documents),
        "candidateCount": len(candidates),
        "contractualEntitlementCandidateCount": sum(item["status"] == "contractual_entitlement_only" for item in candidates),
        "settlementEvidenceCandidateCount": sum(item["status"] == "settlement_evidence_candidate" for item in candidates),
        "documents": documents,
        "candidates": candidates,
        "evidenceVerified": False,
        "terminalProceeds": None,
        "trainingEligible": False,
    }


def _attachment_trading_event_candidates(body: str) -> dict[str, Any]:
    """Create unreviewed lexical candidates; nearby dates are not event dates."""
    candidates = []
    total = 0
    limit = 50
    boundaries = _sentence_boundaries(body)
    parsed_dates = list(_DATE_TEXT.finditer(body))
    parsed_date_starts = [date.start() for date in parsed_dates]
    for match in _TRADING_EVENT_TERMS.finditer(body):
        total += 1
        if len(candidates) >= limit:
            continue
        snippet_start, snippet_end = max(0, match.start() - 240), min(len(body), match.end() + 360)
        date_candidates = [{"text": date.group(0), "start": date.start(), "end": date.end()}
                           for date in _DATE_TEXT.finditer(body, snippet_start, snippet_end)]
        statement_start, statement_end = _sentence_span(body, match.start(), boundaries)
        first_date = bisect_left(parsed_date_starts, statement_start)
        last_date = bisect_left(parsed_date_starts, statement_end)
        statement_dates = [{"text": date.group(0), "start": date.start(), "end": date.end()}
                           for date in parsed_dates[first_date:last_date]]
        candidates.append({
            "status": "UNREVIEWED_LEXICAL_TRADING_EVENT_CANDIDATE",
            "humanReviewed": False,
            "eventVerified": False,
            "actualLastTradingDate": None,
            "termText": match.group(0),
            "termStart": match.start(), "termEnd": match.end(),
            "dateCandidatesNearby": date_candidates,
            "dateCandidatesInSentence": statement_dates,
            "sentenceBoundaryMethod": "punctuation_and_paragraph_heuristic_review_only",
            "statementStart": statement_start, "statementEnd": statement_end,
            "statementSnippet": body[statement_start:statement_end],
            "snippetStart": snippet_start, "snippetEnd": snippet_end,
            "snippet": body[snippet_start:snippet_end],
            "offsetBasis": "latin1_decoded_TEXT_payload_character_offsets",
        })
    return {"candidateLimit": limit, "totalCandidateCount": total,
            "truncated": total > limit, "candidates": candidates}


def _xml_source_ranges(body: str) -> dict[str, list[dict[str, Any]]]:
    """Find raw text ranges inside the semantic XML parent/field tags."""
    def tag_matches(text: str, tag: str) -> list[re.Match[str]]:
        pattern = rf"<(?P<prefix>(?:[A-Za-z_][\w.-]*:)?)\s*{re.escape(tag)}\b[^>]*>(.*?)</(?P=prefix)\s*{re.escape(tag)}\s*>"
        return list(re.finditer(pattern, text, re.IGNORECASE | re.DOTALL))

    ranges: dict[str, list[dict[str, Any]]] = {}
    for key, (parent_tag, field_tag) in _XML_FIELD_TAGS.items():
        if parent_tag is None:
            parents = [(0, len(body), body, "document")]
        else:
            parents = [(match.start(2), match.end(2), match.group(2), parent_tag)
                       for match in tag_matches(body, parent_tag)]
        found = []
        for parent_start, _parent_end, parent_text, context_tag in parents:
            for match in tag_matches(parent_text, field_tag):
                start = parent_start + match.start(2)
                end = parent_start + match.end(2)
                open_start = parent_start + match.start()
                open_end = parent_start + match.end()
                found.append({"start": start, "end": end, "fieldTag": field_tag,
                              "parentTag": context_tag, "contextStart": open_start,
                              "contextEnd": open_end})
        ranges[key] = found
    return ranges


def _source_text_anchor(body: str, value: str | None,
                        field_ranges: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    """Locate extracted text only inside its parsed source-field context."""
    base = {"value": value, "offsetBasis": "latin1_decoded_TEXT_payload_character_offsets",
            "sourceTextMechanicallyMatched": False, "humanReviewed": False}
    if not isinstance(value, str) or not value.strip():
        return {**base, "status": "NO_EXTRACTED_VALUE", "occurrenceCount": 0, "spans": []}
    if field_ranges is None:
        return {**base, "status": "FIELD_CONTEXT_NOT_AVAILABLE", "occurrenceCount": 0, "spans": []}

    normalized_value = " ".join(value.split())
    spans = []
    candidate_count = len(field_ranges)
    for candidate in field_ranges:
        raw_text = body[candidate["start"]:candidate["end"]]
        decoded = " ".join(html.unescape(re.sub(r"<[^>]*>", " ", raw_text)).split())
        if decoded != normalized_value:
            continue
        context_start, context_end = candidate["contextStart"], candidate["contextEnd"]
        spans.append({"start": candidate["start"], "end": candidate["end"],
                      "fieldTag": candidate["fieldTag"], "parentTag": candidate["parentTag"],
                      "snippetStart": context_start, "snippetEnd": context_end,
                      "snippet": body[context_start:context_end]})
    count = len(spans)
    return {**base,
            "status": "UNIQUE_FIELD_CONTEXT_MATCH" if count == 1 else "MULTIPLE_FIELD_CONTEXT_MATCHES" if count > 1 else "FIELD_CONTEXT_VALUE_MISMATCH" if candidate_count else "FIELD_CONTEXT_TAG_NOT_FOUND",
            "sourceTextMechanicallyMatched": count == 1,
            "fieldContextCandidateCount": candidate_count,
            "occurrenceCount": count, "spans": spans}


def extract_record(record: dict, raw: bytes, primary_match_method: str | None = None) -> dict:
    accession, form = record.get("accession"), record.get("form")
    blocks = _blocks(raw)
    primary_candidates = [block for block in blocks if block["type"].strip().upper() == form]
    if len(primary_candidates) != 1:
        raise ValueError(f"{accession}: expected one Form 25 primary document; found {len(primary_candidates)}")
    primary = primary_candidates[0]
    expected_name = str(record.get("primaryDocument", "")).split("/")[-1]
    if primary["filename"] != expected_name:
        raise ValueError(f"{accession}: Form 25 primary document basename does not match captured source")
    fields = _xml_fields(primary["body"])
    parser_kind = "XML" if fields is not None else "HTML"
    if fields is None:
        fields = _html_fields(primary["body"])
    xml_ranges = _xml_source_ranges(primary["body"]) if parser_kind == "XML" else {}
    source_anchors = {key: _source_text_anchor(primary["body"], fields.get(key),
                                               xml_ranges.get(key) if parser_kind == "XML" else None)
                      for key in _XML_FIELD_TAGS}
    link_ciks = sorted({str(int(link["issuerCikCandidate"])) for link in record.get("links", [])})
    form_cik = fields.get("issuerCikInForm")
    form_cik_normalized = str(int(form_cik)) if isinstance(form_cik, str) and form_cik.isdigit() and int(form_cik) > 0 else None
    context_match = form_cik_normalized in link_ciks if form_cik_normalized is not None else None
    queue_links = []
    for link in record.get("links", []):
        candidate_cik = link.get("issuerCikCandidate")
        normalized_cik = str(int(candidate_cik)) if str(candidate_cik).isdigit() and int(candidate_cik) > 0 else None
        queue_links.append({
            "eventId": link.get("eventId"),
            "issuerCikCandidate": normalized_cik,
            "eventDateCandidate": link.get("eventDateCandidate"),
            "statutoryEffectiveDateCandidate": link.get("statutoryEffectiveDateCandidate"),
            "eventDateOffsetDays": link.get("eventDateOffsetDays"),
            "sourceRowHash": link.get("sourceRowHash"),
            "accessionMatchesQueueSource": link.get("accessionMatchesQueueSource") is True,
        })
    attachments = []
    terminal_candidates = []
    for block in blocks:
        settlement = _terminal_settlement_text_candidates(block["body"])
        if settlement["candidates"] or block is primary:
            terminal_candidates.append({
                "type": block["type"],
                "filename": block["filename"],
                "textPayloadSha256": sha256(block["body"].encode("latin-1")),
                "textPayloadBytes": len(block["body"].encode("latin-1")),
                **settlement,
            })
        if block is primary:
            continue
        candidates = _attachment_trading_event_candidates(block["body"])
        attachments.append({"type": block["type"], "filename": block["filename"],
                            "description": block["description"], "textPayloadSha256": sha256(block["body"].encode("latin-1")),
                            "textPayloadBytes": len(block["body"].encode("latin-1")),
                            "tradingEventTextCandidateLimit": candidates["candidateLimit"],
                            "tradingEventTextCandidateTotalCount": candidates["totalCandidateCount"],
                            "tradingEventTextCandidatesTruncated": candidates["truncated"],
                            "tradingEventTextCandidates": candidates["candidates"]})
    return {
        "accessionNumber": accession,
        "form": form,
        "primaryDocumentPathFromSubmissions": record.get("primaryDocument"),
        "primaryDocumentFilingName": primary["filename"],
        "primaryDocumentMatchMethod": primary_match_method,
        "primaryDocumentTextPayloadSha256": sha256(primary["body"].encode("latin-1")),
        "primaryDocumentTextPayloadBytes": len(primary["body"].encode("latin-1")),
        "parserKind": parser_kind,
        **fields,
        "sourceTextAnchors": source_anchors,
        "instrumentClassWordingTriage": class_wording_triage(fields.get("classDescriptionInForm")),
        "instrumentClassTriageIsHumanReviewed": False,
        "formIssuerCikMatchesQueueIssuerContext": context_match,
        "linkedQueueIssuerCiks": link_ciks,
        "caseLinkCount": len(record.get("links", [])),
        "exactQueueSourceAccessionLinkCount": sum(bool(link.get("accessionMatchesQueueSource")) for link in record.get("links", [])),
        "queueEventLinks": queue_links,
        "attachments": attachments,
        "terminalSettlementTextCandidates": terminal_candidates,
        "terminalSettlementEvidenceVerified": False,
        "securityIdFromForm": None,
        "shareClassVerified": False,
        "actualLastTradingDate": None,
        "terminalProceeds": None,
        "eventVerified": False,
        "trainingEligible": False,
        "reviewStatus": "AUTOMATIC_FIELD_EXTRACTION_UNREVIEWED",
    }


def write_immutable(report: dict, output: Path, capture_manifest_sha256: str) -> Path:
    output = Path(os.path.abspath(output))
    root = Path(os.path.abspath(".local-data/research"))
    if not output.is_relative_to(root) or output == root or output.suffix != ".json":
        raise ValueError("document evidence output must be a JSON file under .local-data/research")
    cursor = Path(output.anchor)
    for part in output.parts[1:]:
        cursor /= part
        if cursor.exists() or cursor.is_symlink():
            info = cursor.lstat()
            if stat.S_ISLNK(info.st_mode):
                raise ValueError(f"symlink path rejected: {cursor}")
            if cursor != output and not stat.S_ISDIR(info.st_mode):
                raise ValueError(f"non-directory path component rejected: {cursor}")
    output.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    if stat.S_IMODE(output.parent.stat().st_mode) & 0o077 or output.exists() or output.is_symlink():
        raise FileExistsError("refusing to overwrite or publish into a non-private directory")
    raw = (json.dumps(report, sort_keys=True, indent=2) + "\n").encode()
    manifest_path = Path(str(output) + ".manifest.json")
    if manifest_path.exists() or manifest_path.is_symlink():
        raise FileExistsError("refusing to overwrite evidence manifest")
    sidecar = {"schemaVersion": "sec-form25-document-evidence-manifest-v12", "status": report["status"],
               "output": {"path": str(output.relative_to(Path.cwd())), "sha256": sha256(raw), "bytes": len(raw),
                          "recordCount": len(report["records"])},
               "captureManifestSha256": capture_manifest_sha256, "trainingEligible": False}
    manifest_raw = (json.dumps(sidecar, sort_keys=True, indent=2) + "\n").encode()
    fds = []
    temps = []
    published = False
    try:
        for content in (raw, manifest_raw):
            fd, temp = tempfile.mkstemp(prefix=f".{output.name}.", suffix=".tmp", dir=output.parent)
            fds.append(fd)
            temps.append(temp)
            os.fchmod(fd, 0o600)
            with os.fdopen(fd, "wb") as stream:
                stream.write(content)
                stream.flush()
                os.fsync(stream.fileno())
        os.link(temps[0], output)
        published = True
        os.link(temps[1], manifest_path)
    except Exception:
        if published:
            output.unlink(missing_ok=True)
        raise
    finally:
        for temp in temps:
            Path(temp).unlink(missing_ok=True)
        for fd in fds:
            try:
                os.close(fd)
            except OSError:
                pass
    return output
