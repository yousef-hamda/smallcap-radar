import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {buildSnapshot} from '../research/delist-outcome-review-queue.mjs';

const localRoot = path.resolve('.local-data');
const hash = value => createHash('sha256').update(value).digest('hex');

function cell(value) {
  const text = value ?? '';
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

const headers = [
  'sec_id', 'delist_date', 'ticker', 'cik', 'bucket', 'dlret_method', 'dlret_confidence', 'payout_source',
  'raw_payout_source', 'terminal_value', 'payout_per_share', 'recovery_ratio', 'dlret', 'delist_filing_form',
  'delist_filing_date', 'delist_filing_accession', 'review_flags',
];

const examples = [
  ['FIGI-MERGER', '2020-01-02', 'LLM', '100', 'merger', 'cash_only', 'medium', 'llm', 'none', '', '10.00', '', '0.02', '8-K', '2020-01-03', '0000100000-20-000001', 'contingent_right_unvalued'],
  ['FIGI-LIQ', '2020-02-02', 'LIQ', '200', 'liquidation', 'shumway_nasdaq', 'medium', '', '', '', '', '', '-0.55', '8-K', '2020-02-03', '0000100000-20-000002', ''],
  ['FIGI-COMP', '2020-03-02', 'COMP', '300', 'compliance_failure', 'worthless', 'high', '', '', '', '', '', '-1.00', '25-NSE', '2020-03-03', '0000100000-20-000003', ''],
  ['FIGI-UNKNOWN', '2020-04-02', 'UNK', '400', 'unknown', 'unknown', 'low', '', '', '', '', '', '', '', '', '', ''],
  ['FIGI-CLEAN', '2020-05-02', 'OK', '500', 'merger', 'cash_only', 'high', '8K_2.01', '8K_2.01', '12.00', '12.00', '', '0.10', '8-K', '2020-05-03', '0000100000-20-000005', ''],
];

async function fixture() {
  const temporary = await fs.mkdtemp(path.join(localRoot, 'delist-review-test-'));
  const reference = path.join(temporary, 'reference');
  await fs.mkdir(path.join(reference, 'output'), {recursive: true});
  await fs.mkdir(path.join(reference, 'src', 'module'), {recursive: true});
  await fs.mkdir(path.join(reference, 'data'), {recursive: true});
  const csv = `${headers.join(',')}\n${examples.map(row => row.map(cell).join(',')).join('\n')}\n`;
  await fs.writeFile(path.join(reference, 'output', 'delistings.csv'), csv);
  await fs.writeFile(path.join(reference, 'output', 'run_manifest.json'), '{"as_of":"2020-06-01"}\n');
  await fs.writeFile(path.join(reference, 'src', 'module', 'logic.py'), 'classify = True\n');
  await fs.writeFile(path.join(reference, 'data', 'seeds.csv'), 'ticker\nLLM\n');
  return {temporary, referenceRoot: reference, snapshotsRoot: path.join(temporary, 'snapshots')};
}

test('pins source/output inputs and creates deterministic, explicitly unverified payoff review queue', async t => {
  const paths = await fixture();
  t.after(() => fs.rm(paths.temporary, {recursive: true, force: true}));
  const first = await buildSnapshot(paths);
  const second = await buildSnapshot(paths);
  assert.equal(first.snapshotId, second.snapshotId);
  assert.equal(first.reused, false);
  assert.equal(second.reused, true);
  assert.equal(first.queueRows, 4);

  const output = first.destination;
  const queueText = await fs.readFile(path.join(output, 'review-queue.csv'), 'utf8');
  const lines = queueText.trimEnd().split('\n');
  assert.equal(hash(queueText), JSON.parse(await fs.readFile(path.join(output, 'manifest.json'), 'utf8')).queueSha256);
  assert.match(queueText, /0000100000-20-000001/);
  assert.match(queueText, /0000100000-20-000002/);
  assert.match(queueText, /0000100000-20-000003/);
  assert.doesNotMatch(queueText, /0000100000-20-000005/);
  assert.equal(lines[0].includes('eventVerified'), true);
  for (const line of lines.slice(1)) {
    assert.match(line, /false,false$/);
  }
  assert.match(queueText, /payout_source_llm/);
  assert.match(queueText, /payoff_inferred_imputed_or_pending/);
  assert.match(queueText, /payoff_fields_missing/);
  assert.match(queueText, /sourceRowHash/);

  const manifest = JSON.parse(await fs.readFile(path.join(output, 'manifest.json'), 'utf8'));
  assert.deepEqual(manifest.outputSnapshot.map(file => file.path), ['delistings.csv', 'run_manifest.json']);
  assert.deepEqual(manifest.sourceInputs.map(file => file.path), ['src/module/logic.py', 'data/seeds.csv']);
  for (const pin of manifest.sourceInputs) {
    const bytes = await fs.readFile(path.join(paths.referenceRoot, ...pin.path.split('/')));
    assert.equal(hash(bytes), pin.sha256);
  }
  assert.equal(manifest.queueRows, 4);
  assert.match(manifest.policy, /never considered verified/);
});

test('rejects snapshot paths outside local data and symlink input files', async t => {
  const paths = await fixture();
  t.after(() => fs.rm(paths.temporary, {recursive: true, force: true}));
  await assert.rejects(buildSnapshot({...paths, snapshotsRoot: path.resolve(paths.temporary, '../../outside')}), /must stay under \.local-data/);
  await fs.symlink('/etc/passwd', path.join(paths.referenceRoot, 'data', 'escape'));
  await assert.rejects(buildSnapshot(paths), /symlink input rejected/);
});
