import importlib.util
import unittest
from pathlib import Path


MODULE_PATH = Path(__file__).resolve().parents[1] / "research" / "audit-sec-filing-context-candidates.py"
SPEC = importlib.util.spec_from_file_location("audit_sec_filing_context_candidates", MODULE_PATH)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class SecFilingContextCandidateTests(unittest.TestCase):
    def setUp(self):
        self.example = {
            "tag": "SalesRevenueNet",
            "unit": "USD",
            "periodStart": "2017-03-01",
            "companyFactsPeriodEnd": "2017-06-30",
            "fsdsPeriodEnd": "2017-06-30",
            "companyFactsValue": "5339076",
            "fsdsValue": "3829457.0000",
        }

    def test_confirms_same_filing_alternate_duration_context(self):
        facts = [
            {"tag": "SalesRevenueNet", "unit": "USD", "value": MODULE.Decimal("5339076"), "contextId": "ytd", "start": "2017-03-01", "end": "2017-06-30", "instant": None, "dimensioned": False},
            {"tag": "SalesRevenueNet", "unit": "USD", "value": MODULE.Decimal("3829457"), "contextId": "quarter", "start": "2017-04-01", "end": "2017-06-30", "instant": None, "dimensioned": False},
        ]
        result = MODULE.review_example(self.example, facts)["filingContextReview"]
        self.assertEqual(result["status"], "duration_context_collision_confirmed_in_filing")
        self.assertEqual(result["alternateDurationCandidateMatchCount"], 1)

    def test_nearby_different_date_context_is_not_promoted_to_duration_collision(self):
        example = {**self.example, "tag": "LongTermDebtNoncurrent", "periodStart": None, "companyFactsPeriodEnd": "2019-07-01", "fsdsPeriodEnd": "2019-06-30", "companyFactsValue": "1718000000", "fsdsValue": "90000000"}
        facts = [
            {"tag": "LongTermDebtNoncurrent", "unit": "USD", "value": MODULE.Decimal("1718000000"), "contextId": "source", "start": None, "end": "2019-07-01", "instant": "2019-07-01", "dimensioned": False},
            {"tag": "LongTermDebtNoncurrent", "unit": "USD", "value": MODULE.Decimal("90000000"), "contextId": "nearby", "start": None, "end": "2019-06-30", "instant": "2019-06-30", "dimensioned": False},
        ]
        result = MODULE.review_example(example, facts)["filingContextReview"]
        self.assertEqual(result["status"], "candidate_value_found_in_nearby_different_date_context")
        self.assertEqual(result["nearbyDifferentDateCandidateMatchCount"], 1)
        self.assertEqual(result["nearbyDifferentDateCandidateContexts"][0]["distanceFromFsdsEndDays"], 0)


if __name__ == "__main__":
    unittest.main()
