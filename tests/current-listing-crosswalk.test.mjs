import test from 'node:test';
import assert from 'node:assert/strict';
import {assertNewCapturePaths, buildSecTickerIndex, immutableCaptureId, immutableCaptureReference, mayAttachIssuerProfile, parseOfficialListingRows, resolveSecCik} from '../research/current-listing-crosswalk.mjs';

test('current listing CIK join accepts one exact SEC ticker candidate', () => {
  const index = buildSecTickerIndex({0: {ticker: 'AAA', cik_str: 123, title: 'AAA Inc.'}});
  assert.deepEqual(resolveSecCik(['AAA'], index), {cik: 123, issuerName: 'AAA Inc.', matchStatus: 'unique', matchMethod: 'exact_alias', candidateCiks: [123]});
});

test('current listing CIK join keeps punctuation normalization explicit', () => {
  const index = buildSecTickerIndex({0: {ticker: 'BRK-B', cik_str: 1067983, title: 'Berkshire Hathaway'}});
  assert.equal(resolveSecCik(['BRK.B'], index).matchMethod, 'normalized_punctuation');
  assert.equal(resolveSecCik(['BRK.B'], index).cik, 1067983);
});

test('current listing CIK join withholds multiple issuer candidates', () => {
  const index = buildSecTickerIndex({0: {ticker: 'AAA', cik_str: 123}, 1: {ticker: 'AAA', cik_str: 456}});
  assert.deepEqual(resolveSecCik(['AAA'], index), {cik: null, issuerName: null, matchStatus: 'ambiguous', matchMethod: 'exact_alias', candidateCiks: [123, 456]});
});

test('current listing CIK join detects contradictions across exchange aliases', () => {
  const index = buildSecTickerIndex({0: {ticker: 'AAA', cik_str: 123}, 1: {ticker: 'BBB', cik_str: 456}});
  assert.equal(resolveSecCik(['AAA', 'BBB'], index).matchStatus, 'ambiguous');
});

test('current listing CIK join leaves unknown aliases unmapped', () => {
  assert.equal(resolveSecCik(['UNKNOWN'], buildSecTickerIndex({})).matchStatus, 'unmapped');
});

test('issuer profile attachment requires exact common-stock identity and excludes non-common/test rows', () => {
  assert.equal(mayAttachIssuerProfile({matchStatus: 'unique', matchMethod: 'exact_alias', securityType: 'common'}), true);
  assert.equal(mayAttachIssuerProfile({matchStatus: 'unique', matchMethod: 'normalized_punctuation', securityType: 'common'}), false);
  assert.equal(mayAttachIssuerProfile({matchStatus: 'unique', matchMethod: 'exact_alias', securityType: 'adr'}), false);
  assert.equal(mayAttachIssuerProfile({matchStatus: 'unique', matchMethod: 'exact_alias', securityType: 'common', testIssue: true}), false);
});

test('crosswalk captures are uniquely named and refuse overwriting archived data', () => {
  const bodies = ['nasdaq', 'other', 'sec'];
  const first = immutableCaptureId('2026-10-26T01:30:00.000Z', bodies);
  assert.notEqual(first, immutableCaptureId('2026-10-26T01:31:00.000Z', bodies));
  assert.notEqual(first, immutableCaptureId('2026-10-26T01:30:00.000Z', ['nasdaq-new', 'other', 'sec']));
  assert.doesNotThrow(() => assertNewCapturePaths({output: 'new', manifest: 'new.manifest', rawDirectory: 'new-sources'}));
  assert.throws(() => assertNewCapturePaths({output: 'exists', manifest: 'new.manifest', rawDirectory: 'new-sources', exists: (file) => file === 'exists'}), /Refusing to overwrite an existing crosswalk/);
  assert.throws(() => assertNewCapturePaths({output: 'new', manifest: 'new.manifest', rawDirectory: 'exists', exists: (file) => file === 'exists'}), /Refusing to overwrite an existing source/);
});

test('capture references are unique to each immutable manifest even when filenames are generic', () => {
  const samePathShape = generatedAt => ({generatedAt, output: {sha256: 'a'.repeat(64)}});
  assert.notEqual(immutableCaptureReference(samePathShape('2026-10-27T22:43:22.904Z')), immutableCaptureReference(samePathShape('2026-10-27T23:07:50.869Z')));
  assert.notEqual(immutableCaptureReference(samePathShape('2026-10-27T22:43:22.904Z')), immutableCaptureReference({generatedAt: '2026-10-27T22:43:22.904Z', output: {sha256: 'b'.repeat(64)}}));
  assert.throws(() => immutableCaptureReference({generatedAt: 'bad', output: {sha256: 'a'.repeat(64)}}), /Invalid crosswalk manifest identity/);
});

test('official directory parser preserves every row and fails closed on changed or malformed schema', () => {
  const nasdaq = 'Symbol|Security Name|Market Category|Test Issue|Financial Status|Round Lot Size|ETF|NextShares\nAAA|AAA Inc Common Stock|Q|N|N|100|N|N\nFile Creation Time: 1023202621:31|||||||';
  const parsed = parseOfficialListingRows('nasdaq', nasdaq);
  assert.equal(parsed.rowCount, 1);
  assert.equal(parsed.rows[0].lineNumber, 2);
  assert.equal(parsed.fileCreationTime, 'File Creation Time: 1023202621:31|||||||');
  assert.throws(() => parseOfficialListingRows('nasdaq', nasdaq.replace('NextShares', 'NewField')), /schema changed/);
  assert.throws(() => parseOfficialListingRows('nasdaq', nasdaq.replace('AAA|AAA Inc Common Stock|Q|N|N|100|N|N', 'AAA|short')), /Malformed/);
  assert.throws(() => parseOfficialListingRows('other', 'ACT Symbol|Security Name|Exchange|CQS Symbol|ETF|Round Lot Size|Test Issue|NASDAQ Symbol\nAAA|AAA Inc|N|AAA|N|100|N|AAA'), /marker is missing/);
});
