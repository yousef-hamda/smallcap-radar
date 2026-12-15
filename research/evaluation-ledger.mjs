import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const HASH = /^[a-f0-9]{64}$/i;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const GENESIS = '0'.repeat(64);

function digest(value) { return crypto.createHash('sha256').update(value).digest('hex'); }

function validEntry(entry) {
  return entry && entry.schemaVersion === 1
    && ['core', 'bounce', 'opportunity'].includes(entry.strategy)
    && HASH.test(entry.datasetHash ?? '')
    && HASH.test(entry.protocolHash ?? '')
    && entry.evaluationId === digest(`${entry.datasetHash}:${entry.protocolHash}`)
    && MONTH.test(entry.testStartMonth ?? '')
    && MONTH.test(entry.testSignalEndMonth ?? '')
    && MONTH.test(entry.testEndMonth ?? '')
    && entry.testStartMonth <= entry.testSignalEndMonth
    && entry.testSignalEndMonth <= entry.testEndMonth
    && HASH.test(entry.previousRecordHash ?? '')
    && HASH.test(entry.recordHash ?? '')
    && typeof entry.claimedAt === 'string' && Number.isFinite(Date.parse(entry.claimedAt));
}

function recordHash(entry) {
  const body = Object.fromEntries(Object.entries(entry).filter(([key]) => key !== 'recordHash'));
  return digest(JSON.stringify(body));
}

function overlaps(leftStart, leftEnd, rightStart, rightEnd) {
  return leftStart <= rightEnd && rightStart <= leftEnd;
}

/**
 * Atomically records access to a final-test window. An overlapping window for
 * the same strategy may only be inspected once; malformed ledgers and active
 * locks fail closed so they cannot silently reset the access history.
 */
export async function claimFinalTestEvaluation({registryPath, strategy, datasetHash, protocolHash, testStartMonth, testSignalEndMonth, testEndMonth} = {}) {
  testSignalEndMonth ??= testEndMonth;
  if (typeof registryPath !== 'string' || !registryPath.trim()) throw new TypeError('registryPath is required');
  if (typeof strategy !== 'string' || !strategy.trim()) throw new TypeError('strategy is required');
  if (!HASH.test(datasetHash ?? '') || !HASH.test(protocolHash ?? '')) throw new TypeError('datasetHash and protocolHash must be SHA-256 hex digests');
  if (!MONTH.test(testStartMonth ?? '') || !MONTH.test(testSignalEndMonth ?? '') || !MONTH.test(testEndMonth ?? '')
    || testStartMonth > testSignalEndMonth || testSignalEndMonth > testEndMonth) throw new TypeError('test signal and outcome windows must be ordered YYYY-MM values');

  const absolutePath = path.resolve(registryPath);
  const headPath = `${absolutePath}.head`;
  const lockPath = `${absolutePath}.lock`;
  await fs.mkdir(path.dirname(absolutePath), {recursive: true});
  let lock;
  try { lock = await fs.open(lockPath, 'wx', 0o600); }
  catch (error) {
    if (error?.code === 'EEXIST') throw new Error(`final-test ledger is locked (${lockPath}); inspect and remove a stale lock only after confirming no learner process is active`);
    throw error;
  }

  try {
    let contents = '';
    let ledgerExists = true;
    try { contents = await fs.readFile(absolutePath, 'utf8'); }
    catch (error) { if (error?.code === 'ENOENT') ledgerExists = false; else throw error; }
    let storedHead = null;
    try { storedHead = JSON.parse(await fs.readFile(headPath, 'utf8')); }
    catch (error) {
      if (error?.code !== 'ENOENT') throw new Error('final-test ledger head is invalid JSON');
    }
    if (!ledgerExists && storedHead) throw new Error('final-test ledger is missing but its integrity head remains');
    if (ledgerExists && contents && !storedHead) throw new Error('final-test ledger has no integrity head');
    const entries = [];
    for (const [index, line] of contents.split(/\r?\n/).filter(Boolean).entries()) {
      let entry;
      try { entry = JSON.parse(line); }
      catch { throw new Error(`final-test ledger has invalid JSON on line ${index + 1}`); }
      if (!validEntry(entry)) throw new Error(`final-test ledger has an invalid record on line ${index + 1}`);
      if (entry.previousRecordHash !== (index ? entries[index - 1].recordHash : GENESIS)
        || entry.recordHash !== recordHash(entry)) throw new Error(`final-test ledger integrity chain failed on line ${index + 1}`);
      entries.push(entry);
    }
    if (storedHead && (storedHead.schemaVersion !== 1 || storedHead.entryCount !== entries.length
      || storedHead.recordHash !== (entries.at(-1)?.recordHash ?? GENESIS))) throw new Error('final-test ledger does not match its integrity head');
    const previous = entries.find(entry => entry.strategy === strategy
      && overlaps(testStartMonth, testEndMonth, entry.testStartMonth, entry.testEndMonth));
    const evaluationId = crypto.createHash('sha256').update(`${datasetHash}:${protocolHash}`).digest('hex');
    if (previous) return {
      status: 'BLOCKED_OVERLAPPING_FINAL_TEST',
      evaluationId,
      testStartMonth,
      testEndMonth,
      previousEvaluationId: previous.evaluationId,
      previousWindow: {startMonth: previous.testStartMonth, endMonth: previous.testEndMonth},
    };

    const entry = {
      schemaVersion: 1,
      strategy,
      datasetHash,
      protocolHash,
      evaluationId,
      testStartMonth,
      testSignalEndMonth,
      testEndMonth,
      previousRecordHash: entries.at(-1)?.recordHash ?? GENESIS,
      claimedAt: new Date().toISOString(),
    };
    entry.recordHash = recordHash(entry);
    const handle = await fs.open(absolutePath, 'a', 0o600);
    try { await handle.writeFile(`${JSON.stringify(entry)}\n`); await handle.sync(); }
    finally { await handle.close(); }
    const head = {schemaVersion: 1, entryCount: entries.length + 1, recordHash: entry.recordHash};
    const tempHead = `${headPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    await fs.writeFile(tempHead, `${JSON.stringify(head)}\n`, {flag: 'wx', mode: 0o600});
    await fs.rename(tempHead, headPath);
    return {status: 'CLAIMED', evaluationId, testStartMonth, testSignalEndMonth, testEndMonth};
  } finally {
    await lock.close();
    await fs.unlink(lockPath);
  }
}
