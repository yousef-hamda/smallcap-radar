import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';

const DAY_MS = 86_400_000;
const MAX_DATES = 7;
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const MAX_SAMPLE_CALENDAR_DAYS = 14;
const SOURCE_URL = 'https://marketparquet.com/api/data/download/stock_daily';
const LICENSE_URL = 'https://marketparquet.com/license';

function strictDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function validateSampleDates(values, {now = new Date()} = {}) {
  if (!Array.isArray(values) || values.length < 1 || values.length > MAX_DATES) {
    throw new Error(`Supply between 1 and ${MAX_DATES} explicit free-sample dates`);
  }
  const dates = [...values];
  if (dates.some(value => !strictDate(value))) throw new Error('Every sample date must be a real YYYY-MM-DD calendar date');
  if (new Set(dates).size !== dates.length) throw new Error('Sample dates must be unique');
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  for (const value of dates) {
    const instant = Date.parse(`${value}T00:00:00.000Z`);
    if (instant > today) throw new Error(`Future sample date is not allowed: ${value}`);
    if (today - instant > MAX_SAMPLE_CALENDAR_DAYS * DAY_MS) throw new Error(`Date is outside the bounded public-sample window: ${value}`);
  }
  return dates.sort();
}

function validateFinalUrl(finalUrl, date) {
  if (!finalUrl) throw new Error(`${date}: response did not expose its final URL`);
  const parsed = new URL(finalUrl);
  const host = parsed.hostname;
  if (parsed.protocol !== 'https:' || (host !== 'marketparquet.com' && !host.endsWith('.r2.cloudflarestorage.com'))) {
    throw new Error(`${date}: unexpected download host ${host}`);
  }
}

export async function readBoundedParquetBody(response, date, maxBytes = MAX_FILE_BYTES) {
  try {
    validateFinalUrl(response.url, date);
  } catch (error) {
    await response.body?.cancel().catch(() => {});
    throw error;
  }
  const declared = response.headers?.get?.('content-length');
  if (declared && /^\d+$/.test(declared) && Number(declared) > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`${date}: Parquet response exceeds the maximum permitted size`);
  }
  if (!response.body?.getReader) throw new Error(`${date}: download response has no readable binary stream`);
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel('Parquet response exceeds maximum size');
        throw new Error(`${date}: Parquet response exceeds the maximum permitted size`);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = Buffer.concat(chunks, size);
  if (bytes.length < 12 || bytes.subarray(0, 4).toString('ascii') !== 'PAR1' || bytes.subarray(-4).toString('ascii') !== 'PAR1') {
    throw new Error(`${date}: response is not a complete Parquet file`);
  }
  return bytes;
}

function strictCaptureTimestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false;
  const instant = Date.parse(value);
  return Number.isFinite(instant) && new Date(instant).toISOString() === value;
}

const sha256 = value => createHash('sha256').update(value).digest('hex');

/** Store only the explicitly published, no-account sample. This does not validate
 * the provider's rows, security identities, corporate actions, or delisting payoffs.
 */
export async function captureMarketParquetSample({dates, outputRoot, fetchImpl = fetch, now = new Date(), capturedAt = new Date().toISOString()}) {
  const orderedDates = validateSampleDates(dates, {now});
  if (typeof outputRoot !== 'string' || !outputRoot.trim()) throw new Error('An explicit local output directory is required');
  if (!strictCaptureTimestamp(capturedAt)) throw new Error('capturedAt must be a real UTC ISO timestamp with milliseconds');
  const captureId = capturedAt.replace(/[:.]/g, '-');
  if (!/^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z$/.test(captureId)) throw new Error('capturedAt must be a valid UTC ISO timestamp');
  outputRoot = path.resolve(outputRoot);
  const directory = path.join(outputRoot, captureId);
  await fs.mkdir(outputRoot, {recursive: true, mode: 0o700});
  await fs.mkdir(directory, {recursive: false, mode: 0o700});
  await fs.chmod(directory, 0o700);
  const files = [];
  try {
    for (const date of orderedDates) {
      const url = `${SOURCE_URL}/${date}.parquet`;
      const response = await fetchImpl(url, {signal: AbortSignal.timeout(30_000), redirect: 'follow'});
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new Error(`${date}: provider returned HTTP ${response.status}; no partial capture manifest was written`);
      }
      const bytes = await readBoundedParquetBody(response, date);
      const filename = `${date}.parquet`;
      const filePath = path.join(directory, filename);
      await fs.writeFile(filePath, bytes, {flag: 'wx', mode: 0o600});
      await fs.chmod(filePath, 0o600);
      files.push({date, path: filePath, bytes: bytes.length, sha256: sha256(bytes), responseContentType: response.headers?.get?.('content-type') ?? null});
    }
    const manifest = {
      status: 'PROSPECTIVE_PRICE_CAPTURE_QUARANTINED',
      provider: 'MarketParquet',
      captureId,
      capturedAt,
      source: {url: SOURCE_URL, licenseUrl: LICENSE_URL, finalUrlsStored: false},
      files,
      claimsNotIndependentlyVerified: {
        universe: 'provider says US stock daily bars, including delisted symbols',
        priceBasis: 'provider says split-adjusted; cash dividends are excluded',
        noAccountWindow: 'provider says the newest seven daily files are public without signup',
      },
      admission: {
        trainingEligible: false,
        status: 'quarantined_pending_schema_identity_rights_and_outcome_validation',
        reasons: [
          'This capture does not establish historical listing membership or permanent security identity.',
          'The bars exclude cash dividends and do not establish complete terminal shareholder proceeds.',
          'The capture is a short prospective sample, not the learner minimum history.',
          'Provider accuracy and stated delisted-symbol coverage still require independent validation.',
        ],
      },
    };
    const manifestPath = path.join(directory, 'manifest.json');
    await fs.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, {flag: 'wx', mode: 0o600});
    await fs.chmod(manifestPath, 0o600);
    return {directory, manifestPath, manifest};
  } catch (error) {
    await fs.rm(directory, {recursive: true, force: true});
    throw error;
  }
}

async function main() {
  const args = process.argv.slice(2);
  let outputRoot = path.resolve('.local-data/market/marketparquet-free-sample');
  const dates = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--output') {
      outputRoot = path.resolve(args[++index] ?? '');
      if (!args[index]) throw new Error('--output needs a directory');
    } else if (args[index] === '--help' || args[index] === '-h') {
      process.stdout.write('Usage: node research/marketparquet-sample-capture.mjs YYYY-MM-DD [YYYY-MM-DD ...] [--output DIR]\nCaptures at most seven explicit dates from MarketParquet\'s public no-account sample. Stores private raw files and a quarantine manifest under .local-data by default.\n');
      return;
    } else dates.push(args[index]);
  }
  const result = await captureMarketParquetSample({dates, outputRoot});
  process.stdout.write(`${JSON.stringify({directory: result.directory, manifest: result.manifestPath, files: result.manifest.files.map(({date, bytes, sha256: digest}) => ({date, bytes, sha256: digest})), trainingEligible: false}, null, 2)}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  main().catch(error => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
