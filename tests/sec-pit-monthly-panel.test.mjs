import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {gzipSync, gunzipSync} from 'node:zlib';
import {createHash} from 'node:crypto';
import {SEC_PIT_METRIC_IDS} from '../research/sec-pit-feature-state.mjs';
import {latestCompleteSourceMonth, resolveIssuerMonthlyRows} from '../research/sec-pit-monthly-panel.mjs';
import {buildIssuerMonthlyPanel} from '../research/build-sec-pit-issuer-monthly-panel.mjs';
import {auditIssuerMonthlyPanel} from '../research/audit-sec-pit-issuer-monthly-panel.mjs';

const sha256 = value => createHash('sha256').update(value).digest('hex');
function state(cik, asOf, value) {
  const periodEnd = `${asOf.slice(0, 4)}-01-01`;
  const metrics = Object.fromEntries(SEC_PIT_METRIC_IDS.map(metric => [metric, {
    status: 'available', value, unit: metric === 'sharesOutstanding' ? 'shares' : 'USD',
    availableAt: asOf, periodEnd, sources: [{taxonomy: 'us-gaap', tag: metric, unit: metric === 'sharesOutstanding' ? 'shares' : 'USD', form: '10-Q', accession: '0000000001-20-000001', filedDate: asOf.slice(0, 10), availableAtConservativeUtc: asOf, periodEnd}],
  }]));
  return {schemaVersion: 'sec-pit-issuer-feature-state-v1', cik, asOf, metrics};
}
function gzipJsonl(rows) { return gzipSync(Buffer.from(rows.map(row => JSON.stringify(row)).join('\n') + '\n'), {level: 1, mtime: 0}); }

test('monthly issuer panel uses each cutoff state and applies the fixed freshness policy', () => {
  const events = [state(100, '2020-01-02T12:00:00Z', 1), state(100, '2020-04-02T12:00:00Z', 2)];
  const rows = resolveIssuerMonthlyRows(events, '2020-10');
  assert.equal(rows.length, 10);
  assert.equal(rows[0].month, '2020-01');
  assert.equal(rows[0].asOf, '2020-01-31T23:59:59.000Z');
  assert.equal(rows[0].metrics.revenue.value, 1);
  assert.equal(rows[2].sourceStateAsOf, '2020-01-02T12:00:00Z');
  assert.equal(rows[3].sourceStateAsOf, '2020-04-02T12:00:00Z');
  assert.equal(rows[3].metrics.revenue.value, 2);
  assert.equal(rows.at(-1).metrics.revenue.status, 'stale');
  assert.equal(rows.at(-1).metrics.revenue.value, null);
  assert.equal(rows.at(-1).metrics.revenue.freshnessStatus, 'stale');
  assert.equal(rows.at(-1).fsdsCorroboration, 'not-joined-per-fact');
  assert.equal('symbol' in rows[0], false);
  assert.equal('securityId' in rows[0], false);
});

test('monthly cutoff excludes later events and only emits complete source months', () => {
  const events = [state(100, '2020-01-02T12:00:00Z', 1), state(100, '2020-04-02T12:00:00Z', 2)];
  const rows = resolveIssuerMonthlyRows(events, '2020-03');
  assert.equal(rows.length, 3);
  assert(rows.every(row => row.sourceStateAsOf === '2020-01-02T12:00:00Z'));
  assert.equal(latestCompleteSourceMonth('2026-10-24T12:00:00Z'), '2026-09');
  assert.equal(latestCompleteSourceMonth('2026-10-31T12:00:00Z'), '2026-10');
  assert.throws(() => resolveIssuerMonthlyRows(events, '2020-13'), /valid calendar month/);
  assert.throws(() => latestCompleteSourceMonth('2020-02-30T12:00:00Z'), /real UTC timestamp/);
});

test('monthly panel file builder pins inputs, emits a non-training manifest and refuses overwrite', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sec-pit-monthly-panel-'));
  const archivePath = path.join(dir, 'companyfacts.zip');
  const archiveBytes = Buffer.from('synthetic source archive');
  await fs.writeFile(archivePath, archiveBytes);
  const sourceManifestPath = `${archivePath}.manifest.json`;
  await fs.writeFile(sourceManifestPath, JSON.stringify({status: 'SEC_COMPANYFACTS_ARCHIVE_VERIFIED', output: {sha256: sha256(archiveBytes)}}));
  const sourceManifestHash = sha256(await fs.readFile(sourceManifestPath));
  const eventsPath = path.join(dir, 'events.jsonl.gz');
  const eventBytes = gzipJsonl([state(100, '2020-01-02T12:00:00Z', 1), state(100, '2020-04-02T12:00:00Z', 2), state(200, '2020-02-02T12:00:00Z', 3)]);
  await fs.writeFile(eventsPath, eventBytes);
  const selectionBuilderPath = new URL('../research/build-sec-pit-issuer-fundamentals.py', import.meta.url).pathname;
  const historyBuilderPath = new URL('../research/build-sec-pit-issuer-feature-events.py', import.meta.url).pathname;
  const eventManifest = {
    status: 'SEC_PIT_ISSUER_FEATURE_EVENTS_BUILT', schemaVersion: 'sec-pit-issuer-feature-state-v1',
    input: {path: archivePath, sha256: sha256(archiveBytes), sourceManifest: sourceManifestPath}, inputManifestSha256: sourceManifestHash,
    output: {bytes: eventBytes.length, sha256: sha256(eventBytes)}, counts: {emittedStateEvents: 3, issuerCiksWithFacts: 3, issuerCiksWithStateEvents: 2},
    dateRange: {firstAsOf: '2020-01-02T12:00:00Z', lastAsOf: '2020-04-02T12:00:00Z'},
    builders: {historyBuilder: {path: historyBuilderPath, sha256: sha256(await fs.readFile(historyBuilderPath))}, selectionBuilder: {path: selectionBuilderPath, sha256: sha256(await fs.readFile(selectionBuilderPath))}},
    rights: {status: 'synthetic test fixture'},
  };
  await fs.writeFile(`${eventsPath}.manifest.json`, JSON.stringify(eventManifest));
  const outputPath = path.join(dir, 'monthly.jsonl.gz');
  const built = await buildIssuerMonthlyPanel({input: eventsPath, output: outputPath});
  assert.equal(built.status, 'SEC_PIT_ISSUER_MONTHLY_PANEL_BUILT_NOT_STOCK_TRAINING_DATA');
  assert.equal(built.trainingEligible, false);
  assert.equal(built.dateRange.throughMonth, '2020-03');
  assert.equal(built.counts.sourceEventsRead, 3);
  assert.equal(built.counts.panelRows, 5);
  assert.equal(built.counts.issuerCiks, 2);
  assert.equal(built.counts.issuerCiksWithFactsButNoStateEvents, 1);
  assert.equal(built.counts.duplicateCikMonthKeys, 0);
  const gzipOutput = await fs.readFile(outputPath);
  assert.equal(sha256(gzipOutput), built.output.sha256);
  const parsed = gunzipSync(gzipOutput).toString('utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(parsed.map(row => `${row.cik}:${row.month}`), ['100:2020-01', '100:2020-02', '100:2020-03', '200:2020-02', '200:2020-03']);
  const audited = await auditIssuerMonthlyPanel({input: outputPath});
  assert.equal(audited.status, 'SEC_PIT_ISSUER_MONTHLY_PANEL_REPLAY_AUDIT_PASSED');
  assert.equal(audited.rows, 5);
  assert.equal(audited.cutoffPolicyHash, built.cutoffPolicyHash);
  const savedBytes = await fs.readFile(outputPath);
  const corrupted = Buffer.from(savedBytes); corrupted[corrupted.length - 1] ^= 1;
  await fs.writeFile(outputPath, corrupted);
  await assert.rejects(() => auditIssuerMonthlyPanel({input: outputPath}), /panel output bytes\/hash/);
  await fs.writeFile(outputPath, savedBytes);
  await assert.rejects(() => buildIssuerMonthlyPanel({input: eventsPath, output: outputPath}), /refusing to overwrite existing panel/);
});
