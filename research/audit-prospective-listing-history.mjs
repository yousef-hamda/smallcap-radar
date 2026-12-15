import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {gunzipSync} from 'node:zlib';
import {buildProspectiveListingHistory} from './prospective-listing-history.mjs';
import {immutableCaptureReference} from './current-listing-crosswalk.mjs';

const manifestPath = process.argv[2];
if (!manifestPath) throw new Error('Usage: node research/audit-prospective-listing-history.mjs HISTORY.json.manifest.json');
const root = path.resolve(new URL('..', import.meta.url).pathname);
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const artifactPath = manifest.output.path;
const bytes = fs.readFileSync(artifactPath);
const hash = (value) => createHash('sha256').update(value).digest('hex');
assert.equal(manifest.status, 'PROSPECTIVE_LISTING_HISTORY_BUILT');
assert.equal(hash(bytes), manifest.output.sha256);
assert.equal(bytes.length, manifest.output.bytes);
const artifact = JSON.parse(bytes.toString('utf8'));
assert.deepEqual(artifact.inputs, manifest.inputs);
assert.deepEqual(artifact.counts, manifest.counts);
assert.equal(artifact.captureCount, manifest.inputs.length);
assert.equal(artifact.counts.confirmedDelistings, 0);
assert.equal(artifact.counts.resolvedTerminalPayoffs, 0);

const captures = [];
for (const input of manifest.inputs) {
  assert.equal(hash(fs.readFileSync(input.path)), input.outputSha256, `crosswalk archive hash for ${input.captureId}`);
  assert.equal(hash(fs.readFileSync(`${input.path}.manifest.json`)), input.manifestSha256, `crosswalk manifest hash for ${input.captureId}`);
  const auditScript = path.join(root, 'research/audit-current-listing-crosswalk.mjs');
  const verified = spawnSync(process.execPath, [auditScript, input.path], {encoding: 'utf8'});
  assert.equal(verified.status, 0, `crosswalk failed its own audit: ${verified.stderr || verified.stdout}`);
  assert.equal(JSON.parse(verified.stdout).status, 'CURRENT_LISTING_CROSSWALK_AUDIT_PASSED');
  const crosswalk = JSON.parse(fs.readFileSync(`${input.path}.manifest.json`, 'utf8'));
  const rows = gunzipSync(fs.readFileSync(input.path)).toString('utf8').trimEnd().split('\n').map((line) => JSON.parse(line));
  const captureId = immutableCaptureReference(crosswalk);
  assert.equal(captureId, input.captureId);
  captures.push({captureId, generatedAt: crosswalk.generatedAt, rows});
}
const expected = buildProspectiveListingHistory(captures);
const expectedArtifact = {...expected, inputs: [...manifest.inputs].sort((a, b) => Date.parse(captures.find((c) => c.captureId === a.captureId).generatedAt) - Date.parse(captures.find((c) => c.captureId === b.captureId).generatedAt))};
assert.deepEqual(artifact, expectedArtifact, 'history must replay deterministically from its complete capture set');
console.log(JSON.stringify({status: 'PROSPECTIVE_LISTING_HISTORY_AUDIT_PASSED', captureCount: artifact.captureCount, counts: artifact.counts, outputSha256: manifest.output.sha256}, null, 2));
