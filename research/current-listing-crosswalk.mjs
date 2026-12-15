import {createHash} from 'node:crypto';

export function immutableCaptureId(retrievedAt, bodies) {
  const date = new Date(retrievedAt);
  if (!Number.isFinite(date.getTime()) || !Array.isArray(bodies) || bodies.length !== 3 || bodies.some((body) => typeof body !== 'string')) throw new Error('Invalid crosswalk capture identity inputs.');
  const stamp = date.toISOString().replaceAll(':', '').replaceAll('-', '');
  const digest = createHash('sha256').update(bodies.join('\0')).digest('hex').slice(0, 16);
  return `${stamp}-${digest}`;
}

export function immutableCaptureReference(manifest) {
  const generatedAt = new Date(manifest?.generatedAt);
  const digest = manifest?.output?.sha256;
  if (!Number.isFinite(generatedAt.getTime()) || !/^[a-f0-9]{64}$/i.test(digest ?? '')) throw new Error('Invalid crosswalk manifest identity.');
  return `${generatedAt.toISOString().replaceAll(':', '').replaceAll('-', '')}-${digest.slice(0, 16).toLowerCase()}`;
}

const directoryHeaders = {
  nasdaq: 'Symbol|Security Name|Market Category|Test Issue|Financial Status|Round Lot Size|ETF|NextShares',
  other: 'ACT Symbol|Security Name|Exchange|CQS Symbol|ETF|Round Lot Size|Test Issue|NASDAQ Symbol',
};

export function parseOfficialListingRows(source, text) {
  const expectedHeader = directoryHeaders[source];
  if (!expectedHeader || typeof text !== 'string') throw new Error('Unknown official listing source or non-text payload.');
  const lines = text.split(/\r?\n/);
  if (lines[0] !== expectedHeader) throw new Error(`Official ${source} schema changed.`);
  const creationMarkers = lines.filter((line) => line.startsWith('File Creation Time:'));
  if (creationMarkers.length !== 1) throw new Error(`Official ${source} file creation marker is missing or duplicated.`);
  const rows = [];
  for (let index = 1; index < lines.length; index++) {
    const raw = lines[index];
    if (!raw || raw.startsWith('File Creation Time:')) continue;
    const columns = raw.split('|');
    const minimumRequired = source === 'other' ? [0, 1, 2] : [0, 1];
    if (columns.length !== 8 || minimumRequired.some((column) => !columns[column])) throw new Error(`Malformed official ${source} row at line ${index + 1}.`);
    rows.push({source, lineNumber: index + 1, raw, columns});
  }
  if (!rows.length) throw new Error(`Official ${source} inventory is empty.`);
  return {rows, fileCreationTime: creationMarkers[0], rowCount: rows.length};
}

export function assertNewCapturePaths({output, manifest, rawDirectory, exists = () => false}) {
  if (exists(output) || exists(manifest)) throw new Error('Refusing to overwrite an existing crosswalk capture.');
  if (exists(rawDirectory)) throw new Error('Refusing to overwrite an existing source capture.');
}

export function buildSecTickerIndex(payload) {
  const index = new Map();
  for (const row of Object.values(payload || {})) {
    if (!row?.ticker) continue;
    const ticker = String(row.ticker).trim().toUpperCase();
    if (!ticker) continue;
    if (!index.has(ticker)) index.set(ticker, []);
    index.get(ticker).push({cik: Number(row.cik_str) || 0, title: String(row.title || ''), secTicker: ticker});
  }
  return index;
}

export function mayAttachIssuerProfile({matchStatus, matchMethod, securityType, etf = false, testIssue = false}) {
  return matchStatus === 'unique' && matchMethod === 'exact_alias' && securityType === 'common' && !etf && !testIssue;
}

const uniqueCandidates = (rows = []) => [...new Map(rows.filter((row) => row.cik > 0).map((row) => [row.cik, row])).values()];
const normalizePunctuation = (ticker) => String(ticker).toUpperCase().replaceAll('-', '.');

export function resolveSecCik(aliases, index) {
  let usedNormalization = false;
  const candidates = uniqueCandidates(aliases.flatMap((alias) => {
    const exact = index.get(String(alias).toUpperCase()) || [];
    if (exact.length) return exact;
    usedNormalization = true;
    return [...index.entries()].filter(([ticker]) => normalizePunctuation(ticker) === normalizePunctuation(alias)).flatMap(([, rows]) => rows);
  }));
  const method = usedNormalization ? 'normalized_punctuation' : 'exact_alias';
  if (candidates.length === 1) return {cik: candidates[0].cik, issuerName: candidates[0].title, matchStatus: 'unique', matchMethod: method, candidateCiks: [candidates[0].cik]};
  if (candidates.length > 1) return {cik: null, issuerName: null, matchStatus: 'ambiguous', matchMethod: method, candidateCiks: candidates.map((row) => row.cik).sort((a, b) => a - b)};
  return {cik: null, issuerName: null, matchStatus: 'unmapped', matchMethod: 'none', candidateCiks: []};
}
