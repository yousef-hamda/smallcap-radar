import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {gunzipSync} from 'node:zlib';
import {summarizeCurrentCrosswalk} from './current-crosswalk-feature-coverage.mjs';

const artifact = process.argv[2];
const outputArg = process.argv[3];
if (!artifact || !outputArg) throw new Error('Usage: node research/report-current-crosswalk-feature-coverage.mjs CROSSWALK.jsonl.gz NEW_REPORT.json');
const manifest = JSON.parse(fs.readFileSync(`${artifact}.manifest.json`, 'utf8'));
const compressed = fs.readFileSync(artifact);
const actualHash = createHash('sha256').update(compressed).digest('hex');
if (actualHash !== manifest.output.sha256) throw new Error('Crosswalk archive hash mismatch.');
if (manifest.rights.status !== 'review_required_before_training_or_redistribution') throw new Error('Unexpected crosswalk rights state.');
if (!Array.isArray(manifest.sources) || manifest.sources.length !== 3 || manifest.sources.some((source) => !Number.isFinite(Date.parse(source.retrievedAt)))) throw new Error('Coverage requires a timestamped source capture; legacy captures without retrieval timestamps are rejected.');
for (const source of manifest.sources) {
  const raw = fs.readFileSync(source.localPath);
  if (raw.byteLength !== source.bytes || createHash('sha256').update(raw).digest('hex') !== source.sha256) throw new Error(`Crosswalk raw source hash mismatch: ${source.name}`);
}
const rows = gunzipSync(compressed).toString('utf8').trimEnd().split('\n').map((line) => JSON.parse(line));
const report = summarizeCurrentCrosswalk(rows, {listingAsOf: manifest.generatedAt, fundamentalsAsOf: manifest.issuerFundamentals.asOf});
const output = {
  ...report,
  crosswalkSha256: actualHash,
  fundamentalsSha256: manifest.issuerFundamentals.sha256,
  sourceRetrievalTimes: Object.fromEntries(manifest.sources.map((source) => [source.name, source.retrievedAt])),
  sourceHashes: Object.fromEntries(manifest.sources.map((source) => [source.name, source.sha256])),
  rightsStatus: manifest.rights.status,
};
const outputPath = path.resolve(outputArg);
const reportText = `${JSON.stringify(output, null, 2)}\n`;
fs.writeFileSync(outputPath, reportText, {flag: 'wx'});
console.log(JSON.stringify({output: outputPath, outputSha256: createHash('sha256').update(reportText).digest('hex'), counts: output.counts, metricCoverage: output.metricCoverage}, null, 2));
