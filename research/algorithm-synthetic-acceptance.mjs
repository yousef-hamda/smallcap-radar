/** Reproduce integrity improvements with synthetic fixtures only.
 * Run npm run test:engine first to transpile the production helper module.
 * This does not measure stock returns, train weights or certify a backtest.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { WEIGHTS, validateObservation, validateOpportunityDataset } from './opportunity-validation.mjs';
import { opportunityHistoryMetrics, pointInTime } from '../.test-build/research.mjs';
import { refreshSyntheticOpportunityPanelEvidence, syntheticOpportunityPanelEvidence } from '../tests/opportunity-panel-evidence-fixture.mjs';
import { syntheticOpportunityCostPolicy } from '../tests/opportunity-cost-policy-fixture.mjs';
const DAY = 864e5, cutoff = Date.parse('2021-01-01');
const syntheticSourceReview = source => ({ source, researchUse: true, machineLearningTraining: true, license: 'Synthetic fixture only', evidence: 'Synthetic fixture source rights', licenseEvidence: { url: 'https://example.test/licenses/synthetic', snapshotRef: 'test-fixtures/synthetic-terms.txt', snapshotSha256: '20be0914c5832b7ed77326b61a4056a390db3fd2f4152ff97876b72d9e847ac0', capturedAt: '2020-01-01' }, review: { status: 'approved', reviewer: 'Synthetic test reviewer', reviewedAt: '2020-01-01', scope: 'Synthetic fixture machine-learning test', evidence: 'Synthetic source review record' } });
function observation() {
  const bars = Array.from({ length: 184 }, (_, i) => new Date(Date.parse('2020-01-02') + i * DAY)).filter(d => ![0, 6].includes(d.getUTCDay())).map(d => ({ at: d.toISOString().slice(0, 10), close: 10, dividend: 0 }));
  const costPolicy = syntheticOpportunityCostPolicy(100, '2020-01-01');
  const benchmarkCostPolicy = syntheticOpportunityCostPolicy(10, '2020-01-01');
  const sourceReviews = [...new Set(['synthetic', 'Synthetic prices', 'Synthetic fixture', ...costPolicy.components.map(component=>component.sourceEvidenceRef.source), ...benchmarkCostPolicy.components.map(component=>component.sourceEvidenceRef.source)])].map(syntheticSourceReview);
  const asOf = '2020-01-01', symbol = 'SYNTHETIC', securityId = 'SYNTHETIC-SECURITY';
  const panelEvidence = syntheticOpportunityPanelEvidence({securityId,symbol,asOf,entryAt:'2020-01-02',observedUntil:'2020-07-03'});
  return { symbol, issuerId: 'synthetic-issuer', asOf, dataRights: { researchUse: true, license: 'Synthetic fixture only', evidence: 'Test fixture rights declaration', review: { status: 'approved', reviewer: 'Synthetic test reviewer', reviewedAt: '2020-01-01', scope: 'Synthetic fixture only', evidence: 'Synthetic test record' }, sourceReviews:[...sourceReviews,...panelEvidence.coverage.attestations.map(attestation=>syntheticSourceReview(attestation.source)),syntheticSourceReview(panelEvidence.membershipEvidence.source)] }, factors: Object.fromEntries(Object.keys(WEIGHTS).map(id => [id, { score: 5, sources: [{ id: 'synthetic', availableAt: '2019-12-01', periodEnd: '2019-09-30' }] }])), coverage: panelEvidence.coverage, securityMaster: { securityId, issuerId: 'synthetic-issuer', issuerMappingEvidence: { source: 'Synthetic fixture', availableAt: '2019-12-31', recordSha256: 'a'.repeat(64) }, membershipEvidence:panelEvidence.membershipEvidence, listedAtAsOf: true, securityType: 'us-common-equity', statusAtOutcome: 'listed' }, prices: { source: 'Synthetic prices', adjustment: 'split-adjusted-entry-share-equivalent-close-separate-cash-dividends', dividendBasis: 'ex-date-cash-per-entry-share-equivalent', shareBasis: 'entry-share-equivalent', currency: 'USD', entry: { at: '2020-01-02', price: 10 }, bars, observedUntil: '2020-07-03' }, costs: { roundTripBps: 100, policy: costPolicy }, benchmark: { source: 'synthetic', currency: 'USD', entryAt: '2020-01-02', exitAt: '2020-07-03', availableAt: '2020-07-03', totalReturn: .05, roundTripBps: 10, sourceValues:{roundTripBps:10,costPolicy:benchmarkCostPolicy} } };
}
export function syntheticAcceptance() {
  const valid = validateObservation(observation(), cutoff);
  assert.equal(valid.valid, true); assert.equal(valid.censored, false);
  const malformed = observation(); malformed.prices.entry.at = 'invalid-date';
  const invalidEntry = validateObservation(malformed, cutoff); assert.equal(invalidEntry.valid, false);
  const dead = observation(); dead.prices.delisting = { at: '2020-03-01', proceedsPerEntryShare: 0 }; dead.securityMaster.statusAtOutcome = 'bankrupt'; dead.benchmark.exitAt = '2020-03-01'; dead.benchmark.availableAt = '2020-07-03'; dead.prices.bars.find(b => b.at === '2020-04-01').dividend = 100;
  const postDelisting = validateObservation(dead, cutoff); assert.equal(postDelisting.valid, false); assert(postDelisting.errors.some(e => e.includes('terminal delisting')));
  const takeover = observation(); takeover.prices.bars = takeover.prices.bars.filter(b => b.at < '2020-03-01'); takeover.prices.delisting = { at: '2020-03-01', proceedsPerEntryShare: 20, payoffEvidence: { source: 'Synthetic terminal record', evidenceRef: 'fixture://takeover', availableAt: '2020-03-01', recordSha256: 'b'.repeat(64), currency: 'USD', proceedsPerEntryShare: 20, shareBasis: 'entry-share-equivalent', settlementStatus: 'settled' } }; takeover.prices.observedUntil = takeover.benchmark.exitAt = takeover.benchmark.availableAt = '2020-03-01'; takeover.securityMaster.statusAtOutcome = 'acquired'; takeover.costs.roundTripBps = 1; takeover.costs.policy = syntheticOpportunityCostPolicy(1,'2020-01-01');
  refreshSyntheticOpportunityPanelEvidence(takeover);
  takeover.dataRights.sourceReviews.push(syntheticSourceReview('Synthetic terminal record'));
  const positivePayoff = validateObservation(takeover, cutoff); assert.equal(positivePayoff.valid, true); assert.equal(positivePayoff.totalReturn, .9999); assert.equal(positivePayoff.majorUpside, true);
  const bars = Array.from({ length: 540 }, (_, i) => ({ date: new Date(Date.parse('2019-01-01') + i * DAY).toISOString().slice(0, 10), close: i < 366 ? 10 : 1000, low: i < 366 ? 9 : 900 })).filter(b => ![0, 6].includes(new Date(b.date).getUTCDay()));
  const historyWithFuture = opportunityHistoryMetrics(bars, '2020-01-02T00:00:00Z'), historyWithoutFuture = opportunityHistoryMetrics(bars.filter(b => b.date < '2020-01-02'), '2020-01-02T00:00:00Z');
  assert.deepEqual(historyWithFuture, historyWithoutFuture); assert.equal(historyWithFuture.return12m, 0);
  const invalidPeriods = pointInTime([{ periodEnd: '2099-01-01', availableAt: '2019-01-01' }, { periodEnd: 'invalid-date', availableAt: '2019-01-01' }], '2020-01-01'); assert.deepEqual(invalidPeriods, []);
  const historical = validateOpportunityDataset([], { cutoff }); assert.equal(historical.status, 'BLOCKED'); assert.equal(historical.probability, null);
  return { scope: 'Synthetic protocol defects only. No investment-performance evidence.', status: 'PASS', weights: WEIGHTS, historicalStatus: historical.status, probability: historical.probability, validControl: valid, invalidEntry, postDelisting, positivePayoff, historyWithFuture, historyWithoutFuture, invalidPeriods };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const report = syntheticAcceptance();
  const beforePath = process.argv[2];
  if (beforePath) {
    const before = JSON.parse(fs.readFileSync(beforePath, 'utf8'));
    report.observedBeforeAfter = { invalidEntryPreviouslyAccepted: before.invalidEntry.valid, invalidEntryNowAccepted: report.invalidEntry.valid, postDelistingPreviouslyTotalReturn: before.postDelisting.totalReturn, postDelistingNowAccepted: report.postDelisting.valid, takeoverPreviouslyMajorUpside: before.positivePayoff.majorUpside, takeoverNowMajorUpside: report.positivePayoff.majorUpside, leakedTrailingReturnBefore: before.historyWithFuture.return12m, trailingReturnAfter: report.historyWithFuture.return12m, invalidPeriodsBefore: before.invalidPeriods.length, invalidPeriodsAfter: report.invalidPeriods.length };
  }
  console.log(JSON.stringify(report, null, 2));
}
