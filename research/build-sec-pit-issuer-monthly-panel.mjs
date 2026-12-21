#!/usr/bin/env node
/** Build an issuer-only monthly as-of panel from audited SEC feature events. */
import fs from 'node:fs/promises';
import {createReadStream, createWriteStream} from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {createGunzip, createGzip} from 'node:zlib';
import {createInterface} from 'node:readline';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {fileURLToPath} from 'node:url';
import {SEC_PIT_METRIC_IDS} from './sec-pit-feature-state.mjs';
import {resolveIssuerMonthlyRows, latestCompleteSourceMonth, SEC_PIT_MONTHLY_MAX_AGE_DAYS, SEC_PIT_MONTHLY_PANEL_SCHEMA} from './sec-pit-monthly-panel.mjs';

const sha256File = async file => {
  const digest = crypto.createHash('sha256');
  for await (const chunk of createReadStream(file)) digest.update(chunk);
  return digest.digest('hex');
};

async function verifyEventInput(input) {
  const manifestPath = `${input}.manifest.json`;
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  if (manifest.status !== 'SEC_PIT_ISSUER_FEATURE_EVENTS_BUILT' || manifest.schemaVersion !== 'sec-pit-issuer-feature-state-v1') throw new Error('input is not a completed SEC PIT event artifact');
  const output = manifest.output ?? {};
  const stat = await fs.stat(input);
  if (stat.size !== output.bytes || await sha256File(input) !== output.sha256) throw new Error('event gzip size/hash does not match its manifest');
  if (!manifest.dateRange?.firstAsOf || !manifest.dateRange?.lastAsOf || !Number.isSafeInteger(manifest.counts?.emittedStateEvents)
    || !Number.isSafeInteger(manifest.counts?.issuerCiksWithFacts) || !Number.isSafeInteger(manifest.counts?.issuerCiksWithStateEvents)) throw new Error('event manifest lacks complete counts or date range');
  const inputManifestPath = manifest.input?.sourceManifest;
  if (typeof inputManifestPath !== 'string' || !inputManifestPath) throw new Error('event manifest lacks its source archive manifest path');
  if (await sha256File(inputManifestPath) !== manifest.inputManifestSha256) throw new Error('pinned Company Facts source manifest changed');
  const sourceManifest = JSON.parse(await fs.readFile(inputManifestPath, 'utf8'));
  if (sourceManifest.status !== 'SEC_COMPANYFACTS_ARCHIVE_VERIFIED' || sourceManifest.output?.sha256 !== manifest.input?.sha256) throw new Error('event source does not match its verified Company Facts manifest');
  for (const builder of Object.values(manifest.builders ?? {})) {
    if (!builder.path || !builder.sha256 || await sha256File(builder.path) !== builder.sha256) throw new Error(`event builder source changed: ${builder.path ?? 'unknown'}`);
  }
  return {manifestPath, manifest, sourceManifestPath: inputManifestPath, sourceManifest};
}

function assertMonth(value) {
  if (typeof value !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(value)) throw new TypeError('throughMonth must be YYYY-MM');
  return value;
}

function monthIsAfter(left, right) { return left.slice(0, 4) > right.slice(0, 4) || (left.slice(0, 4) === right.slice(0, 4) && left.slice(5, 7) > right.slice(5, 7)); }

export async function buildIssuerMonthlyPanel({input, output, throughMonth} = {}) {
  if (typeof input !== 'string' || !input.trim() || typeof output !== 'string' || !output.trim()) throw new TypeError('input and output paths are required');
  if (!output.endsWith('.jsonl.gz')) throw new TypeError('output path must end in .jsonl.gz');
  const inputPath = path.resolve(input), outputPath = path.resolve(output), manifestPath = `${outputPath}.manifest.json`;
  const parent = path.dirname(outputPath);
  await fs.mkdir(parent, {recursive: true});
  const lockPath = `${outputPath}.lock`;
  const lock = await fs.open(lockPath, 'wx', 0o600).catch(error => {
    if (error.code === 'EEXIST') throw new Error(`monthly panel build already running: ${lockPath}`);
    throw error;
  });
  const nonce = crypto.randomUUID();
  const temporaryOutput = `${outputPath}.${nonce}.part`;
  const temporaryManifest = `${manifestPath}.${nonce}.part`;
  let manifestPublished = false, outputPublished = false;
  try {
    try { await fs.access(outputPath); throw new Error(`refusing to overwrite existing panel: ${outputPath}`); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    try { await fs.access(manifestPath); throw new Error(`refusing to overwrite existing manifest: ${manifestPath}`); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const verified = await verifyEventInput(inputPath);
    const latestCompleteMonth = latestCompleteSourceMonth(verified.manifest.dateRange.lastAsOf);
    const cutoffMonth = assertMonth(throughMonth ?? latestCompleteMonth);
    if (monthIsAfter(cutoffMonth, latestCompleteMonth)) throw new Error(`throughMonth ${cutoffMonth} exceeds latest complete source month ${latestCompleteMonth}`);
    if (cutoffMonth < verified.manifest.dateRange.firstAsOf.slice(0, 7)) throw new Error('throughMonth precedes the first event month');

    const counters = {eventsRead: 0, rowsWritten: 0, issuerCiks: new Set(), eventCiksSeen: 0, cutoffPolicyHashes: new Set(), previousPanelKey: '', firstMonth: null, lastMonth: null, metrics: Object.fromEntries(SEC_PIT_METRIC_IDS.map(metric => [metric, {current: 0, stale: 0, missing: 0, conflict: 0}]))};
    const recordsHash = crypto.createHash('sha256');
    let currentCik = null, issuerEvents = [], previousCik = 0, previousAsOf = '';
    async function* panelLines() {
      const source = createInterface({input: createReadStream(inputPath).pipe(createGunzip()), crlfDelay: Infinity});
      for await (const line of source) {
        if (!line) continue;
        let event;
        try { event = JSON.parse(line); } catch (error) { throw new Error(`invalid JSON in event stream at event ${counters.eventsRead + 1}`, {cause: error}); }
        counters.eventsRead += 1;
        if (!Number.isSafeInteger(event.cik) || event.cik <= 0 || typeof event.asOf !== 'string') throw new Error(`invalid CIK or asOf at event ${counters.eventsRead}`);
        if (event.cik < previousCik || (event.cik === previousCik && event.asOf <= previousAsOf)) throw new Error(`event stream is not ordered at event ${counters.eventsRead}`);
        previousCik = event.cik;
        previousAsOf = event.asOf;
        if (currentCik !== null && event.cik !== currentCik) {
          counters.eventCiksSeen += 1;
          for (const row of resolveIssuerMonthlyRows(issuerEvents, cutoffMonth)) {
            const panelKey = `${String(row.cik).padStart(10, '0')}:${row.month}`;
            if (panelKey <= counters.previousPanelKey) throw new Error(`monthly panel key is duplicated or unordered: ${panelKey}`);
            counters.previousPanelKey = panelKey;
            const encoded = Buffer.from(JSON.stringify(row) + '\n');
            recordsHash.update(encoded);
            counters.rowsWritten += 1;
            counters.issuerCiks.add(row.cik);
            counters.cutoffPolicyHashes.add(row.cutoffPolicyHash);
            counters.firstMonth = counters.firstMonth ?? row.month;
            counters.lastMonth = row.month;
            for (const metric of SEC_PIT_METRIC_IDS) counters.metrics[metric][row.metrics[metric].freshnessStatus] += 1;
            yield encoded;
          }
          issuerEvents = [];
        }
        currentCik = event.cik;
        issuerEvents.push(event);
      }
      if (issuerEvents.length) {
        counters.eventCiksSeen += 1;
        for (const row of resolveIssuerMonthlyRows(issuerEvents, cutoffMonth)) {
          const panelKey = `${String(row.cik).padStart(10, '0')}:${row.month}`;
          if (panelKey <= counters.previousPanelKey) throw new Error(`monthly panel key is duplicated or unordered: ${panelKey}`);
          counters.previousPanelKey = panelKey;
          const encoded = Buffer.from(JSON.stringify(row) + '\n');
          recordsHash.update(encoded);
          counters.rowsWritten += 1;
          counters.issuerCiks.add(row.cik);
          counters.cutoffPolicyHashes.add(row.cutoffPolicyHash);
          counters.firstMonth = counters.firstMonth ?? row.month;
          counters.lastMonth = row.month;
          for (const metric of SEC_PIT_METRIC_IDS) counters.metrics[metric][row.metrics[metric].freshnessStatus] += 1;
          yield encoded;
        }
      }
    }

    await pipeline(Readable.from(panelLines()), createGzip({level: 1, mtime: 0}), createWriteStream(temporaryOutput, {flags: 'wx'}));
    if (counters.eventsRead !== verified.manifest.counts.emittedStateEvents) throw new Error(`read ${counters.eventsRead} events; manifest records ${verified.manifest.counts.emittedStateEvents}`);
    if (counters.eventCiksSeen !== verified.manifest.counts.issuerCiksWithStateEvents) throw new Error(`read ${counters.eventCiksSeen} issuer CIK timelines; manifest records ${verified.manifest.counts.issuerCiksWithStateEvents}`);
    if (!counters.rowsWritten) throw new Error('monthly issuer panel contains no rows');
    if (counters.cutoffPolicyHashes.size !== 1) throw new Error(`expected exactly one shared cutoff policy hash; got ${counters.cutoffPolicyHashes.size}`);
    const outputStat = await fs.stat(temporaryOutput);
    const result = {
      status: 'SEC_PIT_ISSUER_MONTHLY_PANEL_BUILT_NOT_STOCK_TRAINING_DATA',
      generatedAt: new Date().toISOString(),
      schemaVersion: SEC_PIT_MONTHLY_PANEL_SCHEMA,
      grain: 'one issuer CIK per complete calendar month from first known feature event through the requested cutoff month',
      source: {
        eventArtifact: {path: inputPath, bytes: (await fs.stat(inputPath)).size, sha256: verified.manifest.output.sha256, manifestPath: verified.manifestPath, manifestSha256: await sha256File(verified.manifestPath)},
        companyFactsArchive: {path: verified.manifest.input.path, sha256: verified.manifest.input.sha256, manifestPath: verified.sourceManifestPath, manifestSha256: verified.manifest.inputManifestSha256},
        eventReplayAudit: 'Source event artifact was independently replay-audited before this build; see the dated ML plan record.',
      },
      freshnessPolicy: {maxAgeDaysByMetric: SEC_PIT_MONTHLY_MAX_AGE_DAYS, rule: 'metric value becomes status=stale and value=null after 183 days from conservative availability; policy is fixed before model evaluation'},
      cutoffPolicyHash: [...counters.cutoffPolicyHashes][0],
      dateRange: {firstMonth: counters.firstMonth, lastMonth: counters.lastMonth, throughMonth: cutoffMonth, sourceLastEventAsOf: verified.manifest.dateRange.lastAsOf, latestCompleteSourceMonth: latestCompleteMonth},
      counts: {
        sourceEventsRead: counters.eventsRead,
        sourceEventIssuerCiks: counters.eventCiksSeen,
        panelRows: counters.rowsWritten,
        issuerCiks: counters.issuerCiks.size,
        issuerCiksSkippedNoEventBeforeCutoff: counters.eventCiksSeen - counters.issuerCiks.size,
        issuerCiksWithFactsButNoStateEvents: verified.manifest.counts.issuerCiksWithFacts - verified.manifest.counts.issuerCiksWithStateEvents,
        duplicateCikMonthKeys: 0,
        metricStatusByPanelRow: counters.metrics,
      },
      rights: verified.manifest.rights,
      limitations: [
        'Issuer CIK is not a permanent listed-security identity and does not establish historical listing membership.',
        'The event inputs come from a single current Company Facts snapshot, not preserved contemporaneous archive vintages; filing-level historical values require source-document or independent-dataset verification.',
        'FSDS is not joined per metric/accession/context in this panel. Same-SEC cross-representation comparisons remain a separate consistency audit, not independent source validation.',
        'This panel has no tickers, share-class identifiers, market prices, dividends, corporate actions, terminal proceeds, benchmark outcomes, grades, labels, stock scores, or ML-training eligibility.',
        'The artifact is for local research. Review embedded third-party filing content and intended redistribution separately; this builder is not a legal determination.',
      ],
      output: {path: outputPath, bytes: outputStat.size, sha256: await sha256File(temporaryOutput), recordsSha256: recordsHash.digest('hex')},
      builders: {
        panelBuilder: {path: fileURLToPath(import.meta.url), sha256: await sha256File(fileURLToPath(import.meta.url))},
        resolver: {path: fileURLToPath(new URL('./sec-pit-feature-state.mjs', import.meta.url)), sha256: await sha256File(fileURLToPath(new URL('./sec-pit-feature-state.mjs', import.meta.url)))},
        monthlyResolver: {path: fileURLToPath(new URL('./sec-pit-monthly-panel.mjs', import.meta.url)), sha256: await sha256File(fileURLToPath(new URL('./sec-pit-monthly-panel.mjs', import.meta.url)))},
      },
      trainingEligible: false,
    };
    await fs.writeFile(temporaryManifest, JSON.stringify(result, null, 2) + '\n', {flag: 'wx'});
    await fs.link(temporaryManifest, manifestPath);
    manifestPublished = true;
    await fs.link(temporaryOutput, outputPath);
    outputPublished = true;
    await fs.unlink(temporaryManifest);
    await fs.unlink(temporaryOutput);
    return result;
  } catch (error) {
    if (outputPublished) await fs.unlink(outputPath).catch(() => {});
    if (manifestPublished) await fs.unlink(manifestPath).catch(() => {});
    await fs.unlink(temporaryManifest).catch(() => {});
    await fs.unlink(temporaryOutput).catch(() => {});
    throw error;
  } finally {
    await lock.close().catch(() => {});
    await fs.unlink(lockPath).catch(() => {});
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = Object.fromEntries(process.argv.slice(2).reduce((all, value, index, values) => value.startsWith('--') ? [...all, [value.slice(2), values[index + 1]]] : all, []));
  if (!args.input || !args.output) {
    console.error('Usage: node research/build-sec-pit-issuer-monthly-panel.mjs --input EVENTS.jsonl.gz --output PANEL.jsonl.gz [--through-month YYYY-MM]');
    process.exit(2);
  }
  const result = await buildIssuerMonthlyPanel({input: args.input, output: args.output, throughMonth: args['through-month']});
  console.log(JSON.stringify(result, null, 2));
}
