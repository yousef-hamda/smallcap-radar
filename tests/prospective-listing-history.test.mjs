import test from 'node:test';
import assert from 'node:assert/strict';
import {buildProspectiveListingHistory} from '../research/prospective-listing-history.mjs';

const row = (symbol, extra = {}) => ({source: 'nasdaqlisted.txt', exchange: 'Nasdaq', symbol, aliases: [symbol], cik: 100, securityName: `${symbol} Corp Common Stock`, securityType: 'common', matchStatus: 'unique', matchMethod: 'exact_alias', exchangeSourceRetrievedAt: '2026-10-26T01:00:00Z', exchangeFileCreationTime: 'File Creation Time: raw', sourceRowHash: `hash-${symbol}`, ...extra});
const capture = (id, generatedAt, rows) => ({captureId: id, generatedAt, rows});

test('prospective listing history records only observed membership and non-confirmed absences', () => {
  const result = buildProspectiveListingHistory([
    capture('a', '2026-10-26T01:00:00Z', [row('AAA'), row('OLD')]),
    capture('b', '2026-10-27T01:00:00Z', [row('AAA'), row('NEW')]),
  ]);
  assert.equal(result.counts.firstCaptureBaselineRows, 2);
  assert.equal(result.counts.newlyObservedRows, 1);
  assert.equal(result.counts.notObservedTransitions, 1);
  assert.equal(result.counts.confirmedDelistings, 0);
  assert.equal(result.transitions[0].event, 'not_observed_in_following_capture');
  assert.equal(result.transitions[0].terminalStatus, 'unknown');
  assert.match(result.transitions[0].note, /not proof of delisting/);
});

test('prospective listing history never joins symbol changes into security identity', () => {
  const result = buildProspectiveListingHistory([
    capture('a', '2026-10-26T01:00:00Z', [row('AAA')]),
    capture('b', '2026-10-27T01:00:00Z', [row('AAB')]),
  ]);
  assert.equal(result.counts.newlyObservedRows, 1);
  assert.equal(result.counts.notObservedTransitions, 1);
  assert.equal(result.observations[1].securityIdentityStatus, 'issuer_cik_or_symbol_key_is_not_permanent_security_identity');
});

test('prospective listing history records mapping changes and collisions instead of merging them', () => {
  const changed = buildProspectiveListingHistory([
    capture('a', '2026-10-26T01:00:00Z', [row('AAA')]),
    capture('b', '2026-10-27T01:00:00Z', [row('AAA', {cik: 200})]),
  ]);
  assert.equal(changed.counts.mappingChanges, 1);
  assert.equal(changed.observations[1].observedChange, 'issuer_mapping_changed');
  const collision = buildProspectiveListingHistory([capture('a', '2026-10-26T01:00:00Z', [row('AAA'), row('AAA', {sourceRowHash: 'duplicate'})])]);
  assert.equal(collision.counts.listingKeyCollisions, 2);
});

test('prospective listing history separates an unavailable CIK from a true issuer remap', () => {
  const unavailable = buildProspectiveListingHistory([
    capture('a', '2026-10-26T01:00:00Z', [row('AAA')]),
    capture('b', '2026-10-27T01:00:00Z', [row('AAA', {cik: null, matchStatus: 'unmapped', matchMethod: 'none'})]),
  ]);
  assert.equal(unavailable.observations[1].observedChange, 'issuer_mapping_availability_changed');
  assert.equal(unavailable.counts.mappingChanges, 0);
  assert.equal(unavailable.counts.mappingAvailabilityChanges, 1);

  const remapped = buildProspectiveListingHistory([
    capture('a', '2026-10-26T01:00:00Z', [row('AAA')]),
    capture('b', '2026-10-27T01:00:00Z', [row('AAA', {cik: 200})]),
  ]);
  assert.equal(remapped.observations[1].observedChange, 'issuer_mapping_changed');
  assert.equal(remapped.counts.mappingChanges, 1);
  assert.equal(remapped.counts.mappingAvailabilityChanges, 0);
});

test('prospective listing history rejects missing or repeated timestamps', () => {
  assert.throws(() => buildProspectiveListingHistory([]), /At least one/);
  assert.throws(() => buildProspectiveListingHistory([capture('a', '2026-10-26T01:00:00Z', []), capture('b', '2026-10-26T01:00:00Z', [])]), /strictly increasing/);
});

test('prospective listing history produces deterministic output independent of input order', () => {
  const first = capture('a', '2026-10-26T01:00:00Z', [row('AAA')]);
  const second = capture('b', '2026-10-27T01:00:00Z', [row('AAA')]);
  assert.deepEqual(buildProspectiveListingHistory([first, second]), buildProspectiveListingHistory([second, first]));
});
