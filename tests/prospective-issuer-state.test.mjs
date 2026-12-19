import test from 'node:test';
import assert from 'node:assert/strict';
import {SEC_PIT_METRIC_IDS} from '../research/sec-pit-feature-state.mjs';
import {buildProspectiveIssuerState, selectLatestIssuerEvents} from '../research/prospective-issuer-state.mjs';

const cutoff = '2026-10-26T01:30:32.120Z';
function event(cik, asOf, revenue = '100', revenueAvailableAt = asOf) {
  const metrics = Object.fromEntries(SEC_PIT_METRIC_IDS.map(id => [id, {status: 'missing', value: null, unit: 'USD', sources: []}]));
  const periodEnd = revenueAvailableAt.slice(0, 10);
  metrics.revenue = {status: 'available', value: revenue, unit: 'USD', periodEnd, availableAt: revenueAvailableAt, sources: [{taxonomy: 'us-gaap', tag: 'Revenues', unit: 'USD', form: '10-Q', accession: '0000000000-26-000001', filedDate: periodEnd, availableAtConservativeUtc: revenueAvailableAt, periodEnd, sourceUrl: 'https://www.sec.gov/Archives/example', sourceDataset: 'Synthetic'}]};
  return {schemaVersion: 'sec-pit-issuer-feature-state-v1', cik, asOf, metrics};
}
function listing(overrides = {}) {
  return {schemaVersion: 'current-listing-crosswalk-v1', symbol: 'AAA', exchange: 'NYSE', securityName: 'Example Common', securityType: 'common', source: 'official listing fixture', exchangeSourceRetrievedAt: '2026-10-26T01:00:00Z', exchangeFileCreationTime: 'fixture', secMappingRetrievedAt: '2026-10-26T01:00:00Z', sourceRowHash: 'b'.repeat(64), matchStatus: 'unique', matchMethod: 'exact_alias', cik: 100, etf: false, testIssue: false, ...overrides};
}

test('prospective issuer selection includes an event exactly at cutoff and excludes the next event', () => {
  const selected = selectLatestIssuerEvents([event(100, '2026-10-26T01:30:32.120Z'), event(100, '2026-10-26T01:30:32.121Z')], cutoff);
  assert.equal(selected.get(100).asOf, cutoff);
});

test('prospective issuer overlay retains distinct listings but marks repeated CIK facts as issuer scoped', () => {
  const selected = selectLatestIssuerEvents([event(100, '2026-10-25T12:00:00Z')], cutoff);
  const result = buildProspectiveIssuerState([listing(), listing({symbol: 'AAA.A', securityName: 'Example Class A'}), listing({symbol: 'BBB', securityType: 'common', cik: 101})], selected, {
    decisionAsOf: cutoff, sourceHashes: {crosswalk: 'c'.repeat(64), issuerEvents: 'd'.repeat(64)},
  });
  assert.equal(result.trainingEligible, false);
  assert.equal(result.status, 'PROSPECTIVE_RESEARCH_ONLY_NOT_TRAINING_ELIGIBLE');
  assert.equal(result.counts.listings, 3);
  assert.equal(result.counts.multipleListingsPerCik, 1);
  assert.equal(result.rows[0].issuerState.issuerScope, 'issuer_not_share_class');
  assert.equal(result.rows[1].issuerState.metrics.revenue.value, '100');
  assert.equal(result.rows[2].eligibility, 'no_prior_sec_state');
  assert.equal(result.rows[2].issuerState.metrics.revenue.status, 'missing');
  assert.equal(result.rows[2].issuerState.metrics.revenue.freshnessStatus, 'missing');
});

test('prospective issuer overlay nulls stale values after the fixed 183-day freshness limit', () => {
  const sourceAt = days => new Date(Date.parse(cutoff) - days * 86_400_000).toISOString();
  for (const [days, expectedStatus, expectedValue] of [[183, 'current', '100'], [184, 'stale', null]]) {
    const selected = selectLatestIssuerEvents([event(100, sourceAt(days), '100', sourceAt(days))], cutoff);
    const result = buildProspectiveIssuerState([listing()], selected, {decisionAsOf: cutoff, sourceHashes: {crosswalk: 'c'.repeat(64), issuerEvents: 'd'.repeat(64)}});
    assert.equal(result.rows[0].issuerState.metrics.revenue.freshnessStatus, expectedStatus);
    assert.equal(result.rows[0].issuerState.metrics.revenue.value, expectedValue);
  }
});

test('prospective issuer overlay withholds ambiguous, normalized, fund, test, and non-common listings', () => {
  const selected = selectLatestIssuerEvents([event(100, '2026-10-25T12:00:00Z')], cutoff);
  const rows = [
    listing({matchStatus: 'ambiguous'}),
    listing({matchMethod: 'normalized_punctuation'}),
    listing({etf: true}),
    listing({testIssue: true}),
    listing({securityType: 'preferred'}),
  ];
  const result = buildProspectiveIssuerState(rows, selected, {decisionAsOf: cutoff, sourceHashes: {crosswalk: 'c'.repeat(64), issuerEvents: 'd'.repeat(64)}});
  assert.equal(result.counts.issuerRowsWithPriorState, 0);
  assert(result.rows.every(row => row.issuerState === null));
  assert(result.rows.every(row => row.trainingEligible === false));
});

test('prospective SEC events reject unordered issuer timelines and future source availability', () => {
  assert.throws(() => selectLatestIssuerEvents([event(100, '2026-10-25T12:00:00Z'), event(100, '2026-10-25T11:00:00Z')], cutoff), /strictly ordered/);
  const selected = selectLatestIssuerEvents([event(100, '2026-10-25T12:00:00Z')], cutoff);
  const bad = selected.get(100);
  bad.metrics.revenue.availableAt = '2026-10-27T00:00:00Z';
  assert.throws(() => buildProspectiveIssuerState([listing()], selected, {decisionAsOf: cutoff, sourceHashes: {crosswalk: 'c'.repeat(64), issuerEvents: 'd'.repeat(64)}}), /later than signalAsOf/);
});
