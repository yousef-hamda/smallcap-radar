import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {stripTypeScriptTypes} from 'node:module';
import {createHash} from 'node:crypto';
import {gunzipSync} from 'node:zlib';
import {buildSecTickerIndex, resolveSecCik} from './current-listing-crosswalk.mjs';

const artifact = process.argv[2];
if (!artifact) throw new Error('Usage: node research/audit-current-listing-crosswalk.mjs CROSSWALK.jsonl.gz');
const manifestPath = `${artifact}.manifest.json`;
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const bytes = fs.readFileSync(artifact);
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
assert.equal(sha256(bytes), manifest.output.sha256, 'compressed crosswalk hash must match manifest');
assert.equal(manifest.status, 'CURRENT_LISTING_CROSSWALK_BUILT');
assert.ok(Date.parse(manifest.generatedAt), 'manifest has a valid generation timestamp');
assert.ok(manifest.scope.includes('Current listing snapshot only'));
assert.equal(manifest.rights.status, 'review_required_before_training_or_redistribution');
const sources = new Map();
const sourceRecords = new Map();
for (const source of manifest.sources) {
  const sourceBytes = fs.readFileSync(source.localPath);
  assert.equal(sourceBytes.byteLength, source.bytes, `${source.name} source byte count`);
  assert.equal(sha256(sourceBytes), source.sha256, `${source.name} source hash`);
  sources.set(source.name, sourceBytes.toString('utf8').split(/\r?\n/));
  sourceRecords.set(source.name, source);
  assert.ok(Date.parse(source.retrievedAt), `${source.name} retrieval timestamp`);
}
assert.equal(new Set(manifest.sources.map((source) => source.localPath.split('/').slice(-2, -1)[0])).size, 1, 'all source files belong to one immutable capture directory');
const sourceNasdaq = sources.get('nasdaq'), sourceOther = sources.get('other');
assert.equal(sourceNasdaq[0], 'Symbol|Security Name|Market Category|Test Issue|Financial Status|Round Lot Size|ETF|NextShares', 'Nasdaq schema version');
assert.equal(sourceOther[0], 'ACT Symbol|Security Name|Exchange|CQS Symbol|ETF|Round Lot Size|Test Issue|NASDAQ Symbol', 'otherlisted schema version');
assert.match(sourceNasdaq.find((line) => line.startsWith('File Creation Time:')) || '', /^File Creation Time:/);
assert.match(sourceOther.find((line) => line.startsWith('File Creation Time:')) || '', /^File Creation Time:/);
const profileBytes = fs.readFileSync(manifest.issuerFundamentals.path);
assert.equal(sha256(profileBytes), manifest.issuerFundamentals.sha256, 'issuer profile hash must match manifest');
const lines = gunzipSync(bytes).toString('utf8').trimEnd().split('\n');
assert.equal(sha256(`${lines.join('\n')}\n`), manifest.output.recordsSha256, 'uncompressed records hash must match manifest');
const rows = lines.map((line) => JSON.parse(line));
assert.equal(rows.length, manifest.counts.listings, 'row count must match manifest');
assert.equal(rows.length, new Set(rows.map((row) => `${row.source}:${row.sourceLine}`)).size, 'each exchange source line is preserved once');
const expectedLines = {
  nasdaq: sourceNasdaq.map((line, index) => ({line, lineNumber: index + 1})).filter(({line, lineNumber}) => lineNumber > 1 && line && !line.startsWith('File Creation Time:')),
  other: sourceOther.map((line, index) => ({line, lineNumber: index + 1})).filter(({line, lineNumber}) => lineNumber > 1 && line && !line.startsWith('File Creation Time:')),
};
if (manifest.counts.sourceRowsByFile) assert.deepEqual(manifest.counts.sourceRowsByFile, {nasdaq: expectedLines.nasdaq.length, other: expectedLines.other.length});
assert.equal(rows.filter((row) => row.source === 'nasdaqlisted.txt').length, expectedLines.nasdaq.length, 'every Nasdaq data row must be parsed');
assert.equal(rows.filter((row) => row.source === 'otherlisted.txt').length, expectedLines.other.length, 'every otherlisted data row must be parsed');
assert.ok(rows.every((row) => row.artifactGeneratedAt === manifest.generatedAt));
assert.ok(rows.every((row) => row.schemaVersion === 'current-listing-crosswalk-v1'));
const directorySource = fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), '../lib/directory.ts'), 'utf8');
const parser = await import('data:text/javascript;base64,' + Buffer.from(stripTypeScriptTypes(directorySource)).toString('base64'));
const secPayload = JSON.parse(fs.readFileSync(sourceRecords.get('sec').localPath, 'utf8'));
const tickerIndex = buildSecTickerIndex(secPayload);
const exchangeMap = {N: 'NYSE', A: 'NYSE American', P: 'NYSE Arca', Z: 'Cboe BZX', V: 'IEX', F: 'Texas Stock Exchange'};
for (const row of rows) {
  const sourceName = row.source === 'nasdaqlisted.txt' ? 'nasdaq' : 'other';
  const rawLine = sources.get(sourceName)?.[row.sourceLine - 1];
  assert.ok(rawLine, `source line exists for ${row.source}:${row.sourceLine}`);
  assert.equal(sha256(rawLine), row.sourceRowHash, `source row hash for ${row.source}:${row.sourceLine}`);
  assert.equal(row.exchangeSourceRetrievedAt, sourceRecords.get(sourceName).retrievedAt);
  assert.equal(row.exchangeFileCreationTime, sourceRecords.get(sourceName).fileCreationTime);
  assert.equal(row.secMappingRetrievedAt, sourceRecords.get('sec').retrievedAt);
  const c = rawLine.split('|');
  assert.equal(c.length, 8, `${row.source}:${row.sourceLine} has exactly eight fields`);
  assert.equal(row.symbol, c[0], 'raw primary symbol is preserved exactly');
  assert.equal(row.securityName, c[1], 'raw security description is preserved exactly');
  const expectedAliases = [...new Set((sourceName === 'nasdaq' ? [c[0]] : [c[0], c[3], c[7]]).map((value) => String(value || '').trim().toUpperCase()).filter(Boolean))];
  assert.deepEqual(row.aliases, expectedAliases, 'exchange aliases are parsed without loss');
  assert.equal(row.exchange, sourceName === 'nasdaq' ? 'Nasdaq' : exchangeMap[c[2]] || `Exchange code ${c[2]}`);
  assert.equal(row.etf, (sourceName === 'nasdaq' ? c[6] : c[4]) === 'Y');
  assert.equal(row.testIssue, (sourceName === 'nasdaq' ? c[3] : c[6]) === 'Y');
  assert.equal(row.securityType, parser.classifyListedSecurity(c[1], sourceName === 'nasdaq' ? c[6] : c[4]));
  const secMatch = resolveSecCik(expectedAliases, tickerIndex);
  for (const key of ['cik', 'issuerName', 'matchStatus', 'matchMethod', 'candidateCiks']) assert.deepEqual(row[key], secMatch[key], `${key} SEC ticker mapping reproduces from raw source`);
}

const profiles = new Map();
for (const line of gunzipSync(profileBytes).toString('utf8').trimEnd().split('\n')) {
  const profile = JSON.parse(line);
  assert.ok(!profiles.has(Number(profile.cik)), `duplicate fundamental profile for CIK ${profile.cik}`);
  profiles.set(Number(profile.cik), profile);
}
assert.equal(profiles.size, manifest.issuerFundamentals.profileCount);
const asOf = manifest.issuerFundamentals.asOf;
let attachmentCount = 0;
for (const row of rows) {
  if (row.matchStatus === 'unique') {
    assert.ok(Number.isInteger(row.cik) && row.cik > 0, 'unique match must have a positive CIK');
    assert.deepEqual(row.candidateCiks, [row.cik], 'unique match has exactly one candidate CIK');
  } else {
    assert.equal(row.cik, null, 'ambiguous and unmapped rows cannot carry a CIK');
  }
  if (row.issuerMetrics !== null) {
    attachmentCount++;
    assert.equal(row.matchStatus, 'unique', 'metrics require unique current CIK mapping');
    assert.equal(row.securityType, 'common', 'issuer metrics attach only to explicitly classified common stock');
    assert.equal(row.matchMethod, 'exact_alias', 'issuer metrics require an exact alias join');
    assert.equal(row.joinStatus, 'issuer_profile_attached');
    assert.equal(row.issuerProfileScope, 'issuer');
    assert.equal(row.issuerProfileAsOf, asOf);
    assert.deepEqual(row.issuerMetrics, profiles.get(row.cik)?.metrics, 'attached metrics must match issuer CIK profile');
    for (const metric of Object.values(row.issuerMetrics)) {
      if (metric?.availableAt) assert.ok(metric.availableAt.slice(0, 10) <= asOf, `future metric availability for ${row.symbol}`);
    }
  } else assert.notEqual(row.joinStatus, 'issuer_profile_attached');
  if (row.matchMethod === 'normalized_punctuation') {
    assert.equal(row.issuerMetrics, null, 'punctuation-normalized joins require manual review');
    if (row.securityType === 'common' && !row.etf && !row.testIssue) assert.equal(row.joinStatus, 'manual_review_punctuation_match');
  }
  if (row.securityType !== 'common') assert.equal(row.issuerMetrics, null, 'non-common issues cannot inherit issuer fundamentals');
}
assert.equal(attachmentCount, manifest.counts.commonWithIssuerProfile);
assert.equal(rows.filter((row) => row.matchStatus === 'ambiguous').length, manifest.counts.ambiguousCikListings);
assert.equal(rows.filter((row) => row.matchStatus === 'unmapped').length, manifest.counts.unmappedListings);
if (manifest.counts.exactCikMappedListings != null) {
  assert.equal(rows.filter((row) => row.matchStatus === 'unique' && row.matchMethod === 'exact_alias').length, manifest.counts.exactCikMappedListings);
  assert.equal(rows.filter((row) => row.matchStatus === 'unique' && row.matchMethod === 'normalized_punctuation').length, manifest.counts.normalizedCikCandidatesUnderReview);
  assert.equal(rows.filter((row) => row.matchStatus === 'unique').length, manifest.counts.uniqueCikCandidatesIncludingReview);
} else {
  // Legacy manifests use a broad unique count that includes normalized candidates.
  assert.equal(rows.filter((row) => row.matchStatus === 'unique').length, manifest.counts.uniqueCikMappedListings);
}
assert.equal(rows.filter((row) => row.securityType === 'common').length, manifest.counts.commonListings);
const exactCommonByCik = new Map();
for (const row of rows.filter((item) => item.securityType === 'common' && item.matchStatus === 'unique' && item.matchMethod === 'exact_alias')) {
  exactCommonByCik.set(row.cik, (exactCommonByCik.get(row.cik) ?? 0) + 1);
}
if (manifest.counts.multipleCommonClassesByExactCik != null) assert.equal([...exactCommonByCik.values()].filter((count) => count > 1).length, manifest.counts.multipleCommonClassesByExactCik);
else {
  const legacyCommonByCik = new Map();
  for (const row of rows.filter((item) => item.securityType === 'common' && item.matchStatus === 'unique')) legacyCommonByCik.set(row.cik, (legacyCommonByCik.get(row.cik) ?? 0) + 1);
  assert.equal([...legacyCommonByCik.values()].filter((count) => count > 1).length, manifest.counts.multipleCommonClassesByIssuer);
}

console.log(JSON.stringify({status: 'CURRENT_LISTING_CROSSWALK_AUDIT_PASSED', rows: rows.length, exactCommonCikIssuerCount: exactCommonByCik.size, exactCikListingRows: rows.filter((row) => row.securityType === 'common' && row.matchStatus === 'unique' && row.matchMethod === 'exact_alias').length, normalizedCandidatesUnderReview: rows.filter((row) => row.matchStatus === 'unique' && row.matchMethod === 'normalized_punctuation').length, attachedIssuerProfiles: attachmentCount, sourceFilesVerified: manifest.sources.length, profileCount: profiles.size}, null, 2));
