import test from 'node:test';
import assert from 'node:assert/strict';
import {summarizeCurrentCrosswalk} from '../research/current-crosswalk-feature-coverage.mjs';

const profile = (value = 1) => ({revenue: {status: 'available', value: String(value)}, netIncome: {status: 'missing'}, operatingCashFlow: {status: 'conflict'}, currentBorrowingComponent: {status: 'available', value: '2'}});
const listing = (ticker, cik, {type = 'common', match = 'unique', method = 'exact_alias', metrics = profile(), profileAsOf = '2026-10-24'} = {}) => ({ticker, cik: match === 'unique' ? cik : null, securityType: type, matchStatus: match, matchMethod: method, issuerMetrics: match === 'unique' && method === 'exact_alias' && type === 'common' ? metrics : null, issuerProfileAsOf: match === 'unique' && method === 'exact_alias' && type === 'common' ? profileAsOf : null});

test('coverage deduplicates same-issuer common classes and preserves separate listing coverage', () => {
  const report = summarizeCurrentCrosswalk([listing('AAA', 10), listing('AAB', 10), listing('BBB', 20, {metrics: null}), listing('ETF', 30, {type: 'fund'}), listing('NOID', 0, {match: 'unmapped'})], {listingAsOf: '2026-10-26T00:00:00.000Z', fundamentalsAsOf: '2026-10-24'});
  assert.deepEqual(report.counts, {commonListingRows: 4, commonRowsWithExactCik: 3, commonRowsWithNormalizedMatchUnderReview: 0, uniqueNormalizedCikCandidatesUnderReview: 0, normalizedOnlyCikCandidatesUnderReview: 0, commonRowsWithAmbiguousCik: 0, commonRowsUnmapped: 1, commonRowsWithoutExactCik: 1, uniqueExactMappedCommonIssuers: 2, uniqueExactMappedCommonIssuersWithProfile: 1, uniqueExactMappedCommonIssuersWithoutProfile: 1, exactIssuersWithMultipleCommonClasses: 1});
  assert.deepEqual(report.metricCoverage.revenue, {available: 1, conflict: 0, missing: 0, denominatorWithProfile: 1, denominatorAllExactMappedCommonIssuers: 2});
  assert.deepEqual(report.metricCoverage.netIncome, {available: 0, conflict: 0, missing: 1, denominatorWithProfile: 1, denominatorAllExactMappedCommonIssuers: 2});
  assert.deepEqual(report.metricCoverage.operatingCashFlow, {available: 0, conflict: 1, missing: 0, denominatorWithProfile: 1, denominatorAllExactMappedCommonIssuers: 2});
  assert.deepEqual(report.metricCoverage.currentBorrowingComponent, {available: 1, conflict: 0, missing: 0, denominatorWithProfile: 1, denominatorAllExactMappedCommonIssuers: 2});
});

test('punctuation-normalized CIK candidates are manual review and cannot inflate confirmed feature coverage', () => {
  const report = summarizeCurrentCrosswalk([
    listing('EXACT', 10),
    listing('NORM-SAME-ISSUER', 10, {method: 'normalized_punctuation', metrics: null}),
    listing('NORM-NEW-ISSUER', 20, {method: 'normalized_punctuation', metrics: null}),
  ], {fundamentalsAsOf: '2026-10-24'});
  assert.equal(report.counts.commonRowsWithExactCik, 1);
  assert.equal(report.counts.commonRowsWithNormalizedMatchUnderReview, 2);
  assert.equal(report.counts.uniqueNormalizedCikCandidatesUnderReview, 2);
  assert.equal(report.counts.normalizedOnlyCikCandidatesUnderReview, 1);
  assert.equal(report.counts.uniqueExactMappedCommonIssuers, 1);
  assert.equal(report.metricCoverage.revenue.denominatorAllExactMappedCommonIssuers, 1);
  const unsafe = listing('NORM', 20, {method: 'normalized_punctuation'});
  unsafe.issuerMetrics = profile();
  assert.throws(() => summarizeCurrentCrosswalk([unsafe], {fundamentalsAsOf: '2026-10-24'}), /cannot count as confirmed/);
});

test('coverage rejects issuer profiles with a different declared as-of date', () => {
  assert.throws(() => summarizeCurrentCrosswalk([listing('AAA', 10, {profileAsOf: '2026-10-23'})], {fundamentalsAsOf: '2026-10-24'}), /Unexpected profile cutoff/);
});

test('coverage rejects conflicting copies of one issuer profile', () => {
  assert.throws(() => summarizeCurrentCrosswalk([listing('AAA', 10), listing('AAB', 10, {metrics: profile(2)})], {fundamentalsAsOf: '2026-10-24'}), /Conflicting issuer profile/);
});
