import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {gzipSync} from 'node:zlib';
import {stripTypeScriptTypes} from 'node:module';
import {assertNewCapturePaths, buildSecTickerIndex, immutableCaptureId, mayAttachIssuerProfile, parseOfficialListingRows, resolveSecCik} from './current-listing-crosswalk.mjs';

const root = path.resolve(new URL('..', import.meta.url).pathname);
const local = path.join(root, '.local-data/sec');
const urls = {
  nasdaq: 'https://www.nasdaqtrader.com/dynamic/SymDir/nasdaqlisted.txt',
  other: 'https://www.nasdaqtrader.com/dynamic/SymDir/otherlisted.txt',
  sec: 'https://www.sec.gov/files/company_tickers.json',
};
const hash = (value) => createHash('sha256').update(value).digest('hex');
const fetchText = async (url, headers = {}) => {
  const response = await fetch(url, {headers, signal: AbortSignal.timeout(30000)});
  if (!response.ok) throw new Error(`Fetch failed (${response.status}): ${url}`);
  const text = await response.text();
  return {text, retrievedAt: new Date().toISOString()};
};
const userAgentSource = fs.readFileSync(path.join(root, 'lib/sec-user-agent.ts'), 'utf8');
const secAgentModule = await import('data:text/javascript;base64,' + Buffer.from(stripTypeScriptTypes(userAgentSource)).toString('base64'));
const userAgent = secAgentModule.secUserAgent(process.env.SEC_USER_AGENT);
if (!userAgent) throw new Error('Set SEC_USER_AGENT to an app name and genuine monitored contact in parentheses before querying SEC.');

const [nasdaq, other, sec] = await Promise.all([
  fetchText(urls.nasdaq, {Accept: 'text/plain'}),
  fetchText(urls.other, {Accept: 'text/plain'}),
  fetchText(urls.sec, {'User-Agent': userAgent, Accept: 'application/json'}),
]);
const nasdaqText = nasdaq.text, otherText = other.text, secText = sec.text;
const nasdaqSource = parseOfficialListingRows('nasdaq', nasdaqText), otherSource = parseOfficialListingRows('other', otherText);
const secPayload = JSON.parse(secText);
if (!secPayload || typeof secPayload !== 'object' || !Object.keys(secPayload).length) throw new Error('SEC ticker-to-CIK payload is empty or invalid.');

const parser = await import('data:text/javascript;base64,' + Buffer.from(stripTypeScriptTypes(fs.readFileSync(path.join(root, 'lib/directory.ts'), 'utf8'))).toString('base64'));
const candidateIndex = buildSecTickerIndex(secPayload);

const records = [];
const add = (sourceName, sourceRetrievedAt, sourceFileCreationTime, lineNumber, raw, fields) => {
  const [symbol, securityName, exchangeCode, etf, testIssue, aliases] = fields;
  const aliasList = [...new Set([symbol, ...aliases].map((value) => String(value || '').trim().toUpperCase()).filter(Boolean))];
  const mapping = resolveSecCik(aliasList, candidateIndex);
  const exchangeMap = {N: 'NYSE', A: 'NYSE American', P: 'NYSE Arca', Z: 'Cboe BZX', V: 'IEX', F: 'Texas Stock Exchange'};
  records.push({
    schemaVersion: 'current-listing-crosswalk-v1',
    artifactGeneratedAt: null,
    source: sourceName,
    exchangeSourceRetrievedAt: sourceRetrievedAt,
    exchangeFileCreationTime: sourceFileCreationTime,
    secMappingRetrievedAt: sec.retrievedAt,
    sourceLine: lineNumber,
    sourceRowHash: hash(raw),
    symbol,
    aliases: aliasList,
    exchange: exchangeCode === 'Q' ? 'Nasdaq' : exchangeMap[exchangeCode] || `Exchange code ${exchangeCode}`,
    securityName,
    securityType: parser.classifyListedSecurity(securityName, etf),
    etf: etf === 'Y',
    testIssue: testIssue === 'Y',
    ...mapping,
  });
};
for (const {lineNumber, raw, columns:c} of nasdaqSource.rows) {
  add('nasdaqlisted.txt', nasdaq.retrievedAt, nasdaqSource.fileCreationTime, lineNumber, raw, [c[0], c[1], 'Q', c[6], c[3], []]);
}
for (const {lineNumber, raw, columns:c} of otherSource.rows) {
  add('otherlisted.txt', other.retrievedAt, otherSource.fileCreationTime, lineNumber, raw, [c[0], c[1], c[2], c[4], c[6], [c[3], c[7]]]);
}
if (!records.length) throw new Error('Parsed official listing inventory is empty.');

const profilePath = path.join(local, 'companyfacts-pit-2026-10-24.jsonl.gz');
const profileManifestPath = `${profilePath}.manifest.json`;
const profiles = new Map();
for (const line of (await import('node:zlib')).gunzipSync(fs.readFileSync(profilePath), {finishFlush: 2}).toString('utf8').split('\n')) {
  if (!line) continue;
  const profile = JSON.parse(line);
  if (profiles.has(Number(profile.cik))) throw new Error(`Duplicate issuer profile for CIK ${profile.cik}`);
  profiles.set(Number(profile.cik), profile);
}
const profileManifest = JSON.parse(fs.readFileSync(profileManifestPath, 'utf8'));
if (hash(fs.readFileSync(profilePath)) !== profileManifest.output.sha256) throw new Error('Issuer profile archive hash does not match its manifest.');
for (const row of records) {
  const profile = mayAttachIssuerProfile(row) ? profiles.get(row.cik) : undefined;
  row.issuerProfileScope = profile ? 'issuer' : null;
  row.issuerProfileAsOf = profile?.asOf || null;
  row.issuerMetrics = profile?.metrics || null;
  row.joinStatus = row.testIssue ? 'test_issue_excluded' : row.etf ? 'fund_excluded' : row.securityType !== 'common' ? 'non_common_or_unclassified_excluded' : row.matchStatus !== 'unique' ? `cik_${row.matchStatus}` : row.matchMethod !== 'exact_alias' ? 'manual_review_punctuation_match' : !profile ? 'issuer_profile_missing' : 'issuer_profile_attached';
}

const retrievedAt = new Date().toISOString();
for (const row of records) row.artifactGeneratedAt = retrievedAt;
const jsonl = records.map((row) => JSON.stringify(row)).join('\n') + '\n';
const compressed = gzipSync(Buffer.from(jsonl), {mtime: 0});
fs.mkdirSync(local, {recursive: true});
const captureId = immutableCaptureId(retrievedAt, [nasdaqText, otherText, secText]);
const captureRoot = path.join(local, `current-listing-capture-${captureId}`);
const temporaryRoot = path.join(local, `.current-listing-capture-${captureId}.tmp`);
const rawDirectory = path.join(captureRoot, 'sources');
const output = path.join(captureRoot, 'crosswalk.jsonl.gz');
assertNewCapturePaths({output, manifest: `${output}.manifest.json`, rawDirectory: captureRoot, exists: fs.existsSync});
if (fs.existsSync(temporaryRoot)) throw new Error('Refusing to overwrite an incomplete temporary capture; inspect it before continuing.');
fs.mkdirSync(path.join(temporaryRoot, 'sources'), {recursive: true});
const rawPaths = {nasdaq: path.join(rawDirectory, 'nasdaqlisted.txt'), other: path.join(rawDirectory, 'otherlisted.txt'), sec: path.join(rawDirectory, 'company_tickers.json')};
const temporaryRawPaths = {nasdaq: path.join(temporaryRoot, 'sources/nasdaqlisted.txt'), other: path.join(temporaryRoot, 'sources/otherlisted.txt'), sec: path.join(temporaryRoot, 'sources/company_tickers.json')};
fs.writeFileSync(temporaryRawPaths.nasdaq, nasdaqText);
fs.writeFileSync(temporaryRawPaths.other, otherText);
fs.writeFileSync(temporaryRawPaths.sec, secText);
fs.writeFileSync(path.join(temporaryRoot, 'crosswalk.jsonl.gz'), compressed);
const byCik = new Map();
for (const row of records.filter((item) => item.matchStatus === 'unique' && item.matchMethod === 'exact_alias')) {
  if (!byCik.has(row.cik)) byCik.set(row.cik, []);
  byCik.get(row.cik).push(row);
}
const counts = {
  listings: records.length,
  rawSourceRows: records.length,
  sourceRowsByFile: {nasdaq: nasdaqSource.rowCount, other: otherSource.rowCount},
  exactCikMappedListings: records.filter((row) => row.matchStatus === 'unique' && row.matchMethod === 'exact_alias').length,
  normalizedCikCandidatesUnderReview: records.filter((row) => row.matchStatus === 'unique' && row.matchMethod === 'normalized_punctuation').length,
  uniqueCikCandidatesIncludingReview: records.filter((row) => row.matchStatus === 'unique').length,
  ambiguousCikListings: records.filter((row) => row.matchStatus === 'ambiguous').length,
  unmappedListings: records.filter((row) => row.matchStatus === 'unmapped').length,
  commonListings: records.filter((row) => row.securityType === 'common').length,
  commonWithIssuerProfile: records.filter((row) => row.joinStatus === 'issuer_profile_attached').length,
  multipleCommonClassesByExactCik: [...byCik.values()].filter((rows) => rows.filter((row) => row.securityType === 'common').length > 1).length,
  unknownSecurityType: records.filter((row) => row.securityType === 'unknown').length,
};
const manifest = {
  status: 'CURRENT_LISTING_CROSSWALK_BUILT',
  generatedAt: retrievedAt,
  scope: 'Current listing snapshot only. CIK identifies the issuer, not a share class. No historical listing membership or security-level return labels are provided.',
  rights: {status: 'review_required_before_training_or_redistribution', note: 'SEC data access is public, but acquisition alone does not document Nasdaq Trader data-use or redistribution rights for the intended use. This file is a local research artifact, not a product-cleared dataset.'},
  sources: Object.entries({nasdaq: nasdaqText, other: otherText, sec: secText}).map(([name, body]) => ({name, url: urls[name], localPath: path.relative(root, rawPaths[name]), retrievedAt: ({nasdaq, other, sec})[name].retrievedAt, sha256: hash(body), bytes: Buffer.byteLength(body), fileCreationTime: name === 'nasdaq' ? nasdaqText.split(/\r?\n/).find((line) => line.startsWith('File Creation Time:')) : name === 'other' ? otherText.split(/\r?\n/).find((line) => line.startsWith('File Creation Time:')) : undefined})),
  issuerFundamentals: {path: profilePath, manifestPath: profileManifestPath, asOf: profileManifest.asOf, sha256: profileManifest.output.sha256, profileCount: profiles.size},
  output: {path: output, bytes: compressed.length, sha256: hash(compressed), recordsSha256: hash(jsonl)},
  counts,
  joinPolicy: 'Exact exchange aliases map only when the SEC ticker file yields one unique CIK. Punctuation-normalized matches are retained as candidates for review and are excluded from confirmed CIK counts; they do not receive issuer fundamentals. Collisions remain ambiguous. Only explicitly classified common listings with a unique exact CIK match receive issuer-level fundamentals. No fallback to a bundled/stale CIK.',
  interpretation: 'Issuer facts can be duplicated across multiple common share classes; class-level per-share value and returns are not inferred. A profile attached here is not a stock rating or a model prediction.',
};
fs.writeFileSync(path.join(temporaryRoot, 'crosswalk.jsonl.gz.manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
fs.renameSync(temporaryRoot, captureRoot);
console.log(JSON.stringify({output: path.relative(root, output), retrievedAt, counts, outputSha256: manifest.output.sha256}, null, 2));
