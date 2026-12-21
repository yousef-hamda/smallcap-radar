import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {validateSourceRights} from './source-rights.mjs';
import {verifySourceRightsSnapshots} from './source-rights-artifacts.mjs';

const API_ROOT = 'https://marketparquet.com/api/v1';
const LICENSE_URL = 'https://marketparquet.com/license';
const TERMS_URL = 'https://marketparquet.com/terms';
const MAX_WINDOW_DAYS = 365;
const MAX_FILES = 260;
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_CAPTURE_BYTES = 200 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 8 * 1024 * 1024;
const ALLOWED_DOWNLOAD_HOSTS = new Set(['marketparquet.com']);
const REQUIRED_RIGHTS_SOURCE = 'MarketParquet free-account stock_daily';

function allowedDownloadHost(hostname) {
  return ALLOWED_DOWNLOAD_HOSTS.has(hostname) || hostname.endsWith('.r2.cloudflarestorage.com');
}

const sha256 = value => createHash('sha256').update(value).digest('hex');

function isCalendarDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function dateOrdinal(value) {
  return Date.parse(`${value}T00:00:00.000Z`);
}

function safeCaptureId(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)
      || new Date(value).toISOString() !== value) {
    throw new Error('capturedAt must be an ISO UTC timestamp with milliseconds');
  }
  return value;
}

export function validateCaptureWindow({start, end, now = new Date()}) {
  if (!isCalendarDate(start) || !isCalendarDate(end)) throw new Error('start and end must be real YYYY-MM-DD dates');
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  if (dateOrdinal(start) > dateOrdinal(end)) throw new Error('start must not be after end');
  if (dateOrdinal(end) > today) throw new Error('end must not be in the future');
  if ((dateOrdinal(end) - dateOrdinal(start)) / 86_400_000 >= MAX_WINDOW_DAYS) {
    throw new Error(`Free sample window cannot exceed ${MAX_WINDOW_DAYS} inclusive calendar days`);
  }
  return {start, end};
}

function validateManifestEntries(files, {start, end}) {
  if (!Array.isArray(files) || files.length < 1 || files.length > MAX_FILES) {
    throw new Error(`Provider manifest must contain 1–${MAX_FILES} daily files`);
  }
  const dates = new Set();
  const validated = files.map((file, index) => {
    if (!file || !isCalendarDate(file.date) || file.date < start || file.date > end) {
      throw new Error(`Manifest file ${index} has an invalid or out-of-window date`);
    }
    if (dates.has(file.date)) throw new Error(`Manifest contains duplicate date ${file.date}`);
    dates.add(file.date);
    if (!Number.isSafeInteger(file.file_size_bytes) || file.file_size_bytes <= 0 || file.file_size_bytes > MAX_FILE_BYTES) {
      throw new Error(`${file.date}: invalid or excessive provider file size`);
    }
    if (typeof file.download_url !== 'string') throw new Error(`${file.date}: missing download URL`);
    let downloadUrl;
    try {
      downloadUrl = new URL(file.download_url, API_ROOT);
    } catch {
      throw new Error(`${file.date}: malformed download URL`);
    }
    if (downloadUrl.protocol !== 'https:' || !allowedDownloadHost(downloadUrl.hostname)) {
      throw new Error(`${file.date}: unexpected download host`);
    }
    return {date: file.date, expectedBytes: file.file_size_bytes, downloadUrl: downloadUrl.toString()};
  });
  return validated.sort((a, b) => a.date.localeCompare(b.date));
}

async function boundedBytes(response, {date, maxBytes, requireParquet = false}) {
  if (!response?.ok) {
    await response?.body?.cancel?.().catch(() => {});
    throw new Error(`${date}: provider request failed with HTTP ${response?.status ?? 'unknown'}`);
  }
  const declared = response.headers?.get?.('content-length');
  if (declared && /^\d+$/.test(declared) && Number(declared) > maxBytes) {
    await response.body?.cancel?.().catch(() => {});
    throw new Error(`${date}: response exceeds configured size limit`);
  }
  let bytes;
  if (response.body?.getReader) {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const {done, value} = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel('response exceeded configured size limit');
          throw new Error(`${date}: response exceeds configured size limit`);
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock();
    }
    bytes = Buffer.concat(chunks, total);
  } else if (typeof response.arrayBuffer === 'function') {
    bytes = Buffer.from(await response.arrayBuffer());
  } else {
    throw new Error(`${date}: response has no bounded binary reader`);
  }
  if (bytes.length > maxBytes) throw new Error(`${date}: response exceeds configured size limit`);
  if (requireParquet && (bytes.length < 12 || bytes.subarray(0, 4).toString('ascii') !== 'PAR1' || bytes.subarray(-4).toString('ascii') !== 'PAR1')) {
    throw new Error(`${date}: download is not a complete Parquet file`);
  }
  return bytes;
}

function validateFinalDownloadUrl(responseUrl, date) {
  let parsed;
  try { parsed = new URL(responseUrl); } catch { throw new Error(`${date}: response did not expose a valid final download URL`); }
  if (parsed.protocol !== 'https:' || !allowedDownloadHost(parsed.hostname)) {
    throw new Error(`${date}: redirected to an unapproved download host`);
  }
}

async function readRightsConfirmation(rightsReviewPath, rightsSnapshotRoot) {
  if (typeof rightsReviewPath !== 'string' || !rightsReviewPath.trim()) {
    throw new Error('A pinned human-reviewed MarketParquet free-tier rights confirmation is required before any account request');
  }
  const reviewPath = path.resolve(rightsReviewPath);
  let reviewStat;
  try { reviewStat = await fs.lstat(reviewPath); }
  catch { throw new Error('The pinned MarketParquet rights review file is missing'); }
  if (reviewStat.isSymbolicLink() || !reviewStat.isFile() || (reviewStat.mode & 0o077) !== 0 || reviewStat.size > 1024 * 1024) {
    throw new Error('Rights review must be a private, regular local file no larger than 1 MiB');
  }
  let review;
  try { review = JSON.parse(await fs.readFile(reviewPath, 'utf8')); }
  catch { throw new Error('Rights review file is not valid JSON'); }
  if (review?.provider !== 'MarketParquet' || review?.product !== 'free_account'
      || review?.providerWrittenConfirmation !== true
      || review?.permissions?.localModelTraining !== true
      || review?.permissions?.persistentLocalStorage !== true
      || review?.permissions?.retentionOfDerivedWeights !== true
      || review?.permissions?.rawRedistribution !== false) {
    throw new Error('Rights review must confirm free-tier local ML, persistent storage, derived-weight retention, and no raw redistribution');
  }
  const dataRights = review?.dataRights;
  const references = [REQUIRED_RIGHTS_SOURCE];
  const errors = validateSourceRights(dataRights, references, 'MarketParquet free-account capture');
  if (errors.length) throw new Error(`Rights review is not approved: ${errors.join('; ')}`);
  const confirmation = review?.providerConfirmationEvidence;
  if (typeof confirmation?.source !== 'string' || !confirmation.source.trim()
      || typeof confirmation?.capturedAt !== 'string'
      || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(confirmation.capturedAt)
      || !Number.isFinite(Date.parse(confirmation.capturedAt))
      || new Date(confirmation.capturedAt).toISOString() !== confirmation.capturedAt
      || typeof confirmation?.snapshotRef !== 'string' || !/^[a-f0-9]{64}$/i.test(confirmation?.snapshotSha256 ?? '')) {
    throw new Error('A separately pinned provider-written confirmation evidence artifact is required');
  }
  const sourceReview = dataRights.sourceReviews.find(item => item.source === REQUIRED_RIGHTS_SOURCE);
  if (Date.parse(confirmation.capturedAt) > Date.parse(sourceReview.review.reviewedAt)) {
    throw new Error('Provider confirmation review predates its pinned confirmation evidence');
  }
  const snapshotAudit = await verifySourceRightsSnapshots([dataRights], {
    snapshotRoot: rightsSnapshotRoot,
    additionalEvidence: [{source: 'MarketParquet free-tier provider-written confirmation', ...confirmation}],
    requirePrivateSnapshots: true,
  });
  if (snapshotAudit.status !== 'VERIFIED' || snapshotAudit.verifiedSources !== 2 || snapshotAudit.errors.length) {
    throw new Error(`Pinned provider confirmation bytes failed verification: ${snapshotAudit.errors.join('; ') || snapshotAudit.status}`);
  }
  return {
    source: REQUIRED_RIGHTS_SOURCE,
    status: 'CONFIRMED_BY_PINNED_PROVIDER_WRITTEN_SCOPE_REVIEW',
    scope: sourceReview.review.scope,
    reviewer: sourceReview.review.reviewer,
    reviewedAt: sourceReview.review.reviewedAt,
    license: sourceReview.license,
    licenseEvidence: sourceReview.licenseEvidence,
    providerWrittenConfirmation: true,
    providerConfirmationEvidence: confirmation,
    permissions: {
      localModelTraining: true,
      persistentLocalStorage: true,
      retentionOfDerivedWeights: true,
      rawRedistribution: false,
    },
  };
}

/** Download a bounded free-account daily window to private local storage.
 * The output is always quarantined from the production Opportunity learner.
 */
export async function captureMarketParquetDailyWindow({
  start,
  end,
  outputRoot,
  apiKey,
  rightsReviewPath,
  rightsSnapshotRoot = path.resolve('.local-data/research/source-rights'),
  fetchImpl = fetch,
  sleepImpl = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)),
  now = new Date(),
  capturedAt = new Date().toISOString(),
}) {
  const window = validateCaptureWindow({start, end, now});
  if (typeof outputRoot !== 'string' || !outputRoot.trim()) throw new Error('An explicit local output directory is required');
  if (typeof apiKey !== 'string' || apiKey.length < 8 || /[\r\n]/.test(apiKey)) throw new Error('A valid MarketParquet API key is required');
  safeCaptureId(capturedAt);
  const approvedRights = await readRightsConfirmation(rightsReviewPath, rightsSnapshotRoot);

  const captureId = capturedAt.replace(/[:.]/g, '-');
  outputRoot = path.resolve(outputRoot);
  await fs.mkdir(outputRoot, {recursive: true, mode: 0o700});
  await fs.chmod(outputRoot, 0o700);
  const stagingDirectory = path.join(outputRoot, `.staging-${captureId}`);
  const finalDirectory = path.join(outputRoot, captureId);
  await fs.mkdir(stagingDirectory, {recursive: false, mode: 0o700});
  await fs.chmod(stagingDirectory, 0o700);

  try {
    const manifestUrl = new URL(`${API_ROOT}/manifest/stock_daily`);
    manifestUrl.searchParams.set('start', start);
    manifestUrl.searchParams.set('end', end);
    let manifestResponse;
    try {
      manifestResponse = await fetchImpl(manifestUrl, {
        headers: {Authorization: `Bearer ${apiKey}`, Accept: 'application/json'},
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw new Error('Provider manifest request failed; no capture was published');
    }
    const manifestBytes = await boundedBytes(manifestResponse, {date: 'manifest', maxBytes: MAX_MANIFEST_BYTES});
    let providerManifest;
    try { providerManifest = JSON.parse(manifestBytes.toString('utf8')); } catch { throw new Error('Provider manifest is not valid JSON'); }
    if (providerManifest?.asset_type !== 'stock_daily' || !Array.isArray(providerManifest.files)) {
      throw new Error('Provider manifest does not match the documented stock_daily schema');
    }
    const entries = validateManifestEntries(providerManifest.files, window);
    const files = [];
    let totalBytes = 0;
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      if (index > 0) await sleepImpl(1_050);
      let response;
      try {
        response = await fetchImpl(entry.downloadUrl, {
          headers: {Accept: 'application/octet-stream'},
          redirect: 'follow',
          signal: AbortSignal.timeout(30_000),
        });
      } catch {
        throw new Error(`${entry.date}: download request failed; no capture was published`);
      }
      validateFinalDownloadUrl(response.url, entry.date);
      const bytes = await boundedBytes(response, {date: entry.date, maxBytes: MAX_FILE_BYTES, requireParquet: true});
      if (bytes.length !== entry.expectedBytes) throw new Error(`${entry.date}: downloaded byte count does not match manifest`);
      totalBytes += bytes.length;
      if (totalBytes > MAX_CAPTURE_BYTES) throw new Error('Capture exceeds the total private-storage limit');
      const filename = `${entry.date}.parquet`;
      await fs.writeFile(path.join(stagingDirectory, filename), bytes, {flag: 'wx', mode: 0o600});
      files.push({date: entry.date, file: filename, bytes: bytes.length, sha256: sha256(bytes)});
    }

    const manifest = {
      status: 'CAPTURED_FREE_SAMPLE_QUARANTINED',
      provider: 'MarketParquet',
      captureId,
      capturedAt,
      query: {assetType: 'stock_daily', start, end, providerReturnedFiles: files.length},
      source: {api: 'https://marketparquet.com/api/v1/manifest/stock_daily', license: LICENSE_URL, terms: TERMS_URL},
      rights: {
        ...approvedRights,
        status: 'CONFIRMED_BY_PINNED_PROVIDER_WRITTEN_SCOPE_REVIEW',
        basis: 'The provider-written confirmation is captured in the private rights snapshot and separately reviewed; the snapshot hash is recorded here. This attestation supports local capture only and does not clear the stock-return training panel.',
      },
      files,
      bytes: totalBytes,
      sourceClaims: {
        priceBasis: 'split-adjusted OHLCV; cash dividends excluded',
        delistedSymbols: 'provider says delisted tickers are retained through their last trading day and use a -DELISTED suffix',
        barAccuracy: 'not independently cross-validated by this capture tool',
      },
      admission: {
        trainingEligible: false,
        productionEligible: false,
        status: 'QUARANTINED_PENDING_INDEPENDENT_ROW_QA_AND_OUTCOME_REVIEW',
        reasons: [
          'Provider-written permission is recorded as a reviewed assertion, but the retained snapshot audit does not independently establish authenticity or legal scope.',
          'A one-year price-only panel is below the project history, time-split, and issuer-heldout evaluation requirements.',
          'Cash dividends are excluded and delisted rows do not include verified shareholder proceeds or complete terminal outcomes.',
          'Ticker strings and the provider suffix are not yet bound to an independently verified permanent security identity and point-in-time issuer mapping.',
          'A second independent source and row-level methodology replay are required before outcome labels are admitted.',
          'Price bars alone do not supply the point-in-time fundamental and qualitative factors used by the main Opportunity adviser.',
        ],
      },
    };
    await fs.writeFile(path.join(stagingDirectory, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, {flag: 'wx', mode: 0o600});
    await fs.chmod(path.join(stagingDirectory, 'manifest.json'), 0o600);
    await fs.rename(stagingDirectory, finalDirectory);
    return {directory: finalDirectory, manifestPath: path.join(finalDirectory, 'manifest.json'), manifest};
  } catch (error) {
    await fs.rm(stagingDirectory, {recursive: true, force: true});
    throw error;
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    process.stdout.write('Usage: MARKETPARQUET_API_KEY=... node research/marketparquet-account-daily-capture.mjs START_DATE END_DATE --rights-review PATH [--output DIR]\nRequires a pinned human-reviewed provider confirmation before any account-tier request. Captures <=365 days privately and never admits data to the production learner.\n');
    return;
  }
  const [start, end, ...options] = args;
  let outputRoot = path.resolve('.local-data/market/marketparquet-account-daily');
  let rightsReviewPath;
  for (let index = 0; index < options.length; index += 1) {
    if (options[index] === '--output' && options[index + 1]) outputRoot = path.resolve(options[++index]);
    else if (options[index] === '--rights-review' && options[index + 1]) rightsReviewPath = path.resolve(options[++index]);
    else throw new Error('Expected --rights-review PATH and optional --output DIR');
  }
  const apiKey = process.env.MARKETPARQUET_API_KEY;
  const result = await captureMarketParquetDailyWindow({start, end, outputRoot, apiKey, rightsReviewPath});
  process.stdout.write(`${JSON.stringify({directory: result.directory, manifest: result.manifestPath, dates: result.manifest.query.providerReturnedFiles, bytes: result.manifest.bytes, trainingEligible: false}, null, 2)}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  main().catch(error => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
