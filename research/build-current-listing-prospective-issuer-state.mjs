import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {createGunzip, gzipSync} from 'node:zlib';
import readline from 'node:readline';
import {fileURLToPath} from 'node:url';
import {buildProspectiveIssuerState, PROSPECTIVE_ISSUER_MAX_AGE_DAYS} from './prospective-issuer-state.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const local = path.join(root, '.local-data/sec');
const defaultCrosswalk = path.join(local, 'current-listing-crosswalk-20261026T013032.120Z-c95f8f6c16d3028f.jsonl.gz');
const defaultEvents = path.join(local, 'companyfacts-pit-issuer-feature-events-2026-10-26-period-guard.jsonl.gz');
const sha256 = value => createHash('sha256').update(value).digest('hex');
const fileHash = async file => {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
};
const utc = value => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)) return NaN;
  const ms = Date.parse(value);
  const fraction = value.match(/\.(\d{1,3})Z$/)?.[1];
  const normalized = fraction ? value.replace(/\.\d{1,3}Z$/, `.${fraction.padEnd(3, '0')}Z`) : value.replace(/Z$/, '.000Z');
  return Number.isFinite(ms) && new Date(ms).toISOString() === normalized ? ms : NaN;
};
async function eachJsonl(file, onRow) {
  const source = createReadStream(file).pipe(createGunzip());
  const lines = readline.createInterface({input: source, crlfDelay: Infinity});
  const recordsHash = createHash('sha256');
  let count = 0;
  for await (const line of lines) {
    if (!line) continue;
    recordsHash.update(line + '\n');
    let row;
    try { row = JSON.parse(line); } catch { throw new Error(`Invalid JSONL record ${count + 1} in ${file}`); }
    await onRow(row, count);
    count++;
  }
  return {count, recordsSha256: recordsHash.digest('hex')};
}
async function readManifest(file) { return JSON.parse(await fs.readFile(`${file}.manifest.json`, 'utf8')); }
function cli(argv) {
  const args = {crosswalk: defaultCrosswalk, events: defaultEvents, asOf: null, outputDir: null};
  for (let i = 2; i < argv.length; i += 2) {
    const key = argv[i], value = argv[i + 1];
    if (!value || !['--crosswalk', '--events', '--as-of', '--output-dir'].includes(key)) throw new Error('Usage: node research/build-current-listing-prospective-issuer-state.mjs [--crosswalk file] [--events file] [--as-of ISO-UTC] [--output-dir directory]');
    args[{ '--crosswalk':'crosswalk', '--events':'events', '--as-of':'asOf', '--output-dir':'outputDir' }[key]] = value;
  }
  return args;
}

async function main() {
  const args = cli(process.argv);
  const crosswalk = path.resolve(args.crosswalk), events = path.resolve(args.events);
  const crosswalkManifest = await readManifest(crosswalk), eventsManifest = await readManifest(events);
  if (crosswalkManifest.status !== 'CURRENT_LISTING_CROSSWALK_BUILT' || eventsManifest.status !== 'SEC_PIT_ISSUER_FEATURE_EVENTS_BUILT') throw new Error('Unexpected input manifest status');
  const crosswalkHash = await fileHash(crosswalk), eventsHash = await fileHash(events);
  if (crosswalkHash !== crosswalkManifest.output?.sha256 || eventsHash !== eventsManifest.output?.sha256) throw new Error('Input compressed hash does not match its manifest');
  const decisionAsOf = args.asOf ?? crosswalkManifest.generatedAt;
  if (!Number.isFinite(utc(decisionAsOf)) || utc(decisionAsOf) > utc(crosswalkManifest.generatedAt)) throw new Error('decisionAsOf must be a valid time no later than the listing snapshot');

  const listings = [];
  const listingRead = await eachJsonl(crosswalk, row => listings.push(row));
  if (listingRead.recordsSha256 !== crosswalkManifest.output.recordsSha256 || listingRead.count !== crosswalkManifest.counts.listings) throw new Error('Crosswalk rows do not match manifest hash/count');

  const selectedEvents = new Map();
  let previousCik = 0, previousTime = -Infinity;
  const eventRead = await eachJsonl(events, event => {
    if (event?.schemaVersion !== 'sec-pit-issuer-feature-state-v1' || !Number.isSafeInteger(event.cik) || event.cik <= 0 || !Number.isFinite(utc(event.asOf))) throw new Error('Invalid issuer event schema, CIK, or timestamp');
    const at = utc(event.asOf);
    if (event.cik < previousCik || (event.cik === previousCik && at <= previousTime)) throw new Error('Issuer feature events are not strictly ordered by CIK and time');
    if (event.cik !== previousCik) previousCik = event.cik;
    previousTime = at;
    if (at <= utc(decisionAsOf)) selectedEvents.set(event.cik, event);
  });
  if (eventRead.recordsSha256 !== eventsManifest.output.recordsSha256 || eventRead.count !== eventsManifest.counts.emittedStateEvents) throw new Error('SEC issuer events do not match manifest hash/count');
  const result = buildProspectiveIssuerState(listings, selectedEvents, {
    decisionAsOf,
    sourceHashes: {crosswalk: crosswalkHash, issuerEvents: eventsHash},
    rightsStatus: crosswalkManifest.rights?.status ?? 'unknown',
  });
  const jsonl = result.rows.map(row => JSON.stringify(row)).join('\n') + '\n';
  const compressed = gzipSync(Buffer.from(jsonl), {mtime: 0});
  const outputRoot = path.resolve(args.outputDir ?? path.join(local, `prospective-issuer-state-${decisionAsOf.replaceAll(':', '').replaceAll('-', '')}-${sha256(crosswalkHash + eventsHash + decisionAsOf).slice(0, 12)}`));
  const tempRoot = `${outputRoot}.tmp-${process.pid}`;
  try { await fs.access(outputRoot); throw new Error('Refusing to overwrite existing immutable prospective issuer-state artifact'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  try { await fs.access(tempRoot); throw new Error('Temporary output path already exists; inspect before continuing'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  await fs.mkdir(tempRoot, {recursive: false});
  const output = path.join(tempRoot, 'issuer-state.jsonl.gz');
  const outputManifest = {
    ...Object.fromEntries(Object.entries(result).filter(([key]) => key !== 'rows')),
    generatedAt: new Date().toISOString(),
    inputs: [
      {path: path.relative(root, crosswalk), sha256: crosswalkHash, recordsSha256: listingRead.recordsSha256, count: listingRead.count},
      {path: path.relative(root, events), sha256: eventsHash, recordsSha256: eventRead.recordsSha256, count: eventRead.count},
    ],
    maxAgeDaysByMetric: PROSPECTIVE_ISSUER_MAX_AGE_DAYS,
    implementation: await Promise.all([fileURLToPath(import.meta.url), fileURLToPath(new URL('./prospective-issuer-state.mjs', import.meta.url))].map(async file => ({path: path.relative(root, file), sha256: await fileHash(file)}))),
    output: {path: path.relative(root, path.join(outputRoot, 'issuer-state.jsonl.gz')), count: result.rows.length, bytes: compressed.length, sha256: sha256(compressed), recordsSha256: sha256(jsonl)},
    metrics: result.freshnessCounts,
  };
  await fs.writeFile(output, compressed, {flag: 'wx'});
  await fs.writeFile(path.join(tempRoot, 'issuer-state.jsonl.gz.manifest.json'), `${JSON.stringify(outputManifest, null, 2)}\n`, {flag: 'wx'});
  await fs.rename(tempRoot, outputRoot);
  console.log(JSON.stringify({output: path.relative(root, path.join(outputRoot, 'issuer-state.jsonl.gz')), status: result.status, decisionAsOf, counts: result.counts, rightsStatus: result.rightsStatus, sha256: outputManifest.output.sha256}, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => { console.error(error.message); process.exitCode = 1; });
