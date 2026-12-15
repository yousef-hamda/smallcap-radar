from __future__ import annotations

import sys
import hashlib
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "research"))
from sec_form25_document_evidence import class_wording_triage, extract_record, _attachment_trading_event_candidates, _html_fields, _source_text_anchor, _terminal_settlement_text_candidates, terminal_settlement_submission_summary, _xml_fields, _xml_source_ranges  # noqa: E402


class Form25DocumentEvidenceTest(unittest.TestCase):
    def test_terminal_text_triage_separates_contractual_entitlement_from_past_payment_candidate(self) -> None:
        entitlement = "At the effective time, each eligible share converted into the right to receive $7.00 in cash."
        result = _terminal_settlement_text_candidates(entitlement)
        self.assertEqual(result["status"], "contractual_entitlement_only")
        self.assertEqual(len(result["candidates"]), 1)
        item = result["candidates"][0]
        self.assertFalse(item["humanReviewed"])
        self.assertFalse(item["settlementVerified"])
        self.assertFalse(item["trainingEligible"])
        self.assertEqual(entitlement[item["termStart"]:item["termEnd"]], item["termText"])
        self.assertIsNone(result["terminalProceeds"])
        self.assertFalse(result["evidenceVerified"])

        paid = "The merger consideration was paid to all shareholders on June 1, 2026."
        result = _terminal_settlement_text_candidates(paid)
        self.assertEqual(result["status"], "settlement_evidence_candidate")
        self.assertEqual(paid[result["candidates"][0]["termStart"]:result["candidates"][0]["termEnd"]],
                         result["candidates"][0]["termText"])
        self.assertFalse(result["candidates"][0]["settlementVerified"],
                         "lexical matches must never be promoted to holder-payment proof")

    def test_terminal_text_triage_does_not_promote_future_or_unmatched_language(self) -> None:
        for text in (
            "Holders will be paid after closing.",
            "Amounts distributed to holders will be reconciled by the transfer agent.",
            "The company completed the transaction and closed its accounts.",
            "A payment was made to a lender under the credit agreement.",
        ):
            result = _terminal_settlement_text_candidates(text)
            self.assertEqual(result["status"], "no_settlement_evidence")
            self.assertEqual(result["candidates"], [])
            self.assertIsNone(result["terminalProceeds"])
            self.assertFalse(result["trainingEligible"])

    def test_terminal_submission_summary_pins_document_and_source_offsets_without_issuing_payoff(self) -> None:
        accession = "0000000001-26-000001"
        raw = f"""<SEC-DOCUMENT>{accession}.txt
ACCESSION NUMBER: {accession}
<DOCUMENT>
<TYPE>8-K
<FILENAME>primary.htm
<TEXT>
<p>Eligible shareholders were paid $7.00 per share on June 1, 2026.</p>
</TEXT>
</DOCUMENT>
<DOCUMENT>
<TYPE>EX-10.1
<FILENAME>credit.htm
<TEXT>
A payment was made to a Lender under the credit agreement.
</TEXT>
</DOCUMENT>
""".encode("latin-1")
        report = terminal_settlement_submission_summary(raw)
        self.assertEqual(report["submissionSha256"], hashlib.sha256(raw).hexdigest())
        self.assertEqual(report["documentCount"], 2)
        self.assertEqual(report["settlementEvidenceCandidateCount"], 1)
        self.assertEqual(report["contractualEntitlementCandidateCount"], 0)
        self.assertEqual(report["candidates"][0]["filename"], "primary.htm")
        self.assertEqual(report["candidates"][0]["status"], "settlement_evidence_candidate")
        self.assertFalse(report["evidenceVerified"])
        self.assertIsNone(report["terminalProceeds"])
        self.assertFalse(report["trainingEligible"])

    def test_xml_form_extracts_class_issuer_exchange_and_rule_without_promotion(self) -> None:
        body = """<XML><notificationOfRemoval>
<exchange><cik>0000876661</cik><entityName>New York Stock Exchange</entityName></exchange>
<issuer><cik>0001567892</cik><entityName>Mallinckrodt plc</entityName><fileNumber>001-35803</fileNumber></issuer>
<descriptionClassSecurity>Ordinary Shares</descriptionClassSecurity>
<ruleProvision>17 CFR 240.12d2-2(b)</ruleProvision>
<signatureData><signatureDate>2020-10-13</signatureDate></signatureData>
</notificationOfRemoval></XML>"""
        parsed = _xml_fields(body)
        self.assertEqual(parsed["issuerCikInForm"], "0001567892")
        self.assertEqual(parsed["issuerNameInForm"], "Mallinckrodt plc")
        self.assertEqual(parsed["exchangeNameInForm"], "New York Stock Exchange")
        self.assertEqual(parsed["classDescriptionInForm"], "Ordinary Shares")
        self.assertEqual(parsed["ruleProvisionInForm"], "17 CFR 240.12d2-2(b)")
        self.assertEqual(parsed["signatureDateInForm"], "2020-10-13")

    def test_source_text_anchor_records_exact_unique_offset_without_verification(self) -> None:
        body = "\n<descriptionClassSecurity>Ordinary   Shares</descriptionClassSecurity>\n"
        anchor = _source_text_anchor(body, "Ordinary Shares", _xml_source_ranges(body)["classDescriptionInForm"])
        self.assertEqual(anchor["status"], "UNIQUE_FIELD_CONTEXT_MATCH")
        self.assertTrue(anchor["sourceTextMechanicallyMatched"])
        self.assertFalse(anchor["humanReviewed"])
        span = anchor["spans"][0]
        self.assertEqual(body[span["start"]:span["end"]], "Ordinary   Shares")
        self.assertIn("Ordinary   Shares", span["snippet"])

    def test_source_text_anchor_withholds_ambiguous_and_missing_strings(self) -> None:
        duplicated = "<descriptionClassSecurity>Same</descriptionClassSecurity><descriptionClassSecurity>Same</descriptionClassSecurity>"
        self.assertEqual(_source_text_anchor(duplicated, "Same", _xml_source_ranges(duplicated)["classDescriptionInForm"])["status"],
                         "MULTIPLE_FIELD_CONTEXT_MATCHES")
        self.assertEqual(_source_text_anchor("No evidence", "Missing", [])["status"], "FIELD_CONTEXT_TAG_NOT_FOUND")
        self.assertEqual(_source_text_anchor("Anything", None)["status"], "NO_EXTRACTED_VALUE")

    def test_xml_anchor_decodes_numeric_entities_only_inside_the_semantic_field(self) -> None:
        body = ("<issuer><entityName>A&#38;B Corp</entityName></issuer>"
                "<exchange><entityName>EX</entityName></exchange>"
                "<descriptionClassSecurity>O&#39;Brien Shares</descriptionClassSecurity>"
                "<note>A&amp;B Corp O'Brien Shares</note>")
        ranges = _xml_source_ranges(body)
        issuer = _source_text_anchor(body, "A&B Corp", ranges["issuerNameInForm"])
        security_class = _source_text_anchor(body, "O'Brien Shares", ranges["classDescriptionInForm"])
        self.assertEqual(issuer["status"], "UNIQUE_FIELD_CONTEXT_MATCH")
        self.assertEqual(security_class["status"], "UNIQUE_FIELD_CONTEXT_MATCH")
        self.assertEqual(body[issuer["spans"][0]["start"]:issuer["spans"][0]["end"]], "A&#38;B Corp")
        self.assertEqual(body[security_class["spans"][0]["start"]:security_class["spans"][0]["end"]], "O&#39;Brien Shares")
        self.assertEqual(issuer["spans"][0]["parentTag"], "issuer")

    def test_attachment_notice_candidates_keep_exact_offsets_and_nearby_dates_unverified(self) -> None:
        body = ("The Exchange stated that trading was suspended in the Securities prior to market open "
                "on June 29, 2020. This is only a text candidate.")
        result = _attachment_trading_event_candidates(body)
        self.assertEqual(result["totalCandidateCount"], 1)
        self.assertFalse(result["truncated"])
        candidate = result["candidates"][0]
        self.assertEqual(candidate["status"], "UNREVIEWED_LEXICAL_TRADING_EVENT_CANDIDATE")
        self.assertFalse(candidate["humanReviewed"])
        self.assertFalse(candidate["eventVerified"])
        self.assertIsNone(candidate["actualLastTradingDate"])
        self.assertEqual(body[candidate["termStart"]:candidate["termEnd"]], "trading was suspended")
        self.assertEqual([body[item["start"]:item["end"]] for item in candidate["dateCandidatesNearby"]],
                         ["June 29, 2020"])
        self.assertEqual(_attachment_trading_event_candidates("A proposed suspension may occur next year.")["candidates"], [])

    def test_attachment_candidate_cap_reports_total_and_truncation(self) -> None:
        body = " ".join("trading was suspended in the stock" for _ in range(51))
        result = _attachment_trading_event_candidates(body)
        self.assertEqual(result["candidateLimit"], 50)
        self.assertEqual(result["totalCandidateCount"], 51)
        self.assertEqual(len(result["candidates"]), 50)
        self.assertTrue(result["truncated"])

    def test_sentence_context_dates_exclude_neighboring_sentences_and_keep_periodic_months(self) -> None:
        body = ("The delisting letter was dated June 28, 2020. "
                "Trading was suspended at close on Sept. 17, 2008. "
                "The appeal deadline was October 2, 2008.")
        result = _attachment_trading_event_candidates(body)
        candidate = result["candidates"][0]
        self.assertEqual([date["text"] for date in candidate["dateCandidatesNearby"]],
                         ["June 28, 2020", "Sept. 17, 2008", "October 2, 2008"])
        self.assertEqual([date["text"] for date in candidate["dateCandidatesInSentence"]],
                         ["Sept. 17, 2008"])
        start, end = candidate["statementStart"], candidate["statementEnd"]
        self.assertIn(candidate["termText"], body[start:end])
        self.assertEqual(candidate["sentenceBoundaryMethod"], "punctuation_and_paragraph_heuristic_review_only")

    def test_sentence_context_handles_corporate_abbreviations_us_and_crlf_paragraphs(self) -> None:
        body = "Trading was suspended by Example Inc. The appeal deadline is June 29, 2020."
        candidate = _attachment_trading_event_candidates(body)["candidates"][0]
        self.assertEqual(candidate["dateCandidatesInSentence"], [])
        self.assertNotIn("appeal deadline", candidate["statementSnippet"])

        body = "Trading was suspended by the U.S. on June 1, 2020."
        candidate = _attachment_trading_event_candidates(body)["candidates"][0]
        self.assertEqual([date["text"] for date in candidate["dateCandidatesInSentence"]], ["June 1, 2020"])

        body = "Trading was suspended on May 1, 2020.\r\n\r\nThe appeal deadline is June 29, 2020."
        candidate = _attachment_trading_event_candidates(body)["candidates"][0]
        self.assertEqual([date["text"] for date in candidate["dateCandidatesInSentence"]], ["May 1, 2020"])

    def test_sentence_context_uses_following_word_for_corporate_and_initial_periods(self) -> None:
        for suffix in ("Inc.", "Corp."):
            body = f"Trading was suspended by Example {suffix} on June 29, 2020."
            candidate = _attachment_trading_event_candidates(body)["candidates"][0]
            self.assertEqual([date["text"] for date in candidate["dateCandidatesInSentence"]], ["June 29, 2020"])

        body = "Trading was suspended by Company A. The appeal deadline is June 29, 2020."
        candidate = _attachment_trading_event_candidates(body)["candidates"][0]
        self.assertEqual(candidate["dateCandidatesInSentence"], [])

        body = ("The notice was dated May 1, 2020 and signed by Company A. "
                "Trading was suspended on June 29, 2020.")
        candidate = _attachment_trading_event_candidates(body)["candidates"][0]
        self.assertEqual([date["text"] for date in candidate["dateCandidatesInSentence"]], ["June 29, 2020"])

    def test_html_form_uses_neighboring_labeled_table_rows(self) -> None:
        html = """<table>
<tr><td>Commission File Number 001-09317</td></tr>
<tr><td>EQUITY COMMONWEALTH</td></tr><tr><td>New York Stock Exchange LLC</td></tr>
<tr><td>(Exact name of Issuer as specified in its charter, and name of Exchange where security is listed and/or registered)</td></tr>
<tr><td>Common Shares of Beneficial Interest</td></tr><tr><td>(Description of class of securities)</td></tr>
</table>"""
        parsed = _html_fields(html)
        self.assertEqual(parsed["issuerNameInForm"], "EQUITY COMMONWEALTH")
        self.assertEqual(parsed["exchangeNameInForm"], "New York Stock Exchange LLC")
        self.assertEqual(parsed["classDescriptionInForm"], "Common Shares of Beneficial Interest")
        self.assertEqual(parsed["commissionFileNumberInForm"], "001-09317")
        self.assertIsNone(parsed["issuerCikInForm"], "HTML extraction must not invent an issuer CIK")

    def test_primary_xml_extraction_is_bound_to_exact_sec_filing_document(self) -> None:
        accession = "0000876661-20-000911"
        raw = f"""<SEC-DOCUMENT>{accession}.txt
ACCESSION NUMBER: {accession}
CONFORMED SUBMISSION TYPE: 25-NSE
<DOCUMENT>
<TYPE>25-NSE
<FILENAME>primary_doc.xml
<DESCRIPTION>FORM 25
<TEXT>
<XML><notificationOfRemoval><exchange><cik>876661</cik><entityName>NYSE</entityName></exchange><issuer><cik>1567892</cik><entityName>Mallinckrodt plc</entityName></issuer><descriptionClassSecurity>Ordinary Shares</descriptionClassSecurity><ruleProvision>17 CFR 240.12d2-2(b)</ruleProvision><note>literal &lt;DOCUMENT&gt; and &lt;/DOCUMENT&gt; text</note></notificationOfRemoval></XML>
</TEXT>
</DOCUMENT>
<DOCUMENT>
<TYPE>EX-99.25
<FILENAME>notice.htm
<DESCRIPTION>Delisting notice
<TEXT>
notice words
</TEXT>
</DOCUMENT>
""".encode("latin-1")
        record = {"accession": accession, "form": "25-NSE", "primaryDocument": "xslF25X02/primary_doc.xml",
                  "links": [{"issuerCikCandidate": "1567892", "eventId": "e", "sourceRowHash": "h",
                             "eventDateCandidate": "2020-10-23", "accessionMatchesQueueSource": True}]}
        extracted = extract_record(record, raw, "sec_generated_xsl_path_basename")
        self.assertEqual(extracted["classDescriptionInForm"], "Ordinary Shares")
        self.assertTrue(extracted["formIssuerCikMatchesQueueIssuerContext"])
        self.assertEqual(extracted["queueEventLinks"], [{
            "eventId": "e", "issuerCikCandidate": "1567892", "eventDateCandidate": "2020-10-23",
            "statutoryEffectiveDateCandidate": None, "eventDateOffsetDays": None,
            "sourceRowHash": "h", "accessionMatchesQueueSource": True,
        }])
        self.assertEqual(extracted["sourceTextAnchors"]["classDescriptionInForm"]["status"],
                         "UNIQUE_FIELD_CONTEXT_MATCH")
        self.assertEqual(extracted["sourceTextAnchors"]["classDescriptionInForm"]["value"], "Ordinary Shares")
        self.assertFalse(extracted["sourceTextAnchors"]["classDescriptionInForm"]["humanReviewed"])
        self.assertEqual(extracted["attachments"][0]["type"], "EX-99.25")
        self.assertGreater(extracted["primaryDocumentTextPayloadBytes"], 0)
        self.assertEqual(extracted["attachments"][0]["textPayloadBytes"], len("notice words\n"))
        self.assertEqual(extracted["attachments"][0]["tradingEventTextCandidates"], [])
        self.assertFalse(extracted["shareClassVerified"])
        self.assertFalse(extracted["eventVerified"])
        self.assertFalse(extracted["trainingEligible"])
        self.assertFalse(extracted["terminalSettlementEvidenceVerified"])
        self.assertEqual(extracted["terminalSettlementTextCandidates"][0]["status"], "no_settlement_evidence")
        record["primaryDocument"] = "xslF25X02/other.xml"
        with self.assertRaisesRegex(ValueError, "basename does not match"):
            extract_record(record, raw)

    def test_sgml_inline_delimiter_text_cannot_truncate_payload(self) -> None:
        accession = "0000876661-20-000911"
        raw = f"""<SEC-DOCUMENT>{accession}.txt
<DOCUMENT>
<TYPE>25-NSE
<FILENAME>primary_doc.xml
<TEXT>
before </DOCUMENT> and <DOCUMENT> after
</TEXT>
</DOCUMENT>
""".encode("latin-1")
        record = {"accession": accession, "form": "25-NSE", "primaryDocument": "primary_doc.xml", "links": []}
        extracted = extract_record(record, raw)
        self.assertEqual(extracted["parserKind"], "HTML")
        self.assertIsNone(extracted["classDescriptionInForm"])
        self.assertGreater(extracted["primaryDocumentTextPayloadBytes"], len("before "))

    def test_malformed_document_without_one_delimited_text_payload_is_rejected(self) -> None:
        raw = b"<SEC-DOCUMENT>x\n<DOCUMENT>\n<TYPE>25-NSE\n</DOCUMENT>\n"
        with self.assertRaisesRegex(ValueError, "exactly one line-delimited TEXT payload"):
            extract_record({"accession": "x", "form": "25-NSE", "primaryDocument": "x.xml", "links": []}, raw)

    def test_class_wording_triage_is_conservative(self) -> None:
        self.assertEqual(class_wording_triage("Common Stock"), "COMMON_OR_ORDINARY_WORDING_CANDIDATE")
        self.assertEqual(class_wording_triage("Preferred Stock"), "NON_COMMON_INSTRUMENT_WORDING_CANDIDATE")
        self.assertEqual(class_wording_triage("Common Stock and Preferred Stock Purchase Rights"),
                         "MIXED_COMMON_AND_OTHER_TERMS_REVIEW")
        self.assertEqual(class_wording_triage("Class A"), "OTHER_CLASS_WORDING_REVIEW")
        self.assertEqual(class_wording_triage(None), "MISSING_CLASS_TEXT")


if __name__ == "__main__":
    unittest.main()
