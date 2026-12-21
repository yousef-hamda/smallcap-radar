import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {gunzipSync} from 'node:zlib';
import {buildProspectiveListingHistory} from './prospective-listing-history.mjs';
import {immutableCaptureReference} from './current-listing-crosswalk.mjs';

const inputs = process.argv.slice(2);
if (!inputs.length) throw new Error('Usage: node research/build-prospective-listing-history.mjs CAPTURE.jsonl.gz [CAPTURE.jsonl.gz ...]');
const root = path.resolve(new URL('..', import.meta.url).pathname);
const auditScript = path.join(root, 'research/audit-current-listing-crosswalk.mjs');
const hash = (value) => createHash('sha256').update(value).digest('hex');
const captures = [];
for (const input of inputs) {
  const verified = spawnSync(process.execPath, [auditScript, input], {encoding: 'utf8'});
  assert.equal(verified.status, 0, `Crosswalk audit failed for ${input}: ${verified.stderr || verified.stdout}`);
  assert.equal(JSON.parse(verified.stdout).status, 'CURRENT_LISTING_CROSSWALK_AUDIT_PASSED');
  const manifest = JSON.parse(fs.readFileSync(`${input}.manifest.json`, 'utf8'));
  const rows = gunzipSync(fs.readFileSync(input)).toString('utf8').trimEnd().split('\n').map((line) => JSON.parse(line));
  const captureId = immutableCaptureReference(manifest);
  captures.push({captureId, generatedAt: manifest.generatedAt, rows, inputPath: input, manifestSha256: hash(fs.readFileSync(`${input}.manifest.json`)), outputSha256: hash(fs.readFileSync(input))});
}
const orderedCaptures = [...captures].sort((a, b) => Date.parse(a.generatedAt) - Date.parse(b.generatedAt));
const history = buildProspectiveListingHistory(orderedCaptures);
const outputValue = {
  ...history,
  inputs: orderedCaptures.map((capture) => ({captureId: capture.captureId, path: capture.inputPath, manifestSha256: capture.manifestSha256, outputSha256: capture.outputSha256})),
};
const outputText = `${JSON.stringify(outputValue, null, 2)}\n`;
const output = path.join(root, '.local-data/sec', `prospective-listing-history-${hash(outputText).slice(0, 24)}.json`);
fs.mkdirSync(path.dirname(output), {recursive: true});
if (fs.existsSync(output)) assert.equal(fs.readFileSync(output, 'utf8'), outputText, 'existing deterministic report differs; refusing to overwrite');
else {
  const temporary = `${output}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, outputText);
  fs.renameSync(temporary, output);
}
const manifestPath = `${output}.manifest.json`;
const outputBytes = fs.readFileSync(output);
const manifest = {
  status: 'PROSPECTIVE_LISTING_HISTORY_BUILT',
  generatedAt: orderedCaptures.at(-1).generatedAt,
  output: {path: output, bytes: outputBytes.length, sha256: hash(outputBytes)},
  inputs: outputValue.inputs,
  counts: outputValue.counts,
  limitations: outputValue.scope,
};
const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
if (fs.existsSync(manifestPath)) assert.equal(fs.readFileSync(manifestPath, 'utf8'), manifestText, 'existing immutable manifest differs; refusing to overwrite');
else {
  const temporary = `${manifestPath}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, manifestText);
  fs.renameSync(temporary, manifestPath);
}
console.log(JSON.stringify({output: path.relative(root, output), captureCount: outputValue.captureCount, counts: outputValue.counts, sha256: manifest.output.sha256}, null, 2));
