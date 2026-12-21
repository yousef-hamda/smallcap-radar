import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';

const DEFAULT_REFERENCE = path.resolve('.local-data/references/delist-detection');
const DEFAULT_SNAPSHOTS = path.resolve('.local-data/research/delist-outcome-snapshots');
const SCRIPT_PATH = fileURLToPath(import.meta.url);
const EVENT_BUCKETS = new Set(['merger', 'liquidation', 'compliance_failure', 'unknown', 'bankrupt']);
const PAYOFF_FIELDS = ['terminal_value', 'dlret'];

const sha256 = value => createHash('sha256').update(value).digest('hex');
const nonempty = value => typeof value === 'string' && value.trim() !== '';

function inside(parent, target) {
  const relative = path.relative(parent, target);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

async function assertDirectory(directory, label) {
  const resolved = path.resolve(directory);
  const components = resolved.split(path.sep).filter(Boolean);
  let cursor = path.parse(resolved).root;
  for (const component of components) {
    cursor = path.join(cursor, component);
    const part = await fs.lstat(cursor);
    if (part.isSymbolicLink()) throw new Error(`${label} path contains a symlink: ${cursor}`);
    if (!part.isDirectory()) throw new Error(`${label} path component is not a directory: ${cursor}`);
  }
  const stat = await fs.lstat(resolved);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`${label} must be a real directory (symlinks are rejected)`);
  return resolved;
}

async function assertNoSymlinkPath(directory, label) {
  const resolved = path.resolve(directory);
  const components = resolved.split(path.sep).filter(Boolean);
  let cursor = path.parse(resolved).root;
  for (const component of components) {
    cursor = path.join(cursor, component);
    try {
      const stat = await fs.lstat(cursor);
      if (stat.isSymbolicLink()) throw new Error(`${label} path contains a symlink: ${cursor}`);
      if (!stat.isDirectory()) throw new Error(`${label} path component is not a directory: ${cursor}`);
    } catch (error) {
      if (error.code === 'ENOENT') break;
      throw error;
    }
  }
}

async function listFiles(root, include) {
  const result = [];
  async function walk(directory) {
    const entries = await fs.readdir(directory, {withFileTypes: true});
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const absolute = path.join(directory, entry.name);
      const stat = await fs.lstat(absolute);
      if (stat.isSymbolicLink()) throw new Error(`symlink input rejected: ${absolute}`);
      if (stat.isDirectory()) await walk(absolute);
      else if (stat.isFile() && include(absolute)) result.push(absolute);
      else if (!stat.isFile()) throw new Error(`non-regular input rejected: ${absolute}`);
    }
  }
  await walk(root);
  return result;
}

async function pinFiles(root, files, {capture = false} = {}) {
  const pins = [];
  const contents = new Map();
  for (const absolute of files) {
    const relativePath = path.relative(root, absolute).split(path.sep).join('/');
    if (!inside(root, absolute) || relativePath.startsWith('../')) throw new Error(`input escaped root: ${absolute}`);
    const bytes = await fs.readFile(absolute);
    pins.push({path: relativePath, sizeBytes: bytes.length, sha256: sha256(bytes)});
    if (capture) contents.set(absolute, bytes);
  }
  return capture ? {pins, contents} : pins;
}

function parseCsv(text) {
  const rows = [];
  let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i += 1; }
      else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"' && field === '') quoted = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n') { row.push(field.replace(/\r$/, '')); rows.push(row); row = []; field = ''; }
    else field += ch;
  }
  if (quoted) throw new Error('invalid CSV: unterminated quoted field');
  if (row.length || field.length) { row.push(field.replace(/\r$/, '')); rows.push(row); }
  if (rows.length === 0) return [];
  const headers = rows.shift();
  if (headers.some(header => !header) || new Set(headers).size !== headers.length) throw new Error('invalid CSV headers');
  return rows.filter(values => !(values.length === 1 && values[0] === '')).map((values, index) => {
    if (values.length !== headers.length) throw new Error(`invalid CSV row ${index + 2}: expected ${headers.length} fields, found ${values.length}`);
    return Object.fromEntries(headers.map((header, column) => [header, values[column]]));
  });
}

function csvCell(value) {
  const text = value == null ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function serializeCsv(rows) {
  const headers = ['eventId', 'sourceRowHash', 'sec_id', 'delist_date', 'ticker', 'cik', 'bucket', 'sourceStatus', 'reviewReasons', 'missingPayoffFields', 'dlret_method', 'dlret_confidence', 'payout_source', 'raw_payout_source', 'terminal_value', 'payout_per_share', 'recovery_ratio', 'delist_filing_form', 'delist_filing_date', 'delist_filing_accession', 'review_flags', 'eventVerified', 'trainingEligible'];
  return `${headers.join(',')}\n${rows.map(row => headers.map(header => csvCell(Array.isArray(row[header]) ? row[header].join(';') : row[header])).join(',')).join('\n')}${rows.length ? '\n' : ''}`;
}

function reviewReasons(row) {
  const reasons = [];
  const missing = PAYOFF_FIELDS.filter(key => !nonempty(row[key]));
  // Liquidation and compliance labels require evidence of actual terminal value;
  // a price-only delisting return is not proof of shareholder proceeds.
  if (['liquidation', 'compliance_failure', 'bankrupt'].includes(row.bucket) && !nonempty(row.terminal_value) && !nonempty(row.recovery_ratio)) {
    if (!missing.includes('terminal_value')) missing.push('terminal_value');
    if (!missing.includes('recovery_ratio')) missing.push('recovery_ratio');
  }
  if (row.bucket === 'merger' && !nonempty(row.terminal_value) && !nonempty(row.payout_per_share) && !nonempty(row.stock_ratio)) {
    if (!missing.includes('terminal_value')) missing.push('terminal_value');
    reasons.push('merger_consideration_missing');
  }
  if (row.bucket === 'unknown') reasons.push('event_bucket_unknown');
  if (missing.length) reasons.push('payoff_fields_missing');

  const method = `${row.dlret_method ?? ''} ${row.dlret ?? ''} ${row.review_flags ?? ''}`.toLowerCase();
  if (/assum|shumway|imput|estimate|proxy|default|pending|needs_last|unknown|abstain|par|worthless/.test(method)) reasons.push('payoff_inferred_imputed_or_pending');
  const source = `${row.payout_source ?? ''} ${row.raw_payout_source ?? ''}`.toLowerCase();
  if (/(^|[^a-z])llm([^a-z]|$)/.test(source) || /(?:^|\s)llm[_-]/.test(source)) reasons.push('payout_source_llm');
  if (row.bucket === 'merger' && (nonempty(row.terminal_value) || nonempty(row.payout_per_share) || nonempty(row.stock_ratio))
    && !nonempty(row.payout_source) && !nonempty(row.raw_payout_source)) reasons.push('payout_source_missing');
  if ((row.dlret_confidence ?? '').toLowerCase() === 'low') reasons.push('payoff_low_confidence');
  return {reasons: [...new Set(reasons)].sort(), missing: [...new Set(missing)].sort()};
}

export function makeQueue(csvText) {
  const records = parseCsv(csvText);
  const queue = [];
  records.forEach((row, index) => {
    if (!EVENT_BUCKETS.has((row.bucket ?? '').toLowerCase())) return;
    const {reasons, missing} = reviewReasons(row);
    if (!reasons.length) return;
    const selected = {
      sourceFile: 'delistings.csv', sourceRowNumber: index + 2,
      sec_id: row.sec_id ?? '', delist_date: row.delist_date ?? '', ticker: row.ticker ?? '', cik: row.cik ?? '',
      bucket: row.bucket ?? '',
      sourceStatus: `method=${row.dlret_method || 'missing'};confidence=${row.dlret_confidence || 'missing'};payout_source=${row.payout_source || 'missing'};raw_payout_source=${row.raw_payout_source || 'missing'}`,
      reviewReasons: reasons, missingPayoffFields: missing,
      dlret_method: row.dlret_method ?? '', dlret_confidence: row.dlret_confidence ?? '',
      payout_source: row.payout_source ?? '', raw_payout_source: row.raw_payout_source ?? '',
      terminal_value: row.terminal_value ?? '', payout_per_share: row.payout_per_share ?? '', recovery_ratio: row.recovery_ratio ?? '',
      delist_filing_form: row.delist_filing_form ?? '', delist_filing_date: row.delist_filing_date ?? '',
      delist_filing_accession: row.delist_filing_accession ?? '', review_flags: row.review_flags ?? '',
    };
    const sourceRowHash = sha256(JSON.stringify(selected));
    queue.push({eventId: sha256(`delist-review-v1\0${sourceRowHash}`), sourceRowHash, ...selected, eventVerified: false, trainingEligible: false});
  });
  return queue.sort((a, b) => a.eventId.localeCompare(b.eventId));
}

function summarizeOutput(csvText, scorecard, runManifest) {
  const rows = parseCsv(csvText);
  const window = scorecard?.window;
  const inWindow = window ? rows.filter(row => nonempty(row.delist_date) && row.delist_date >= window.start && row.delist_date <= window.end) : [];
  const missing = Object.fromEntries(['terminal_value', 'payout_per_share', 'recovery_ratio', 'dlret'].map(field => [field, rows.filter(row => !nonempty(row[field])).length]));
  return {
    outputRunContext: {
      asOf: runManifest?.as_of ?? null,
      codeVersion: runManifest?.code_version ?? null,
      delistingsCsvRows: rows.length,
      distinctSecurityIds: new Set(rows.map(row => row.sec_id).filter(nonempty)).size,
      rowsDatedWithinScorecardWindow: inWindow.length,
      missingPayoffFieldCounts: missing,
    },
    scorecardContext: {
      asOf: scorecard?.as_of ?? null,
      window: window ?? null,
      D_cases: scorecard?.metrics?.['D.cases'] ?? null,
      R2_endings: scorecard?.metrics?.['R2.endings'] ?? null,
      L1_securities: scorecard?.metrics?.['L1.securities'] ?? null,
    },
    rowCountComparison: {
      currentOutputRows: rows.length,
      currentOutputRowsWithinScorecardWindow: inWindow.length,
      scorecardR2Endings: scorecard?.metrics?.['R2.endings'] ?? null,
      differenceWithinWindowMinusScorecard: Number.isFinite(scorecard?.metrics?.['R2.endings']) ? inWindow.length - scorecard.metrics['R2.endings'] : null,
      contextsAreSameRun: false,
      note: 'Output and scorecard are reported as separate artifact contexts; this arithmetic is diagnostic only and does not assert same-run reconciliation.',
    },
  };
}

async function writeExclusive(file, data) {
  await fs.mkdir(path.dirname(file), {recursive: true});
  const handle = await fs.open(file, 'wx', 0o600);
  try { await handle.writeFile(data); await handle.sync(); } finally { await handle.close(); }
}

async function existingSnapshotMatches(destination, manifest) {
  try {
    const saved = JSON.parse(await fs.readFile(path.join(destination, 'manifest.json'), 'utf8'));
    if (saved.snapshotId !== manifest.snapshotId || saved.queueSha256 !== manifest.queueSha256
      || JSON.stringify(saved.sourceInputs) !== JSON.stringify(manifest.sourceInputs)
      || JSON.stringify(saved.utility) !== JSON.stringify(manifest.utility)
      || JSON.stringify(saved.artifactContexts) !== JSON.stringify(manifest.artifactContexts)) return false;
    for (const file of [...saved.outputSnapshot, {path: 'review-queue.csv', sha256: saved.queueSha256, sizeBytes: saved.queueSizeBytes}]) {
      const bytes = await fs.readFile(path.join(destination, file.path));
      if (bytes.length !== file.sizeBytes || sha256(bytes) !== file.sha256) return false;
    }
    return true;
  } catch { return false; }
}

export async function buildSnapshot({referenceRoot = DEFAULT_REFERENCE, snapshotsRoot = DEFAULT_SNAPSHOTS} = {}) {
  const reference = await assertDirectory(path.resolve(referenceRoot), 'reference root');
  const snapshots = path.resolve(snapshotsRoot);
  if (!inside(path.resolve('.local-data'), snapshots)) throw new Error('snapshot output must stay under .local-data');
  await assertNoSymlinkPath(snapshots, 'snapshot output');
  const outputRoot = await assertDirectory(path.join(reference, 'output'), 'reference output');
  const srcRoot = await assertDirectory(path.join(reference, 'src'), 'reference src');
  const dataRoot = await assertDirectory(path.join(reference, 'data'), 'reference data');
  const outputFiles = await listFiles(outputRoot, file => ['.csv', '.json'].includes(path.extname(file).toLowerCase()));
  const sourceFiles = [
    ...await listFiles(srcRoot, () => true),
    ...await listFiles(dataRoot, () => true),
  ];
  const {pins: outputPins, contents: outputContents} = await pinFiles(outputRoot, outputFiles, {capture: true});
  const sourcePins = await pinFiles(reference, sourceFiles);
  const utilityBytes = await fs.readFile(SCRIPT_PATH);
  const utilityPin = {path: path.relative(path.resolve('.'), SCRIPT_PATH).split(path.sep).join('/'), sizeBytes: utilityBytes.length, sha256: sha256(utilityBytes)};
  const delistings = outputFiles.find(file => path.relative(outputRoot, file).split(path.sep).join('/') === 'delistings.csv');
  if (!delistings) throw new Error('reference output is missing delistings.csv');
  const delistingsBytes = outputContents.get(delistings);
  const delistingsCsv = delistingsBytes.toString('utf8');
  const queue = makeQueue(delistingsCsv);
  const queueCsv = serializeCsv(queue);
  const queueSha256 = sha256(queueCsv);
  const material = {schemaVersion: 1, outputSnapshot: outputPins, sourceInputs: sourcePins, utility: utilityPin, queueSha256};
  const snapshotId = sha256(JSON.stringify(material));
  const readPinnedJson = relative => {
    const bytes = outputContents.get(path.join(outputRoot, ...relative.split('/')));
    return bytes ? JSON.parse(bytes.toString('utf8')) : null;
  };
  const artifactContexts = summarizeOutput(delistingsCsv, readPinnedJson('scorecard.json'), readPinnedJson('run_manifest.json'));
  const manifest = {
    schemaVersion: 1,
    snapshotId,
    createdAt: new Date().toISOString(),
    sourceReference: '.local-data/references/delist-detection',
    outputSnapshot: outputPins,
    sourceInputs: sourcePins,
    utility: utilityPin,
    artifactContexts,
    queueRows: queue.length,
    queueSha256,
    queueSizeBytes: Buffer.byteLength(queueCsv),
    policy: 'Review queue only; source rows are not adjudicated and are never considered verified. Every row has eventVerified=false and trainingEligible=false.',
  };
  const destination = path.join(snapshots, snapshotId);
  try {
    const stat = await fs.lstat(destination);
    if (stat.isSymbolicLink() || !stat.isDirectory() || !await existingSnapshotMatches(destination, manifest)) throw new Error(`immutable snapshot destination exists but does not match expected content: ${destination}`);
    return {snapshotId, destination, queueRows: queue.length, reused: true};
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  await fs.mkdir(snapshots, {recursive: true, mode: 0o700});
  const stage = await fs.mkdtemp(path.join(snapshots, `.${snapshotId}.tmp-`));
  try {
    for (const output of outputPins) {
      const source = path.join(outputRoot, ...output.path.split('/'));
      const destinationFile = path.join(stage, ...output.path.split('/'));
      if (!inside(stage, destinationFile)) throw new Error(`snapshot path escaped destination: ${output.path}`);
      await fs.mkdir(path.dirname(destinationFile), {recursive: true, mode: 0o700});
      const bytes = outputContents.get(source);
      if (!bytes || sha256(bytes) !== output.sha256) throw new Error(`pinned output bytes unavailable or changed: ${output.path}`);
      await writeExclusive(destinationFile, bytes);
    }
    const sourcePinsAfter = await pinFiles(reference, sourceFiles);
    if (JSON.stringify(sourcePinsAfter) !== JSON.stringify(sourcePins)) throw new Error('reference src/data inputs changed while snapshotting');
    await writeExclusive(path.join(stage, 'review-queue.csv'), queueCsv);
    await writeExclusive(path.join(stage, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    await fs.rename(stage, destination);
  } catch (error) {
    await fs.rm(stage, {recursive: true, force: true});
    throw error;
  }
  return {snapshotId, destination, queueRows: queue.length, reused: false};
}

if (process.argv[1] && path.resolve(process.argv[1]) === SCRIPT_PATH) {
  try {
    const result = await buildSnapshot();
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(`delist outcome review snapshot failed: ${error.message}`);
    process.exitCode = 1;
  }
}
