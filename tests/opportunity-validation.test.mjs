import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { WEIGHTS, PROTOCOL, validateObservation, validateOpportunityDataset } from '../research/opportunity-validation.mjs';
import {sha256EvidenceRecord} from '../research/opportunity-panel-evidence.mjs';
import {PANEL_EVIDENCE_SOURCES, refreshSyntheticOpportunityPanelEvidence, syntheticOpportunityPanelEvidence} from './opportunity-panel-evidence-fixture.mjs';
import {syntheticOpportunityCostPolicy} from './opportunity-cost-policy-fixture.mjs';
const DAY = 864e5, cutoff = Date.parse('2025-01-01');
const iso = at => new Date(at).toISOString().slice(0, 10);
let securitySequence = 0;
function row(asOf = '2020-01-01') {
  let entryAt = Date.parse(asOf) + DAY;
  while ([0, 6].includes(new Date(entryAt).getUTCDay())) entryAt += DAY;
  const target = entryAt + PROTOCOL.horizonDays * DAY;
  let exitAt = target;
  while ([0, 6].includes(new Date(exitAt).getUTCDay())) exitAt += DAY;
  const bars = [];
  for (let at = entryAt; at <= exitAt; at += DAY) if (![0, 6].includes(new Date(at).getUTCDay())) bars.push({ at: iso(at), close: iso(at) === '2020-04-01' ? 15 : at < Date.parse('2020-04-01') ? 10 : 12, dividend: iso(at) === '2020-04-01' ? 1 : 0 });
  const securityId = `SECURITY-${securitySequence++}`;
  const panelEvidence = syntheticOpportunityPanelEvidence({securityId, symbol: 'FIXTURE', asOf, entryAt: iso(entryAt), observedUntil: iso(exitAt)});
  const costEvidenceAt = iso(entryAt - DAY);
  const costPolicy = syntheticOpportunityCostPolicy(100, costEvidenceAt);
  const benchmarkCostPolicy = syntheticOpportunityCostPolicy(5, costEvidenceAt);
  const sourceReviews = [...new Set(['SYNTHETIC', 'Synthetic prices', 'SYNTHETIC benchmark', 'Synthetic fixture', panelEvidence.membershipEvidence.source,
    ...costPolicy.components.map(component=>component.sourceEvidenceRef.source), ...benchmarkCostPolicy.components.map(component=>component.sourceEvidenceRef.source),
    ...Object.values(PANEL_EVIDENCE_SOURCES)])].map(source => ({ source, researchUse: true, machineLearningTraining: true, license: 'Synthetic fixture only', evidence: 'Synthetic source-rights fixture', licenseEvidence: { url: 'https://example.test/licenses/synthetic', snapshotRef: 'test-fixtures/synthetic-terms.txt', snapshotSha256: '20be0914c5832b7ed77326b61a4056a390db3fd2f4152ff97876b72d9e847ac0', capturedAt: '2020-01-01' }, review: { status: 'approved', reviewer: 'Synthetic test reviewer', reviewedAt: '2020-01-01', scope: 'Synthetic fixture machine-learning test', evidence: 'Synthetic source review record' } }));
  return { symbol: 'FIXTURE', issuerId: 'CIK-1', asOf, dataRights: { researchUse: true, license: 'Synthetic fixture only', evidence: 'Test fixture rights declaration', review: { status: 'approved', reviewer: 'Synthetic test reviewer', reviewedAt: '2020-01-01', scope: 'Synthetic fixture only', evidence: 'Synthetic test record' }, sourceReviews }, factors: Object.fromEntries(Object.keys(WEIGHTS).map(id => [id, { score: 5, sources: [{ id: 'SYNTHETIC', availableAt: '2019-12-01', periodEnd: '2019-09-30' }] }])), coverage: panelEvidence.coverage, securityMaster: { securityId, issuerId: 'CIK-1', issuerMappingEvidence: { source: 'Synthetic fixture', availableAt: '2019-12-31', recordSha256: 'a'.repeat(64) }, membershipEvidence: panelEvidence.membershipEvidence, listedAtAsOf: true, securityType: 'us-common-equity', statusAtOutcome: 'listed' }, prices: { source: 'Synthetic prices', adjustment: 'split-adjusted-entry-share-equivalent-close-separate-cash-dividends', dividendBasis: 'ex-date-cash-per-entry-share-equivalent', shareBasis: 'entry-share-equivalent', currency: 'USD', entry: { at: iso(entryAt), price: 10 }, bars, observedUntil: iso(exitAt) }, costs: { roundTripBps: 100, policy: costPolicy }, benchmark: { source: 'SYNTHETIC benchmark', currency: 'USD', entryAt: iso(entryAt), exitAt: iso(exitAt), availableAt: iso(exitAt), totalReturn: .05, roundTripBps: 5, sourceValues: {roundTripBps:5,costPolicy:benchmarkCostPolicy} } };
}
function terminalRow(proceeds = 0) {
  const r = row(); r.prices.bars = r.prices.bars.filter(bar => bar.at < '2020-03-01');
  r.prices.delisting = { at: '2020-03-01', proceedsPerEntryShare: proceeds, payoffEvidence: { source: 'Synthetic terminal record', evidenceRef: 'fixture://terminal', availableAt: '2020-03-01', recordSha256: 'b'.repeat(64), currency: 'USD', proceedsPerEntryShare: proceeds, shareBasis: 'entry-share-equivalent', settlementStatus: proceeds > 0 ? 'settled' : 'resolved_worthless' } }; r.prices.observedUntil = '2020-03-01'; r.securityMaster.statusAtOutcome = proceeds > 0 ? 'acquired' : 'bankrupt';
  r.coverage = syntheticOpportunityPanelEvidence({securityId:r.securityMaster.securityId,symbol:r.symbol,asOf:r.asOf,entryAt:r.prices.entry.at,observedUntil:r.prices.observedUntil}).coverage;
  r.dataRights.sourceReviews.push({ source: 'Synthetic terminal record', researchUse: true, machineLearningTraining: true, license: 'Synthetic fixture only', evidence: 'Synthetic terminal source rights fixture', licenseEvidence: { url: 'https://example.test/licenses/synthetic', snapshotRef: 'test-fixtures/synthetic-terms.txt', snapshotSha256: '20be0914c5832b7ed77326b61a4056a390db3fd2f4152ff97876b72d9e847ac0', capturedAt: '2020-01-01' }, review: { status: 'approved', reviewer: 'Synthetic test reviewer', reviewedAt: '2020-01-01', scope: 'Synthetic fixture machine-learning test', evidence: 'Synthetic source review record' } });
  r.benchmark.exitAt = r.benchmark.availableAt = '2020-03-01'; return r;
}
const setScore = (r, score) => { for (const f of Object.values(r.factors)) f.score = score; return r; };

test('fixed-weight validation includes dividends, costs, executable entries and complete horizon sessions', () => {
  const r = validateObservation(row(), cutoff);
  assert.equal(r.valid, true); assert.equal(r.censored, false); assert.equal(r.score, 50); assert.equal(r.majorUpside, false); assert.equal(r.reachedMajorUpside, true);
  assert(Math.abs(r.totalReturn - .29) < 1e-10); assert(Math.abs(r.maxDrawdown + 3 / 16) < 1e-10);
  assert.equal(r.end, Date.parse('2020-07-03')); assert.equal(r.exitAt, Date.parse('2020-07-03'));
  assert.equal(validateObservation(row(), Date.parse('2020-06-01')).valid, false);
  assert.deepEqual(WEIGHTS, { valuation: 25, catalysts: 20, financialStrength: 15, earningsQuality: 12, competitivePosition: 10, downsideRisk: 10, management: 5, technicalTiming: 3 });
});

test('execution costs require the locked positive component policy and dated evidence references', () => {
  const invalidRows = [
    candidate => { delete candidate.costs.policy; },
    candidate => { candidate.costs.roundTripBps = 0; candidate.costs.policy.roundTripBps = 0; },
    candidate => { candidate.costs.policy.version = 'unversioned'; },
    candidate => { candidate.costs.policy.components[0].roundTripBps = 0; },
    candidate => { candidate.costs.policy.components[0].roundTripBps += 1; },
    candidate => { delete candidate.costs.policy.components[0].sourceEvidenceRef.recordSha256; },
    candidate => { candidate.costs.policy.components[0].sourceEvidenceRef.availableAt = '2020-01-03'; },
    candidate => { candidate.benchmark.sourceValues.roundTripBps = 0; candidate.benchmark.roundTripBps = 0; },
    candidate => { candidate.benchmark.sourceValues.costPolicy.roundTripBps = 7; },
  ];
  for (const change of invalidRows) {
    const candidate = row();
    change(candidate);
    const result = validateObservation(candidate, cutoff);
    assert.equal(result.valid, false);
    assert(result.errors.some(error => /Execution cost policy|execution costs|cost policy|round-trip execution cost|Benchmark sourceValues round-trip cost/.test(error)), JSON.stringify(result.errors));
  }
});

test('buyer entering at the open does not receive a dividend with that same ex-date', () => {
  const r = row();
  r.prices.bars.find(bar => bar.at === r.prices.entry.at).dividend = 10;
  const result = validateObservation(r, cutoff);
  assert.equal(result.valid, true);
  assert(Math.abs(result.totalReturn - .29) < 1e-12);
  assert.equal(result.majorUpside, false);
});

test('opportunity panel admission requires declared rights and a dated scoped review record', () => {
  for (const change of [candidate => { delete candidate.dataRights; }, candidate => { candidate.dataRights.researchUse = false; }, candidate => { candidate.dataRights.license = ''; }, candidate => { delete candidate.dataRights.evidence; }, candidate => { delete candidate.dataRights.review; }, candidate => { candidate.dataRights.review.reviewedAt = '2020-01-32'; }]) {
    const candidate = row(); change(candidate);
    const checked = validateObservation(candidate, cutoff);
    assert.equal(checked.valid, false);
    assert(checked.errors.some(error => error.includes('Research-use rights require an approved, dated review')));
    const report = validateOpportunityDataset([candidate], {cutoff});
    assert.equal(report.status, 'BLOCKED');
    assert.equal(report.counts.accepted, 0);
    assert(report.blockers.some(blocker => blocker.startsWith('Invalid or duplicate observations:')));
  }
});

test('every model input source needs exactly one scoped machine-learning rights review', () => {
  const missing = row(); missing.dataRights.sourceReviews = missing.dataRights.sourceReviews.filter(review => review.source !== 'Synthetic prices');
  const noMlPermission = row(); noMlPermission.dataRights.sourceReviews.find(review => review.source === 'SYNTHETIC').machineLearningTraining = false;
  const noPinnedTerms = row(); delete noPinnedTerms.dataRights.sourceReviews[0].licenseEvidence;
  const changedTermsPage = row(); changedTermsPage.dataRights.sourceReviews[0].licenseEvidence.url = 'http://example.test/licenses/synthetic';
  const futureTermsCapture = row(); futureTermsCapture.dataRights.sourceReviews[0].licenseEvidence.capturedAt = '2020-01-02';
  const unlinkedReview = row(); unlinkedReview.dataRights.sourceReviews.push({ source: 'unlinked source', researchUse: true, machineLearningTraining: true, license: 'Synthetic', evidence: 'Fixture', review: { status: 'approved', reviewer: 'Reviewer', reviewedAt: '2020-01-01', scope: 'Fixture', evidence: 'Fixture' } });
  for (const candidate of [missing, noMlPermission, noPinnedTerms, changedTermsPage, futureTermsCapture, unlinkedReview]) {
    const checked = validateObservation(candidate, cutoff);
    assert.equal(checked.valid, false);
    assert(checked.errors.some(error => error.includes('machine-learning') || error.includes('not linked to an input source')));
  }
  assert(validateObservation(noPinnedTerms, cutoff).errors.some(error => error.includes('pinned terms snapshot')));
  assert(validateObservation(changedTermsPage, cutoff).errors.some(error => error.includes('pinned terms snapshot')));
  assert(validateObservation(futureTermsCapture, cutoff).errors.some(error => error.includes('pinned terms snapshot')));
});

test('future evidence, incompatible currency, share basis and non-common securities cannot validate opportunity claims', () => {
  for (const change of [r => r.factors.valuation.sources[0].availableAt = '2020-02-01', r => r.factors.valuation.sources[0].periodEnd = '2020-02-01', r => r.coverage.delistedIncluded = false, r => r.prices.entry.at = '2019-12-31', r => r.prices.currency = 'EUR', r => r.securityMaster.securityType = 'preferred-equity', r => r.securityMaster.issuerId = 'CIK-WRONG', r => r.securityMaster.issuerMappingEvidence.availableAt = '2020-01-02', r => delete r.securityMaster.issuerMappingEvidence.recordSha256, r => delete r.prices.dividendBasis, r => { r.prices.shareBasis = 'current-share'; }, r => { r.prices.adjustment = 'close'; }, r => delete r.costs]) {
    const r = row(); change(r); assert.equal(validateObservation(r, cutoff).valid, false);
  }
  const report = validateOpportunityDataset([row(), row()], { cutoff });
  assert.equal(report.status, 'BLOCKED'); assert.equal(report.counts.rejected, 1); assert.equal(report.probability, null);
});

test('explicit zero-credit missing factors stay in the historical cohort and retain coverage state', () => {
  const sparse = row();
  sparse.symbol = 'SPARSE'; sparse.issuerId = 'CIK-SPARSE'; sparse.securityMaster.issuerId = sparse.issuerId; refreshSyntheticOpportunityPanelEvidence(sparse);
  for (const factor of Object.values(sparse.factors)) factor.score = 10;
  sparse.factors.catalysts = { score: 0, sources: [], coverageState: 'missing' };
  for (const bar of sparse.prices.bars) { bar.close = 20; bar.dividend = 0; }
  const complete = row(); complete.symbol = 'COMPLETE'; complete.issuerId = 'CIK-COMPLETE'; complete.securityMaster.issuerId = complete.issuerId; refreshSyntheticOpportunityPanelEvidence(complete);
  for (const bar of complete.prices.bars) { bar.close = 10; bar.dividend = 0; }
  const observed = validateObservation(sparse, cutoff);
  assert.equal(observed.valid, true, JSON.stringify(observed.errors));
  assert.equal(observed.score, 80);
  assert.equal(observed.factorCoverage.catalysts, 'missing');
  assert.equal(observed.factorCoverage.valuation, 'sourced');
  const report = validateOpportunityDataset([complete, sparse], { cutoff });
  assert.equal(report.counts.accepted, 2);
  assert.equal(report.counts.rejected, 0);
  assert.equal(report.metrics.all.missingFactorGrades, 1);
  assert.equal(report.metrics.all.rowsWithMissingFactors, 1);
  assert.equal(report.metrics.all.topDecile.rows, 1);
  assert.equal(report.metrics.all.topDecile.majorUpsideRate, 1);
  assert.equal(report.status, 'BLOCKED');
  assert.equal(report.probability, null);
});

test('missing coverage cannot justify positive credit or silently bypass source lineage', () => {
  const changes = [
    factor => { factor.score = 1; factor.sources = []; factor.coverageState = 'missing'; },
    factor => { factor.score = 0; factor.sources = []; },
    factor => { factor.score = 0; factor.sources = []; factor.coverageState = 'sourced'; },
    factor => { factor.score = 0; factor.coverageState = 'missing'; },
    factor => { factor.score = 1; factor.sources[0].availableAt = '2020-02-01'; },
  ];
  for (const change of changes) {
    const candidate = row(); change(candidate.factors.catalysts);
    assert.equal(validateObservation(candidate, cutoff).valid, false);
  }
  const sourcedZero = row(); sourcedZero.factors.catalysts.score = 0;
  sourcedZero.factors.catalysts.coverageState = 'sourced';
  const result = validateObservation(sourcedZero, cutoff);
  assert.equal(result.valid, true);
  assert.equal(result.factorCoverage.catalysts, 'sourced');
});

test('historical membership booleans cannot replace exact hashed share-class evidence', () => {
  const noRecord = row();
  delete noRecord.securityMaster.membershipEvidence;
  assert.equal(validateObservation(noRecord, cutoff).valid, false);

  const noAttestations = row();
  noAttestations.coverage.attestations = undefined;
  assert.equal(validateObservation(noAttestations, cutoff).valid, false);

  const badHash = row();
  badHash.securityMaster.membershipEvidence.recordSha256 = '0'.repeat(64);
  assert.equal(validateObservation(badHash, cutoff).valid, false);

  const wrongClass = row();
  wrongClass.securityMaster.membershipEvidence.record.shareClassId = 'OTHER-CLASS';
  wrongClass.securityMaster.membershipEvidence.recordSha256 = sha256EvidenceRecord(wrongClass.securityMaster.membershipEvidence.record);
  assert.equal(validateObservation(wrongClass, cutoff).valid, false);

  const futureRecord = row();
  futureRecord.securityMaster.membershipEvidence.availableAt = '2020-01-02';
  assert.equal(validateObservation(futureRecord, cutoff).valid, false);

  const duplicateScope = row();
  duplicateScope.coverage.attestations.push({...duplicateScope.coverage.attestations[1]});
  assert.equal(validateObservation(duplicateScope, cutoff).valid, false);

  const unboundArtifact = row();
  unboundArtifact.coverage.attestations[0].sourceArtifactSha256 = 'f'.repeat(64);
  assert.equal(validateObservation(unboundArtifact, cutoff).valid, false);
});

test('terminal payoffs measure both bankruptcy losses and successful takeovers', () => {
  const failure = validateObservation(terminalRow(), cutoff);
  assert.equal(failure.valid, true); assert.equal(failure.censored, false); assert.equal(failure.totalReturn, -1.01); assert.equal(failure.maxDrawdown, -1); assert.equal(failure.majorUpside, false);
  const success = validateObservation(terminalRow(20), cutoff);
  assert.equal(success.valid, true); assert.equal(success.censored, false); assert.equal(success.totalReturn, .99); assert.equal(success.maxReturn, .99); assert.equal(success.majorUpside, true);
  assert.equal(success.exitAt, Date.parse('2020-03-01'));
});

test('terminal shareholder payoffs require final dated evidence, matching currency, and a record hash', () => {
  for (const change of [r => delete r.prices.delisting.payoffEvidence, r => { r.prices.delisting.payoffEvidence.availableAt = '2025-01-02'; }, r => { r.prices.delisting.payoffEvidence.currency = 'EUR'; }, r => { r.prices.delisting.payoffEvidence.recordSha256 = 'bad'; }, r => { r.prices.delisting.payoffEvidence.settlementStatus = 'pending'; }, r => { r.prices.delisting.payoffEvidence.proceedsPerEntryShare = 19; }, r => { r.prices.delisting.payoffEvidence.settlementStatus = 'resolved_worthless'; r.prices.delisting.proceedsPerEntryShare = 10; }, r => { r.prices.delisting.payoffEvidence.shareBasis = 'current-share'; }]) {
    const candidate = terminalRow(10); change(candidate);
    assert.equal(validateObservation(candidate, cutoff).valid, false);
  }
});

test('post-delisting bars and dividends cannot revive terminal losses', () => {
  const r = terminalRow(); r.prices.bars.push({ at: '2020-04-01', close: 100, dividend: 100 }); r.prices.observedUntil = '2020-04-01';
  const result = validateObservation(r, cutoff); assert.equal(result.valid, false); assert(result.errors.some(e => e.includes('terminal delisting')));
});

test('invalid or impossible dates and weekend entries are rejected instead of NaN bypasses', () => {
  for (const change of [r => r.prices.entry.at = 'invalid-date', r => r.prices.entry.at = '2020-02-30', r => r.prices.entry.at = '2020-01-04', r => r.prices.entry.at = '2020-01-20', r => r.asOf = '2020-02-30', r => r.prices.bars[0].at = '2020-02-30', r => r.factors.valuation.sources[0].availableAt = '2019-11-31', r => r.prices.observedUntil = 'invalid', r => r.costs.roundTripBps = Infinity]) {
    const r = row(); change(r); assert.equal(validateObservation(r, cutoff).valid, false);
  }
  assert.equal(validateObservation(null, cutoff).valid, false);
});

test('observed-through identity must cover all prices and terminal proceeds', () => {
  const r = terminalRow(); r.prices.observedUntil = '2020-01-02'; assert.equal(validateObservation(r, cutoff).valid, false);
  const early = row(); early.prices.observedUntil = '2020-04-01'; assert.equal(validateObservation(early, cutoff).valid, false);
  const future = row(); future.prices.observedUntil = '2026-01-01'; assert.equal(validateObservation(future, cutoff).valid, false);
});

test('declared coverage cannot replace missing price sessions or a completed horizon', () => {
  const sparse = row(); sparse.prices.bars = [sparse.prices.bars[0], sparse.prices.bars.at(-1)];
  assert.equal(validateObservation(sparse, cutoff).censored, true);
  const incomplete = row(); incomplete.prices.bars = incomplete.prices.bars.filter(b => b.at < '2020-07-03'); incomplete.prices.observedUntil = incomplete.prices.bars.at(-1).at;
  const result = validateObservation(incomplete, cutoff); assert.equal(result.valid, true); assert.equal(result.censored, true);
  const payoff = terminalRow(); payoff.prices.delisting.at = '2019-12-31'; assert.equal(validateObservation(payoff, cutoff).valid, false);
});

test('benchmark returns require matching entry/exit and real observed availability', () => {
  for (const change of [r => delete r.benchmark.entryAt, r => delete r.benchmark.exitAt, r => delete r.benchmark.availableAt, r => delete r.benchmark.roundTripBps, r => r.benchmark.entryAt = '2020-01-03', r => r.benchmark.exitAt = '2020-07-02', r => r.benchmark.availableAt = '2020-01-01', r => r.benchmark.availableAt = '2026-01-01', r => r.benchmark.totalReturn = -2]) {
    const r = row(); change(r); assert.equal(validateObservation(r, cutoff).valid, false);
  }
  assert.equal(validateObservation(row(), cutoff).valid, true);
});

test('six-month window starts at executable entry and exits on first nearby completed session', () => {
  const r = row('2020-01-02'); // Entry Friday Jan 3; target Saturday July 4, exit Monday July 6.
  const result = validateObservation(r, cutoff);
  assert.equal(result.valid, true); assert.equal(result.censored, false); assert.equal(result.end, Date.parse('2020-07-04')); assert.equal(result.exitAt, Date.parse('2020-07-06'));
  r.prices.bars = r.prices.bars.filter(b => b.at < '2020-07-04');
  r.prices.bars.push({ at: '2020-07-20', close: 12, dividend: 0 }); r.prices.observedUntil = '2020-07-20'; r.benchmark.exitAt = '2020-07-04'; r.benchmark.availableAt = '2020-07-20';
  refreshSyntheticOpportunityPanelEvidence(r);
  const late = validateObservation(r, cutoff); assert.equal(late.valid, true); assert.equal(late.censored, true);
});

test('top decile is selected within every signal date and survives input permutations', () => {
  const rows = [];
  for (const [date, base] of [['2020-01-01', 8], ['2021-01-01', 2]]) for (let i = 0; i < 10; i++) {
    const r = setScore(row(date), base + i / 10); r.symbol = `${date.slice(0, 4)}-${i}`; r.issuerId = r.symbol; r.securityMaster.issuerId = r.issuerId; refreshSyntheticOpportunityPanelEvidence(r);
    for (const b of r.prices.bars) { b.close = date === '2021-01-01' && i === 9 ? 20 : 10; b.dividend = 0; }
    rows.push(r);
  }
  const report = validateOpportunityDataset(rows, { cutoff });
  assert.equal(report.counts.accepted, 20); assert.equal(report.metrics.all.signalDates, 2); assert.equal(report.metrics.all.topDecile.rows, 2); assert.equal(report.metrics.all.topDecile.majorUpsideRate, .5); assert.equal(report.metrics.all.topDecile.reachedMajorUpsideRate, .5);
  assert.deepEqual(report.metrics, validateOpportunityDataset([...rows].reverse(), { cutoff }).metrics);
});

test('research symbol ties use the same BINARY ordering as saved production ranks', () => {
  const upper = row(), lower = row(); upper.symbol = 'Z'; lower.symbol = 'a'; lower.issuerId = 'CIK-2'; lower.securityMaster.issuerId = lower.issuerId; refreshSyntheticOpportunityPanelEvidence(upper); refreshSyntheticOpportunityPanelEvidence(lower);
  for (const b of upper.prices.bars) { b.close = 10; b.dividend = 0; }
  for (const b of lower.prices.bars) { b.close = 20; b.dividend = 0; }
  const report = validateOpportunityDataset([lower, upper], { cutoff });
  assert.equal(report.counts.accepted, 2); assert.equal(report.metrics.all.topDecile.rows, 1); assert.equal(report.metrics.all.topDecile.majorUpsideRate, 0);
});

test('chronological purging uses actual exit rather than the shorter signal horizon', () => {
  const issuer = Array.from({ length: 100 }, (_, i) => `issuer-${i}`).find(id => parseInt(createHash('sha256').update(id).digest('hex').slice(0, 8), 16) % 100 >= 20);
  const rows = ['2020-01-01', '2020-01-02', '2020-02-01', '2020-07-03', '2021-01-01'].map((date, i) => { const r = row(date); r.symbol = `P${i}`; r.issuerId = issuer; r.securityMaster.issuerId = issuer; refreshSyntheticOpportunityPanelEvidence(r); return r; });
  const report = validateOpportunityDataset(rows, { cutoff });
  assert.equal(report.counts.accepted, 5); assert.equal(report.metrics.train.rows, 0); assert.equal(report.counts.purged, 4);
});

test('chronological purging uses source observed-through time when outcome data arrive after exit', () => {
  const issuer = Array.from({ length: 100 }, (_, i) => `issuer-${i}`).find(id => parseInt(createHash('sha256').update(id).digest('hex').slice(0, 8), 16) % 100 >= 20);
  const dates = ['2020-01-01', '2020-01-02', '2020-02-01', '2020-08-01', '2021-01-01'];
  const rows = dates.map((date, i) => { const r = row(date); r.symbol = `D${i}`; r.issuerId = issuer; r.securityMaster.issuerId = issuer; refreshSyntheticOpportunityPanelEvidence(r); return r; });
  // The first row's economic exit is before the validation boundary, but the
  // source does not finish reporting the outcome until after that boundary.
  rows[0].prices.bars.push({ at: '2020-08-10', close: 10, dividend: 0 });
  rows[0].prices.observedUntil = '2020-08-10';
  refreshSyntheticOpportunityPanelEvidence(rows[0]);
  const report = validateOpportunityDataset(rows, { cutoff });
  assert.equal(report.counts.accepted, 5);
  assert.equal(report.metrics.train.rows, 1);
  assert.equal(report.counts.purged, 3);
});

test('chronological purging includes benchmark availability after the price outcome is complete', () => {
  const issuer = Array.from({ length: 100 }, (_, i) => `issuer-${i}`).find(id => parseInt(createHash('sha256').update(id).digest('hex').slice(0, 8), 16) % 100 >= 20);
  const dates = ['2020-01-01', '2020-01-02', '2020-02-01', '2020-08-01', '2021-01-01'];
  const rows = dates.map((date, i) => { const r = row(date); r.symbol = `B${i}`; r.issuerId = issuer; r.securityMaster.issuerId = issuer; refreshSyntheticOpportunityPanelEvidence(r); return r; });
  rows[0].benchmark.availableAt = '2020-08-10';
  refreshSyntheticOpportunityPanelEvidence(rows[0]);
  const first = validateObservation(rows[0], cutoff);
  assert.equal(first.valid, true);
  assert.equal(first.outcomeObservedAt, Date.parse('2020-08-10'));
  const report = validateOpportunityDataset(rows, { cutoff });
  assert.equal(report.counts.accepted, 5);
  assert.equal(report.metrics.train.rows, 1);
  assert.equal(report.counts.purged, 3);
});

test('the Opportunity minimum history gate measures exact calendar-month span', () => {
  const bucket = id => parseInt(createHash('sha256').update(id).digest('hex').slice(0, 8), 16) % 100;
  let holdoutIssuer, developmentIssuers = [];
  for (let index = 0; !holdoutIssuer || developmentIssuers.length < 4; index += 1) {
    const id = `history-issuer-${index}`;
    if (bucket(id) < PROTOCOL.issuerHoldoutPct && !holdoutIssuer) holdoutIssuer = id;
    else if (bucket(id) >= PROTOCOL.issuerHoldoutPct && developmentIssuers.length < 4) developmentIssuers.push(id);
  }
  const makePanel = lastDate => {
    const dates = ['2010-01-01', '2011-01-01', '2012-01-01', '2013-01-01', lastDate];
    return dates.map((date, index) => {
      const issuerId = index === 0 ? holdoutIssuer : developmentIssuers[index - 1];
      const observation = row(date);
      observation.symbol = `HISTORY${index}`;
      observation.issuerId = issuerId;
      observation.securityMaster.issuerId = issuerId;
      observation.factors = Object.fromEntries(Object.entries(observation.factors).map(([factor, value]) => [factor, {
        ...value,
        sources: value.sources.map(source => ({...source, availableAt: iso(Date.parse(date) - DAY), periodEnd: iso(Date.parse(date) - DAY)})),
      }]));
      observation.securityMaster.issuerMappingEvidence.availableAt = iso(Date.parse(date) - DAY);
      refreshSyntheticOpportunityPanelEvidence(observation);
      return observation;
    });
  };
  const exact = validateOpportunityDataset(makePanel('2015-01-01'), { cutoff });
  assert.equal(exact.counts.accepted, 5);
  assert.equal(exact.blockers.some(reason => reason.includes('Insufficient historical coverage')), false);
  const short = validateOpportunityDataset(makePanel('2014-12-01'), { cutoff });
  assert.equal(short.blockers.some(reason => reason.includes('Insufficient historical coverage in months: 59.0')), true);
});

test('equivalent timestamp encodings cannot bypass duplicate detection', () => {
  const first = row(), second = row(); second.asOf = second.coverage.membershipAsOf = '2020-01-01T00:00:00.000Z';
  const report = validateOpportunityDataset([first, second], { cutoff }); assert.equal(report.counts.rejected, 1);
});

test('permanent security identity catches ticker aliases for the same historical observation', () => {
  const original = row();
  const alias = row(); alias.symbol = 'OLD-TICKER';
  alias.securityMaster.securityId = original.securityMaster.securityId;
  refreshSyntheticOpportunityPanelEvidence(alias);
  const report = validateOpportunityDataset([original, alias], { cutoff });
  assert.equal(report.counts.accepted, 1);
  assert.equal(report.counts.rejected, 1);
  assert.match(report.rejected[0].errors[0], /Duplicate security\/as-of observation/);
});

test('absent historical data remain blocked and never publish synthetic performance probabilities', () => {
  const report = validateOpportunityDataset([], { cutoff }); assert.equal(report.status, 'BLOCKED'); assert.equal(report.probability, null); assert.equal(report.calibrationStatus, 'unvalidated'); assert.equal(report.counts.accepted, 0); assert.equal(report.metrics.all.topDecile.majorUpsideRate, null);
});
