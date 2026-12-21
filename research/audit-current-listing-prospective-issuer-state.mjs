import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {createGunzip} from 'node:zlib';
import readline from 'node:readline';
import {fileURLToPath} from 'node:url';
import {buildProspectiveIssuerState} from './prospective-issuer-state.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sha256 = data => createHash('sha256').update(data).digest('hex');
const hashFile = async file => { const hash = createHash('sha256'); for await (const chunk of createReadStream(file)) hash.update(chunk); return hash.digest('hex'); };
const readManifest = async file => JSON.parse(await fs.readFile(`${file}.manifest.json`, 'utf8'));
async function jsonl(file, consume) {
  const hash = createHash('sha256'); let count = 0;
  const lines = readline.createInterface({input: createReadStream(file).pipe(createGunzip()), crlfDelay: Infinity});
  for await (const line of lines) {
    if (!line) continue;
    hash.update(line + '\n');
    await consume(JSON.parse(line), count++);
  }
  return {count, recordsSha256: hash.digest('hex')};
}
function parseUtc(value) { const time = Date.parse(value); return Number.isFinite(time) && typeof value === 'string' && new Date(time).toISOString() === (value.includes('.') ? value.replace(/\.(\d{1,3})Z$/, (_, digits) => `.${digits.padEnd(3, '0')}Z`) : value.replace(/Z$/, '.000Z')) ? time : NaN; }

async function main() {
  const artifact = path.resolve(process.argv[2] ?? path.join(root, '.local-data/sec/prospective-issuer-state-20261026T013032.120Z-final-v4/issuer-state.jsonl.gz'));
  const manifest = await readManifest(artifact);
  if (manifest.schemaVersion !== 'current-listing-prospective-issuer-state-v1' || manifest.status !== 'PROSPECTIVE_RESEARCH_ONLY_NOT_TRAINING_ELIGIBLE' || manifest.trainingEligible !== false) throw new Error('Artifact is not a blocked prospective issuer-state panel');
  if (await hashFile(artifact) !== manifest.output.sha256) throw new Error('Compressed artifact SHA-256 mismatch');
  if (!Array.isArray(manifest.implementation) || manifest.implementation.length !== 2) throw new Error('Implementation hashes are missing');
  for (const file of manifest.implementation) if (await hashFile(path.resolve(root, file.path)) !== file.sha256) throw new Error(`Implementation SHA-256 mismatch: ${file.path}`);
  const crosswalkPath = path.resolve(root, manifest.inputs[0].path), eventPath = path.resolve(root, manifest.inputs[1].path);
  const [crosswalkManifest, eventManifest] = await Promise.all([readManifest(crosswalkPath), readManifest(eventPath)]);
  if (await hashFile(crosswalkPath) !== manifest.inputs[0].sha256 || await hashFile(eventPath) !== manifest.inputs[1].sha256) throw new Error('Pinned source hash mismatch');
  const listings = [];
  const crosswalkRead = await jsonl(crosswalkPath, row => listings.push(row));
  if (crosswalkRead.recordsSha256 !== crosswalkManifest.output.recordsSha256 || crosswalkRead.count !== crosswalkManifest.counts.listings) throw new Error('Crosswalk records do not match their manifest');
  const selectedEvents = new Map(); let previousCik = 0, previousAt = -Infinity;
  const eventsRead = await jsonl(eventPath, event => {
    if (event?.schemaVersion !== 'sec-pit-issuer-feature-state-v1' || !Number.isSafeInteger(event.cik) || event.cik <= 0 || !Number.isFinite(parseUtc(event.asOf))) throw new Error('Invalid issuer event');
    const at = parseUtc(event.asOf);
    if (event.cik < previousCik || (event.cik === previousCik && at <= previousAt)) throw new Error('Source events are not strictly ordered');
    if (event.cik !== previousCik) previousCik = event.cik;
    previousAt = at;
    if (at <= parseUtc(manifest.decisionAsOf)) selectedEvents.set(event.cik, event);
  });
  if (eventsRead.recordsSha256 !== eventManifest.output.recordsSha256 || eventsRead.count !== eventManifest.counts.emittedStateEvents) throw new Error('Issuer event records do not match their manifest');
  const result = buildProspectiveIssuerState(listings, selectedEvents, {decisionAsOf: manifest.decisionAsOf, sourceHashes: {crosswalk: manifest.inputs[0].sha256, issuerEvents: manifest.inputs[1].sha256}, rightsStatus: crosswalkManifest.rights?.status ?? 'unknown'});
  const expectedJsonl = result.rows.map(row => JSON.stringify(row)).join('\n') + '\n';
  if (sha256(expectedJsonl) !== manifest.output.recordsSha256 || result.rows.length !== manifest.output.count) throw new Error('Replayed output records/hash do not match manifest');
  if (JSON.stringify(result.counts) !== JSON.stringify(manifest.counts) || JSON.stringify(result.freshnessCounts) !== JSON.stringify(manifest.freshnessCounts)) throw new Error('Replayed counts do not match manifest');
  const actualRead = await jsonl(artifact, () => {});
  if (actualRead.recordsSha256 !== manifest.output.recordsSha256 || actualRead.count !== result.rows.length) throw new Error('Stored artifact records hash/count mismatch');
  console.log(JSON.stringify({status: 'PASS', decisionAsOf: manifest.decisionAsOf, rows: actualRead.count, counts: result.counts, recordSha256: actualRead.recordsSha256, compressedSha256: manifest.output.sha256, trainingEligible: false}, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => { console.error(error.message); process.exitCode = 1; });
