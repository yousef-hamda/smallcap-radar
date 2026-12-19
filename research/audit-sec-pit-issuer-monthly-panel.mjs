#!/usr/bin/env node
/** Full deterministic replay audit for an issuer-only monthly PIT panel. */
import fs from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {createGunzip} from 'node:zlib';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {SEC_PIT_METRIC_IDS} from './sec-pit-feature-state.mjs';
import {resolveIssuerMonthlyRows, SEC_PIT_MONTHLY_PANEL_SCHEMA} from './sec-pit-monthly-panel.mjs';

async function sha256File(file) {
  const digest = crypto.createHash('sha256');
  for await (const chunk of createReadStream(file)) digest.update(chunk);
  return digest.digest('hex');
}

export async function auditIssuerMonthlyPanel({input} = {}) {
  if (typeof input !== 'string' || !input.trim()) throw new TypeError('input path is required');
  const panelPath = path.resolve(input), panelManifestPath = `${panelPath}.manifest.json`;
  const panelManifest = JSON.parse(await fs.readFile(panelManifestPath, 'utf8'));
  if (panelManifest.status !== 'SEC_PIT_ISSUER_MONTHLY_PANEL_BUILT_NOT_STOCK_TRAINING_DATA'
    || panelManifest.schemaVersion !== SEC_PIT_MONTHLY_PANEL_SCHEMA || panelManifest.trainingEligible !== false) throw new Error('panel manifest has an invalid status/schema/training gate');
  const panelOutput = panelManifest.output ?? {};
  if (panelOutput.path !== panelPath || (await fs.stat(panelPath)).size !== panelOutput.bytes || await sha256File(panelPath) !== panelOutput.sha256) throw new Error('panel output bytes/hash do not match its manifest');

  const eventPath = panelManifest.source?.eventArtifact?.path;
  const eventManifestPath = panelManifest.source?.eventArtifact?.manifestPath;
  if (!eventPath || !eventManifestPath) throw new Error('panel manifest lacks pinned event input');
  const eventManifest = JSON.parse(await fs.readFile(eventManifestPath, 'utf8'));
  if (eventManifest.status !== 'SEC_PIT_ISSUER_FEATURE_EVENTS_BUILT'
    || await sha256File(eventManifestPath) !== panelManifest.source.eventArtifact.manifestSha256
    || await sha256File(eventPath) !== panelManifest.source.eventArtifact.sha256) throw new Error('pinned event source or its manifest changed');
  if (eventManifest.output?.sha256 !== panelManifest.source.eventArtifact.sha256
    || eventManifest.output?.bytes !== panelManifest.source.eventArtifact.bytes) throw new Error('panel event-source pin does not match event manifest');
  const sourceManifestPath = panelManifest.source?.companyFactsArchive?.manifestPath;
  const sourceManifest = JSON.parse(await fs.readFile(sourceManifestPath, 'utf8'));
  if (await sha256File(sourceManifestPath) !== panelManifest.source.companyFactsArchive.manifestSha256
    || sourceManifest.status !== 'SEC_COMPANYFACTS_ARCHIVE_VERIFIED'
    || sourceManifest.output?.sha256 !== panelManifest.source.companyFactsArchive.sha256) throw new Error('pinned Company Facts manifest changed or is invalid');
  for (const builder of Object.values(panelManifest.builders ?? {})) {
    if (!builder.path || !builder.sha256 || await sha256File(builder.path) !== builder.sha256) throw new Error(`monthly panel builder source changed: ${builder.path ?? 'unknown'}`);
  }

  const actualStream = createInterface({input: createReadStream(panelPath).pipe(createGunzip()), crlfDelay: Infinity});
  const actual = actualStream[Symbol.asyncIterator]();
  const recordsHash = crypto.createHash('sha256');
  const issuerCiks = new Set();
  const metricCounts = Object.fromEntries(SEC_PIT_METRIC_IDS.map(metric => [metric, {current: 0, stale: 0, missing: 0, conflict: 0}]));
  let rows = 0, events = 0, eventCiks = 0, currentCik = null, eventGroup = [], previousCik = 0, previousAsOf = '';
  const cutoffMonth = panelManifest.dateRange?.throughMonth;
  if (typeof cutoffMonth !== 'string' || panelManifest.dateRange.latestCompleteSourceMonth !== cutoffMonth) throw new Error('panel cutoff is not the latest complete source month recorded in its manifest');

  async function compareGroup() {
    if (!eventGroup.length) return;
    eventCiks += 1;
    for (const expectedRow of resolveIssuerMonthlyRows(eventGroup, cutoffMonth)) {
      const next = await actual.next();
      if (next.done) throw new Error(`panel ends before expected CIK/month ${expectedRow.cik}/${expectedRow.month}`);
      let parsed;
      try { parsed = JSON.parse(next.value); } catch (error) { throw new Error(`panel contains invalid JSON at row ${rows + 1}`, {cause: error}); }
      const expectedLine = JSON.stringify(expectedRow);
      if (next.value !== expectedLine) throw new Error(`panel row ${rows + 1} differs from a full replay (${expectedRow.cik}/${expectedRow.month})`);
      const encoded = Buffer.from(next.value + '\n');
      recordsHash.update(encoded);
      rows += 1;
      issuerCiks.add(parsed.cik);
      for (const metric of SEC_PIT_METRIC_IDS) metricCounts[metric][parsed.metrics[metric].freshnessStatus] += 1;
    }
  }

  try {
    const source = createInterface({input: createReadStream(eventPath).pipe(createGunzip()), crlfDelay: Infinity});
    for await (const line of source) {
      if (!line) continue;
      const event = JSON.parse(line);
      events += 1;
      if (event.cik < previousCik || (event.cik === previousCik && event.asOf <= previousAsOf)) throw new Error(`pinned event source ordering failed at event ${events}`);
      previousCik = event.cik;
      previousAsOf = event.asOf;
      if (currentCik !== null && event.cik !== currentCik) {
        await compareGroup();
        eventGroup = [];
      }
      currentCik = event.cik;
      eventGroup.push(event);
    }
    await compareGroup();
    if (!(await actual.next()).done) throw new Error('panel contains rows not produced by the pinned event replay');
  } finally {
    actualStream.close();
  }
  if (events !== eventManifest.counts?.emittedStateEvents || eventCiks !== eventManifest.counts?.issuerCiksWithStateEvents) throw new Error('event replay counts differ from the source manifest');
  if (rows !== panelManifest.counts?.panelRows || issuerCiks.size !== panelManifest.counts?.issuerCiks) throw new Error('panel counts differ from the panel manifest');
  if (panelManifest.counts?.duplicateCikMonthKeys !== 0) throw new Error('panel manifest reports duplicate CIK/month keys');
  if (recordsHash.digest('hex') !== panelOutput.recordsSha256) throw new Error('uncompressed panel record hash mismatch');
  if (JSON.stringify(metricCounts) !== JSON.stringify(panelManifest.counts.metricStatusByPanelRow)) throw new Error('metric status coverage differs from panel manifest');
  return {
    status: 'SEC_PIT_ISSUER_MONTHLY_PANEL_REPLAY_AUDIT_PASSED',
    rows,
    issuerCiks: issuerCiks.size,
    sourceEvents: events,
    sourceEventIssuerCiks: eventCiks,
    throughMonth: cutoffMonth,
    outputSha256: panelOutput.sha256,
    recordsSha256: panelOutput.recordsSha256,
    cutoffPolicyHash: panelManifest.cutoffPolicyHash,
    metricStatusByPanelRow: metricCounts,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2), inputIndex = args.indexOf('--input');
  const input = inputIndex >= 0 ? args[inputIndex + 1] : null;
  if (!input) {
    console.error('Usage: node research/audit-sec-pit-issuer-monthly-panel.mjs --input PANEL.jsonl.gz');
    process.exit(2);
  }
  console.log(JSON.stringify(await auditIssuerMonthlyPanel({input}), null, 2));
}
