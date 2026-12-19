#!/usr/bin/env python3
"""Extract unreviewed identity fields from the audited Form 25 SEC capture."""
from __future__ import annotations

import argparse
from collections import Counter
import importlib.util
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
_AUDIT_SPEC = importlib.util.spec_from_file_location("sec_form25_document_capture_audit", Path(__file__).with_name("audit-sec-form25-document-capture.py"))
if _AUDIT_SPEC is None or _AUDIT_SPEC.loader is None:
    raise RuntimeError("Unable to load Form 25 capture replay auditor")
_AUDIT = importlib.util.module_from_spec(_AUDIT_SPEC)
_AUDIT_SPEC.loader.exec_module(_AUDIT)
audit_capture = _AUDIT.audit_capture
REPORT_SHA256 = _AUDIT._CAPTURE.REPORT_SHA256
from sec_form25_document_evidence import extract_record, write_immutable, sha256


def build(capture_path: Path) -> dict:
    audited = audit_capture(capture_path)
    manifest_path = capture_path / "manifest.json"
    manifest_raw = manifest_path.read_bytes()
    manifest = json.loads(manifest_raw)
    methods = {item["accessionNumber"]: item["matchMethod"] for item in audited["documentMatches"]}
    records = []
    for captured in manifest["records"]:
        if captured["completeSubmission"]["file"] is None:
            raise ValueError(f"{captured['accession']}: an SEC source submission is unavailable")
        file_path = capture_path / "filings" / captured["accession"].replace("-", "") / "complete-submission.txt"
        raw = file_path.read_bytes()
        if sha256(raw) != captured["completeSubmission"]["sha256"]:
            raise ValueError(f"{captured['accession']}: complete submission changed after its audit")
        records.append(extract_record(captured, raw, methods.get(captured["accession"])))
    if len(records) != audited["candidateCount"]:
        raise ValueError("document evidence count differs from the capture replay")
    issuer_matches = sum(record["formIssuerCikMatchesQueueIssuerContext"] is True for record in records)
    issuer_mismatches = sum(record["formIssuerCikMatchesQueueIssuerContext"] is False for record in records)
    xml_count = sum(record["parserKind"] == "XML" for record in records)
    html_count = sum(record["parserKind"] == "HTML" for record in records)
    class_count = sum(bool(record["classDescriptionInForm"]) for record in records)
    class_triage_counts = dict(sorted(Counter(record["instrumentClassWordingTriage"] for record in records).items()))
    anchor_counts = {key: dict(sorted(Counter(record["sourceTextAnchors"][key]["status"] for record in records).items()))
                     for key in ("issuerCikInForm", "issuerNameInForm", "exchangeCikInForm", "exchangeNameInForm",
                                 "classDescriptionInForm", "ruleProvisionInForm", "signatureDateInForm", "commissionFileNumberInForm")}
    attachment_events = [candidate for record in records for attachment in record["attachments"]
                         for candidate in attachment["tradingEventTextCandidates"]]
    capped_attachments = sum(attachment["tradingEventTextCandidatesTruncated"]
                             for record in records for attachment in record["attachments"])
    total_attachment_events = sum(attachment["tradingEventTextCandidateTotalCount"]
                                  for record in records for attachment in record["attachments"])
    sentence_dates = [date for candidate in attachment_events for date in candidate["dateCandidatesInSentence"]]
    settlement_documents = [item for record in records for item in record["terminalSettlementTextCandidates"]]
    settlement_candidates = [candidate for item in settlement_documents for candidate in item["candidates"]]
    return {
        "schemaVersion": "sec-form25-document-evidence-v12",
        "status": "SEC_FORM25_DOCUMENT_FIELDS_EXTRACTED_UNREVIEWED",
        "generatedAt": manifest["capturedAt"],
        "source": {
            "captureId": audited["captureId"],
            "captureManifestSha256": audited["manifestSha256"],
            "candidateReportSha256": REPORT_SHA256,
        },
        "counts": {
            "capturedSubmissions": len(records), "xmlPrimaryDocuments": xml_count,
            "htmlPrimaryDocuments": html_count, "classDescriptionExtracted": class_count,
            "formIssuerCikMatchesQueueContext": issuer_matches,
            "formIssuerCikDiffersFromQueueContext": issuer_mismatches,
            "instrumentClassWordingTriage": class_triage_counts,
            "sourceTextAnchorStatuses": anchor_counts,
            "attachmentsWithTradingEventTextCandidates": sum(bool(attachment["tradingEventTextCandidates"])
                for record in records for attachment in record["attachments"]),
            "tradingEventTextCandidates": len(attachment_events),
            "tradingEventTextCandidateTotalCount": total_attachment_events,
            "attachmentsWithCappedTradingEventCandidates": capped_attachments,
            "nearbyDateTextCandidates": sum(len(candidate["dateCandidatesNearby"]) for candidate in attachment_events),
            "sentenceContextDateTextCandidates": len(sentence_dates),
            "tradingEventCandidatesWithSentenceContextDates": sum(bool(candidate["dateCandidatesInSentence"]) for candidate in attachment_events),
            "documentsWithTerminalSettlementTextCandidates": sum(bool(item["candidates"]) for item in settlement_documents),
            "terminalSettlementTextCandidates": len(settlement_candidates),
            "contractualEntitlementTextCandidates": sum(candidate["status"] == "contractual_entitlement_only" for candidate in settlement_candidates),
            "settlementEvidenceTextCandidates": sum(candidate["status"] == "settlement_evidence_candidate" for candidate in settlement_candidates),
            "cappedTerminalSettlementDocuments": sum(item["truncated"] for item in settlement_documents),
            "queueEventLinks": sum(record["caseLinkCount"] for record in records),
            "queueExactAccessionLinks": sum(record["exactQueueSourceAccessionLinkCount"] for record in records),
        },
        "interpretation": "Primary Form 25 field extraction and terminal-settlement language matches are mechanical discovery hints only. Issuer CIK/title and class wording are source text, not proof that a queue ticker/security ID names that class. A Form 25 effective-removal date is not an actual final trading date or shareholder payout; even past-tense payment language requires exact event/holder/payment review.",
        "records": records,
        "semantics": {"automatedExtractionOnly": True, "humanReviewed": False,
                       "securityIdentityEstablished": False, "lastTradingDateEstablished": False,
                       "terminalProceedsEstablished": False, "terminalSettlementTextTriageReviewed": False,
                       "eventVerified": False, "trainingEligible": False,
                       "attachmentTradingEventScanTruncated": capped_attachments > 0},
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--capture", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    try:
        report = build(args.capture)
        output = write_immutable(report, args.output, report["source"]["captureManifestSha256"])
    except (OSError, ValueError, KeyError, TypeError, json.JSONDecodeError) as error:
        print(f"BUILD_BLOCKED: {error}", file=sys.stderr)
        return 2
    print(json.dumps({"status": report["status"], "output": str(output), "counts": report["counts"],
                      "trainingEligible": False}, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
