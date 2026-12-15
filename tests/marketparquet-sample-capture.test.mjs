import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {captureMarketParquetSample, readBoundedParquetBody, validateSampleDates} from '../research/marketparquet-sample-capture.mjs';

const NOW = new Date('2026-10-28T12:00:00.000Z');
const CAPTURED = '2026-10-28T12:00:01.123Z';
const parquet = Buffer.concat([Buffer.from('PAR1'), Buffer.from('test parquet bytes'), Buffer.from('PAR1')]);
const response = (bytes = parquet, status = 200, url = 'https://abc.r2.cloudflarestorage.com/file?signature=secret') => ({
  ok: status >= 200 && status < 300,
  status,
  url,
  headers: new Headers({'content-type': 'application/vnd.apache.parquet', 'content-length': String(bytes.length)}),
  body: new ReadableStream({start(controller) { controller.enqueue(bytes); controller.close(); }}),
});

test('MarketParquet sample dates are strict, unique, bounded and within the public sample window', () => {
  assert.deepEqual(validateSampleDates(['2026-10-26', '2026-10-24'], {now: NOW}), ['2026-10-24', '2026-10-26']);
  assert.deepEqual(validateSampleDates(['2026-10-18'], {now: NOW}), ['2026-10-18']);
  for (const dates of [[], Array(8).fill('2026-10-26'), ['2026-02-30'], ['2026-10-26', '2026-10-26'], ['2026-10-29'], ['2026-10-13']]) {
    assert.throws(() => validateSampleDates(dates, {now: NOW}));
  }
});

test('capture stores valid Parquet immutably with hashes and a fail-closed research-only manifest', async () => {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'marketparquet-capture-'));
  const outputRoot = path.join(parent, 'not-yet-created');
  const requested = [];
  const result = await captureMarketParquetSample({
    dates: ['2026-10-26', '2026-10-24'], outputRoot, now: NOW, capturedAt: CAPTURED,
    fetchImpl: async url => { requested.push(url); return response(); },
  });
  assert.equal(requested.length, 2);
  assert(requested[0].endsWith('/2026-10-24.parquet'));
  assert(requested[1].endsWith('/2026-10-26.parquet'));
  assert.equal(result.manifest.status, 'PROSPECTIVE_PRICE_CAPTURE_QUARANTINED');
  assert.equal(result.manifest.admission.trainingEligible, false);
  assert.equal(result.manifest.source.finalUrlsStored, false);
  assert.equal((await fs.stat(result.directory)).mode & 0o777, 0o700);
  for (const file of result.manifest.files) {
    const bytes = await fs.readFile(file.path);
    assert.equal(bytes.length, parquet.length);
    assert.equal(file.sha256, createHash('sha256').update(bytes).digest('hex'));
    assert.equal((await fs.stat(file.path)).mode & 0o777, 0o600);
  }
  assert.equal((await fs.readFile(result.manifestPath, 'utf8')).includes('signature=secret'), false);
  await assert.rejects(captureMarketParquetSample({dates: ['2026-10-26'], outputRoot, now: NOW, capturedAt: CAPTURED, fetchImpl: async () => response()}));
  await fs.rm(parent, {recursive: true, force: true});
});

test('capture rejects HTML, untrusted redirect destinations and provider failures without leaving partial artifacts', async () => {
  for (const badResponse of [
    response(Buffer.from('<html>not a parquet response</html>')),
    response(parquet, 200, 'https://example.com/file.parquet'),
    response(parquet, 403),
  ]) {
    const outputRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'marketparquet-capture-reject-'));
    await assert.rejects(captureMarketParquetSample({dates: ['2026-10-26'], outputRoot, now: NOW, capturedAt: CAPTURED, fetchImpl: async () => badResponse}));
    assert.deepEqual(await fs.readdir(outputRoot), []);
    await fs.rm(outputRoot, {recursive: true, force: true});
  }
});

test('bounded Parquet reader stops an oversized streamed body before buffering it fully', async () => {
  const oversized = {
    url: 'https://marketparquet.com/download',
    headers: new Headers(),
    body: new ReadableStream({start(controller) { controller.enqueue(Buffer.from('PAR1-oversized-PAR1')); controller.close(); }}),
  };
  await assert.rejects(readBoundedParquetBody(oversized, '2026-10-26', 8), /maximum permitted size/);
  const declaredOversized = response(parquet);
  declaredOversized.headers = new Headers({'content-length': String(50 * 1024 * 1024 + 1)});
  await assert.rejects(readBoundedParquetBody(declaredOversized, '2026-10-26'), /maximum permitted size/);
});

test('capture timestamp must be a real UTC instant rather than a regex-shaped date', async () => {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'marketparquet-timestamp-'));
  await assert.rejects(captureMarketParquetSample({dates: ['2026-10-26'], outputRoot: parent, now: NOW, capturedAt: '2026-02-30T12:00:01.123Z', fetchImpl: async () => response()}), /real UTC ISO timestamp/);
  assert.deepEqual(await fs.readdir(parent), []);
  await fs.rm(parent, {recursive: true, force: true});
});
