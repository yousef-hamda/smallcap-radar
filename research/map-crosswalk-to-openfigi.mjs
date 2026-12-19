import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {gunzipSync} from 'node:zlib';
import {commonTickerJobs, sanitizeOpenFigiBatch} from './openfigi-crosswalk.mjs';

const [input, ...flags] = process.argv.slice(2);
if (!input || flags.some((flag) => flag !== '--dry-run')) throw new Error('Usage: node research/map-crosswalk-to-openfigi.mjs CROSSWALK.jsonl.gz [--dry-run]');
const dryRun = flags.includes('--dry-run');
const root = path.resolve(new URL('..', import.meta.url).pathname);
const hash = (value) => createHash('sha256').update(value).digest('hex');
const audit = spawnSync(process.execPath, [path.join(root, 'research/audit-current-listing-crosswalk.mjs'), input], {encoding: 'utf8'});
assert.equal(audit.status, 0, `Crosswalk audit failed: ${audit.stderr || audit.stdout}`);
assert.equal(JSON.parse(audit.stdout).status, 'CURRENT_LISTING_CROSSWALK_AUDIT_PASSED');
const sourceHash = hash(fs.readFileSync(input));
const inputManifest = JSON.parse(fs.readFileSync(`${input}.manifest.json`, 'utf8'));
const inputRows = gunzipSync(fs.readFileSync(input)).toString('utf8').trimEnd().split('\n').map((line) => JSON.parse(line));
const jobs = commonTickerJobs(inputRows);
const eligibleJobs = jobs.filter((job) => job.sourceIdentityStatus === 'unique_exact_issuer');
const captureId = path.basename(input).replace(/^current-listing-crosswalk-/, '').replace(/\.jsonl\.gz$/, '');
const stateDirectory = path.join(root, '.local-data/sec/openfigi-mapping', captureId);
const checkpointDirectory = path.join(stateDirectory, 'checkpoints');
const finalPath = path.join(stateDirectory, 'share-class-identifiers.jsonl.gz');
if (fs.existsSync(finalPath) || fs.existsSync(`${finalPath}.manifest.json`)) throw new Error('Refusing to overwrite an existing OpenFIGI mapping artifact.');
fs.mkdirSync(checkpointDirectory, {recursive: true});
let lastRequestStarted = 0;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const atomicJson = (file, value) => {
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(value)}\n`);
  fs.renameSync(temporary, file);
};
const readCheckpoint = (index, batch) => {
  const file = path.join(checkpointDirectory, `batch-${String(index).padStart(4, '0')}.json`);
  if (!fs.existsSync(file)) return null;
  const checkpoint = JSON.parse(fs.readFileSync(file, 'utf8'));
  const {checkpointSha256, ...body} = checkpoint;
  if (checkpointSha256 !== hash(JSON.stringify(body)) || checkpoint.inputSha256 !== sourceHash || checkpoint.requestSha256 !== hash(JSON.stringify(batch.map((job) => job.request)))) throw new Error(`Invalid or incompatible OpenFIGI checkpoint: ${file}`);
  return checkpoint;
};
const query = async (batch) => {
  let attempt = 0;
  while (attempt < 8) {
    const throttle = 2450 - (Date.now() - lastRequestStarted);
    if (throttle > 0) await wait(throttle);
    lastRequestStarted = Date.now();
    let response;
    try {
      response = await fetch('https://api.openfigi.com/v3/mapping', {
        method: 'POST',
        headers: {'Content-Type': 'application/json', Accept: 'application/json'},
        body: JSON.stringify(batch.map((job) => job.request)),
        signal: AbortSignal.timeout(30000),
      });
    } catch (error) {
      attempt++;
      if (attempt === 8) throw error;
      await wait(Math.min(60000, 1000 * (2 ** attempt)));
      continue;
    }
    const body = await response.text();
    if (response.status === 429 || response.status >= 500) {
      attempt++;
      if (attempt === 8) throw new Error(`OpenFIGI transient failure ${response.status}; checkpoints are retained.`);
      const retryAfter = Number(response.headers.get('retry-after'));
      await wait(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : Math.min(60000, 1000 * (2 ** attempt)));
      continue;
    }
    if (!response.ok) throw new Error(`OpenFIGI request failed ${response.status}: ${body.slice(0, 500)}`);
    const parsed = JSON.parse(body);
    return {parsed, bodyHash: hash(body)};
  }
  throw new Error('OpenFIGI retry limit exceeded.');
};

const batches = [];
for (let index = 0; index < eligibleJobs.length; index += 10) batches.push(eligibleJobs.slice(index, index + 10));
const results = new Map();
let apiCalls = 0, resumedBatches = 0;
for (let index = 0; index < batches.length; index++) {
  const batch = batches[index];
  const prior = readCheckpoint(index, batch);
  let checkpoint = prior;
  if (prior) resumedBatches++;
  else if (!dryRun) {
    const {parsed, bodyHash} = await query(batch);
    if (!Array.isArray(parsed) || parsed.length !== batch.length) throw new Error(`OpenFIGI result cardinality mismatch in batch ${index}.`);
    const items = sanitizeOpenFigiBatch(batch, parsed);
    const body = {inputSha256: sourceHash, requestSha256: hash(JSON.stringify(batch.map((job) => job.request))), responseSha256: bodyHash, items};
    checkpoint = {...body, checkpointSha256: hash(JSON.stringify(body))};
    atomicJson(path.join(checkpointDirectory, `batch-${String(index).padStart(4, '0')}.json`), checkpoint);
    apiCalls++;
  }
  if (checkpoint) for (const item of checkpoint.items) results.set(item.ticker, item);
  if (!dryRun && ((index + 1) % 20 === 0 || index + 1 === batches.length)) process.stdout.write(JSON.stringify({phase: 'OpenFIGI current common listing mapping', completedBatches: index + 1, totalBatches: batches.length, mappedUniqueTickers: [...results.values()].filter((item) => item.status === 'matched_exact_ticker_and_issuer_name').length, apiCalls, resumedBatches}) + '\n');
}
if (dryRun) {
  console.log(JSON.stringify({status: 'OPENFIGI_DRY_RUN_PASSED', commonListings: inputRows.filter((row) => row.securityType === 'common').length, distinctCommonTickers: jobs.length, exactIssuerEligibleTickers: eligibleJobs.length, requestBatches: batches.length, maxJobsPerBatch: 10, rateLimitRequestsPerMinute: 25}));
  process.exit(0);
}

const mappingByTicker = new Map(jobs.map((job) => [job.ticker, results.get(job.ticker) || {ticker: job.ticker, status: job.sourceIdentityStatus, securityId: null, candidateIds: []}]));
const outputRows = inputRows.filter((row) => row.securityType === 'common').map((row) => {
  const mapping = mappingByTicker.get(row.symbol);
  return {
    crosswalkSource: row.source,
    crosswalkSourceLine: row.sourceLine,
    crosswalkSourceRowHash: row.sourceRowHash,
    symbol: row.symbol,
    exchange: row.exchange,
    cik: row.matchStatus === 'unique' && row.matchMethod === 'exact_alias' ? row.cik : null,
    sourceCikStatus: row.matchStatus === 'unique' && row.matchMethod === 'exact_alias' ? 'unique_exact' : 'unresolved',
    openFigiStatus: mapping.status,
    securityId: mapping.securityId,
    securityIdScope: mapping.securityIdScope || null,
    compositeFIGI: mapping.compositeFIGI || null,
    venueFIGI: mapping.venueFIGI || null,
    candidateIds: mapping.candidateIds,
  };
});
const jsonl = outputRows.map((row) => JSON.stringify(row)).join('\n') + '\n';
const compressed = await import('node:zlib').then(({gzipSync}) => gzipSync(Buffer.from(jsonl), {mtime: 0}));
const mapped = outputRows.filter((row) => row.securityId !== null);
const manifest = {
  status: 'OPENFIGI_CURRENT_IDENTIFIERS_BUILT',
  generatedAt: new Date().toISOString(),
  scope: 'Current listing crosswalk only. OpenFIGI share-class FIGI may support a stable class-level key but does not establish historical membership, ticker history, returns, or terminal outcomes.',
  rights: {status: 'figi_identifiers_public_domain_upstream_exchange_data_rights_still_unresolved', source: 'https://www.openfigi.com/docs/terms-of-service', note: 'Only FIGI identifiers and mapping status are retained; the upstream exchange crosswalk rights remain subject to separate review.'},
  source: {crosswalkPath: input, crosswalkSha256: sourceHash, crosswalkGeneratedAt: inputManifest.generatedAt},
  provider: {name: 'OpenFIGI', url: 'https://api.openfigi.com/v3/mapping', rateLimit: 'Unauthenticated: 25 requests/minute; max 10 jobs/request.', termsUrl: 'https://www.openfigi.com/docs/terms-of-service', allocationRulesUrl: 'https://www.openfigi.com/docs/figi-allocation-rules.pdf'},
  queryPolicy: 'One current TICKER/US mapping per exact symbol; attach only a unique Common Stock/Equity shareClassFIGI whose returned ticker and provider name match the unique exact-SEC-CIK issuer name. Provider descriptions are not persisted.',
  output: {path: finalPath, bytes: compressed.length, sha256: hash(compressed), recordsSha256: hash(jsonl)},
  counts: {commonListingRows: outputRows.length, distinctCommonTickers: jobs.length, providerRequests: apiCalls, resumedBatches, exactShareClassFigiMatches: mapped.length, unresolvedRows: outputRows.length - mapped.length, noMappingResult: outputRows.filter((row) => row.openFigiStatus === 'no_provider_match').length, manualReviewRows: outputRows.filter((row) => row.securityId === null).length},
};
fs.writeFileSync(finalPath, compressed);
fs.writeFileSync(`${finalPath}.manifest.json`, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(JSON.stringify({output: path.relative(root, finalPath), counts: manifest.counts, sha256: manifest.output.sha256}, null, 2));
