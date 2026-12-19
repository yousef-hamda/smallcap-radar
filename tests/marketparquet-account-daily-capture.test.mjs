import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {
  captureMarketParquetDailyWindow,
  validateCaptureWindow,
} from '../research/marketparquet-account-daily-capture.mjs';

const NOW = new Date('2026-10-31T12:00:00.000Z');
const CAPTURED_AT = '2026-10-31T12:00:00.000Z';
const PARQUET = Buffer.from('PAR1abcdPAR1');
const SIGNED_URL = 'https://bucket.r2.cloudflarestorage.com/stock/2026-10-30?signature=private';

function response({status = 200, body = Buffer.alloc(0), url = 'https://marketparquet.com/api/v1', headers = {}} = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    url,
    headers: {get: key => headers[key.toLowerCase()] ?? null},
    body: {cancel: async () => {}},
    arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
  };
}

function manifest(files) {
  return Buffer.from(JSON.stringify({asset_type: 'stock_daily', files}));
}

async function writeApprovedRightsFixture(root, {approved = true, includeProviderConfirmation = true, validProviderConfirmationHash = true} = {}) {
  const snapshotRoot = path.join(root, 'rights-snapshots');
  await fs.mkdir(snapshotRoot, {recursive: true, mode: 0o700});
  const snapshot = Buffer.from('<html>synthetic provider terms evidence for tests</html>');
  await fs.writeFile(path.join(snapshotRoot, 'marketparquet-license.html'), snapshot, {mode: 0o600});
  const confirmation = Buffer.from('Synthetic provider email confirming local ML rights; test fixture only.');
  await fs.writeFile(path.join(snapshotRoot, 'provider-confirmation.eml'), confirmation, {mode: 0o600});
  const reviewPath = path.join(root, 'rights-review.json');
  const reviewedAt = '2026-10-31T12:00:00.000Z';
  const review = {
    provider: 'MarketParquet',
    product: 'free_account',
    providerWrittenConfirmation: true,
    ...(includeProviderConfirmation ? {
      providerConfirmationEvidence: {
        source: 'Synthetic provider email fixture; does not assert real provider rights.',
        snapshotRef: 'provider-confirmation.eml',
        snapshotSha256: createHash('sha256').update(validProviderConfirmationHash ? confirmation : Buffer.from('different artifact')).digest('hex'),
        capturedAt: '2026-10-30T12:00:00.000Z',
      },
    } : {}),
    permissions: {
      localModelTraining: true,
      persistentLocalStorage: true,
      retentionOfDerivedWeights: true,
      rawRedistribution: false,
    },
    dataRights: {
      sourceReviews: [{
        source: 'MarketParquet free-account stock_daily',
        researchUse: true,
        machineLearningTraining: true,
        license: 'Synthetic test fixture; asserts nothing about real provider rights.',
        evidence: 'Synthetic fixture exercising local review validation only.',
        licenseEvidence: {
          url: 'https://marketparquet.com/license',
          snapshotRef: 'marketparquet-license.html',
          snapshotSha256: createHash('sha256').update(snapshot).digest('hex'),
          capturedAt: '2026-10-30T12:00:00.000Z',
        },
        review: {
          status: approved ? 'approved' : 'pending',
          reviewer: 'synthetic-test-reviewer',
          reviewedAt,
          scope: 'Synthetic test fixture only; no legal conclusion.',
          evidence: 'Synthetic fixture exercising local review validation only.',
        },
      }],
    },
  };
  await fs.writeFile(reviewPath, JSON.stringify(review), {mode: 0o600});
  await fs.chmod(reviewPath, 0o600);
  return {rightsReviewPath: reviewPath, rightsSnapshotRoot: snapshotRoot};
}

test('free-account capture window is real, ordered, and bounded to one year', () => {
  assert.deepEqual(validateCaptureWindow({start: '2025-11-01', end: '2026-10-31', now: NOW}), {
    start: '2025-11-01', end: '2026-10-31',
  });
  assert.throws(() => validateCaptureWindow({start: '2025-10-31', end: '2026-10-31', now: NOW}), /cannot exceed 365/);
  assert.throws(() => validateCaptureWindow({start: '2026-11-01', end: '2026-10-31', now: NOW}), /start must not be after end/);
  assert.throws(() => validateCaptureWindow({start: '2026-10-01', end: '2026-11-01', now: NOW}), /future/);
  assert.throws(() => validateCaptureWindow({start: '2026-02-30', end: '2026-10-31', now: NOW}), /real/);
});

test('capture requires a local API key before making any request', async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'marketparquet-no-key-'));
  let requestCount = 0;
  try {
    await assert.rejects(captureMarketParquetDailyWindow({
      start: '2026-10-30', end: '2026-10-31', outputRoot: path.join(temporary, 'private'),
      fetchImpl: async () => { requestCount += 1; throw new Error('must not run'); }, now: NOW, capturedAt: CAPTURED_AT,
    }), /API key is required/);
    assert.equal(requestCount, 0);
    await assert.rejects(fs.stat(path.join(temporary, 'private')));
  } finally {
    await fs.rm(temporary, {recursive: true, force: true});
  }
});

test('missing or unapproved pinned rights review fails before network or output creation', async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'marketparquet-rights-gate-'));
  let requestCount = 0;
  const outputRoot = path.join(temporary, 'private');
  const {rightsReviewPath, rightsSnapshotRoot} = await writeApprovedRightsFixture(temporary, {approved: false});
  try {
    const args = {
      start: '2026-10-30', end: '2026-10-31', outputRoot,
      apiKey: 'private-test-api-key',
      fetchImpl: async () => { requestCount += 1; throw new Error('must not run'); },
      now: NOW, capturedAt: CAPTURED_AT, rightsSnapshotRoot,
    };
    await assert.rejects(captureMarketParquetDailyWindow(args), /pinned human-reviewed .* confirmation is required/);
    await assert.rejects(captureMarketParquetDailyWindow({...args, rightsReviewPath}), /not approved/);
    assert.equal(requestCount, 0);
    await assert.rejects(fs.stat(outputRoot));
  } finally {
    await fs.rm(temporary, {recursive: true, force: true});
  }
});

test('separate provider-written confirmation artifact is required and its hash is checked before capture', async () => {
  for (const scenario of ['missing-confirmation', 'changed-confirmation-hash']) {
    const temporary = await fs.mkdtemp(path.join(os.tmpdir(), `marketparquet-${scenario}-`));
    let requestCount = 0;
    const outputRoot = path.join(temporary, 'private');
    const rights = await writeApprovedRightsFixture(temporary, {
      includeProviderConfirmation: scenario !== 'missing-confirmation',
      validProviderConfirmationHash: scenario !== 'changed-confirmation-hash',
    });
    try {
      await assert.rejects(captureMarketParquetDailyWindow({
        start: '2026-10-30', end: '2026-10-31', outputRoot,
        apiKey: 'private-test-api-key', ...rights,
        fetchImpl: async () => { requestCount += 1; throw new Error('must not run'); },
        now: NOW, capturedAt: CAPTURED_AT,
      }), scenario === 'missing-confirmation' ? /provider-written confirmation evidence/ : /confirmation.*SHA-256|SHA-256.*confirmation/i);
      assert.equal(requestCount, 0);
      await assert.rejects(fs.stat(outputRoot));
    } finally {
      await fs.rm(temporary, {recursive: true, force: true});
    }
  }
});

test('rights snapshots with public permissions are rejected before capture', async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'marketparquet-rights-permissions-'));
  const rights = await writeApprovedRightsFixture(temporary);
  let requestCount = 0;
  try {
    await fs.chmod(path.join(rights.rightsSnapshotRoot, 'provider-confirmation.eml'), 0o644);
    await assert.rejects(captureMarketParquetDailyWindow({
      start: '2026-10-30', end: '2026-10-31', outputRoot: path.join(temporary, 'private'),
      apiKey: 'private-test-api-key', fetchImpl: async () => { requestCount += 1; throw new Error('must not run'); },
      now: NOW, capturedAt: CAPTURED_AT, ...rights,
    }), /snapshot must be private/);
    assert.equal(requestCount, 0);
    await assert.rejects(fs.stat(path.join(temporary, 'private')));
  } finally {
    await fs.rm(temporary, {recursive: true, force: true});
  }
});

test('rights review cannot predate its pinned provider response', async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'marketparquet-rights-chronology-'));
  const rights = await writeApprovedRightsFixture(temporary);
  let requestCount = 0;
  try {
    const review = JSON.parse(await fs.readFile(rights.rightsReviewPath, 'utf8'));
    review.providerConfirmationEvidence.capturedAt = '2026-10-31T12:00:01.000Z';
    await fs.writeFile(rights.rightsReviewPath, JSON.stringify(review), {mode: 0o600});
    await assert.rejects(captureMarketParquetDailyWindow({
      start: '2026-10-30', end: '2026-10-31', outputRoot: path.join(temporary, 'private'),
      apiKey: 'private-test-api-key', fetchImpl: async () => { requestCount += 1; throw new Error('must not run'); },
      now: NOW, capturedAt: CAPTURED_AT, ...rights,
    }), /review predates its pinned confirmation evidence/);
    assert.equal(requestCount, 0);
    await assert.rejects(fs.stat(path.join(temporary, 'private')));
  } finally {
    await fs.rm(temporary, {recursive: true, force: true});
  }
});

test('capture stores hashed files privately and never stores API or signed URLs', async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'marketparquet-capture-'));
  const rights = await writeApprovedRightsFixture(temporary);
  const calls = [];
  const apiKey = 'private-test-api-key';
  const fetchImpl = async (url, options) => {
    calls.push({url: String(url), options});
    if (String(url).includes('/manifest/')) {
      return response({body: manifest([{date: '2026-10-30', file_size_bytes: PARQUET.length, download_url: SIGNED_URL}])});
    }
    return response({body: PARQUET, url: SIGNED_URL, headers: {'content-length': String(PARQUET.length)}});
  };
  try {
    const result = await captureMarketParquetDailyWindow({
      start: '2026-10-30', end: '2026-10-31', outputRoot: path.join(temporary, 'private'),
      apiKey, fetchImpl, now: NOW, capturedAt: CAPTURED_AT, ...rights,
    });
    assert.equal(result.manifest.admission.trainingEligible, false);
    assert.equal(result.manifest.rights.status, 'CONFIRMED_BY_PINNED_PROVIDER_WRITTEN_SCOPE_REVIEW');
    assert.equal(result.manifest.rights.scope, 'Synthetic test fixture only; no legal conclusion.');
    assert.equal(result.manifest.files.length, 1);
    assert.equal(result.manifest.files[0].sha256, '8c6a9ace673836af7a1ec6c520792fd27efbcaf61e3fce50352a507ce8832d0b');
    assert.equal(calls.length, 2);
    assert.equal(calls[0].options.headers.Authorization, `Bearer ${apiKey}`);
    assert.equal(calls[1].options.headers.Authorization, undefined);
    assert.ok(!JSON.stringify(result.manifest).includes(apiKey));
    assert.ok(!JSON.stringify(result.manifest).includes('signature=private'));
    const fileStat = await fs.stat(path.join(result.directory, '2026-10-30.parquet'));
    assert.equal(fileStat.mode & 0o777, 0o600);
    const outputDirs = await fs.readdir(path.join(temporary, 'private'));
    assert.deepEqual(outputDirs, ['2026-10-31T12-00-00-000Z']);
  } finally {
    await fs.rm(temporary, {recursive: true, force: true});
  }
});

test('partial download failure removes staging and publishes no manifest', async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'marketparquet-failure-'));
  const rights = await writeApprovedRightsFixture(temporary);
  const fetchImpl = async url => String(url).includes('/manifest/')
    ? response({body: manifest([{date: '2026-10-30', file_size_bytes: PARQUET.length, download_url: SIGNED_URL}])})
    : response({status: 503, body: Buffer.from('temporary unavailable'), url: SIGNED_URL});
  try {
    await assert.rejects(captureMarketParquetDailyWindow({
      start: '2026-10-30', end: '2026-10-31', outputRoot: path.join(temporary, 'private'),
      apiKey: 'private-test-api-key', fetchImpl, now: NOW, capturedAt: CAPTURED_AT, ...rights,
    }), /HTTP 503/);
    assert.deepEqual(await fs.readdir(path.join(temporary, 'private')), []);
  } finally {
    await fs.rm(temporary, {recursive: true, force: true});
  }
});

test('unexpected manifest download hosts are rejected before fetching them', async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'marketparquet-host-'));
  const rights = await writeApprovedRightsFixture(temporary);
  let requestCount = 0;
  const fetchImpl = async () => {
    requestCount += 1;
    return response({body: manifest([{date: '2026-10-30', file_size_bytes: PARQUET.length, download_url: 'https://evil.example/file'}])});
  };
  try {
    await assert.rejects(captureMarketParquetDailyWindow({
      start: '2026-10-30', end: '2026-10-31', outputRoot: path.join(temporary, 'private'),
      apiKey: 'private-test-api-key', fetchImpl, now: NOW, capturedAt: CAPTURED_AT, ...rights,
    }), /unexpected download host/);
    assert.equal(requestCount, 1);
    assert.deepEqual(await fs.readdir(path.join(temporary, 'private')), []);
  } finally {
    await fs.rm(temporary, {recursive: true, force: true});
  }
});

test('invalid Parquet and mismatched sizes fail closed without a success manifest', async () => {
  for (const scenario of ['not-parquet', 'wrong-size']) {
    const temporary = await fs.mkdtemp(path.join(os.tmpdir(), `marketparquet-${scenario}-`));
    const rights = await writeApprovedRightsFixture(temporary);
    const body = scenario === 'not-parquet' ? Buffer.from('not a parquet file') : PARQUET;
    const fetchImpl = async url => String(url).includes('/manifest/')
      ? response({body: manifest([{date: '2026-10-30', file_size_bytes: scenario === 'wrong-size' ? PARQUET.length + 1 : body.length, download_url: SIGNED_URL}])})
      : response({body, url: SIGNED_URL});
    try {
      await assert.rejects(captureMarketParquetDailyWindow({
        start: '2026-10-30', end: '2026-10-31', outputRoot: path.join(temporary, 'private'),
        apiKey: 'private-test-api-key', fetchImpl, now: NOW, capturedAt: CAPTURED_AT, ...rights,
      }));
      assert.deepEqual(await fs.readdir(path.join(temporary, 'private')), []);
    } finally {
      await fs.rm(temporary, {recursive: true, force: true});
    }
  }
});

test('manifest with duplicate dates or wrong asset type is rejected', async () => {
  const duplicateDates = [
    {date: '2026-10-30', file_size_bytes: PARQUET.length, download_url: SIGNED_URL},
    {date: '2026-10-30', file_size_bytes: PARQUET.length, download_url: SIGNED_URL},
  ];
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'marketparquet-manifest-'));
  const rights = await writeApprovedRightsFixture(temporary);
  try {
    await assert.rejects(captureMarketParquetDailyWindow({
      start: '2026-10-30', end: '2026-10-31', outputRoot: path.join(temporary, 'duplicate'),
      apiKey: 'private-test-api-key', fetchImpl: async () => response({body: manifest(duplicateDates)}), now: NOW, capturedAt: CAPTURED_AT, ...rights,
    }), /duplicate date/);
    await assert.rejects(captureMarketParquetDailyWindow({
      start: '2026-10-30', end: '2026-10-31', outputRoot: path.join(temporary, 'asset'),
      apiKey: 'private-test-api-key', fetchImpl: async () => response({body: Buffer.from(JSON.stringify({asset_type: 'futures_daily', files: []}))}), now: NOW, capturedAt: CAPTURED_AT, ...rights,
    }), /schema/);
  } finally {
    await fs.rm(temporary, {recursive: true, force: true});
  }
});
