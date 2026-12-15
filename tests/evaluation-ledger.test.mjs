import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {claimFinalTestEvaluation} from '../research/evaluation-ledger.mjs';

const digest = char => char.repeat(64);

test('final-test ledger claims an immutable window and blocks overlapping windows even after protocol changes', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'radar-test-ledger-'));
  const registryPath = path.join(directory, 'evaluation-ledger.jsonl');
  const first = await claimFinalTestEvaluation({registryPath, strategy:'bounce', datasetHash:digest('a'), protocolHash:digest('b'), testStartMonth:'2020-01', testSignalEndMonth:'2020-02', testEndMonth:'2020-08'});
  assert.equal(first.status, 'CLAIMED');
  const repeated = await claimFinalTestEvaluation({registryPath, strategy:'bounce', datasetHash:digest('c'), protocolHash:digest('d'), testStartMonth:'2020-06', testSignalEndMonth:'2020-12', testEndMonth:'2021-06'});
  assert.equal(repeated.status, 'BLOCKED_OVERLAPPING_FINAL_TEST');
  assert.equal(repeated.previousEvaluationId, first.evaluationId);
  assert.equal((await fs.readFile(registryPath, 'utf8')).trim().split('\n').length, 1);
  const differentStrategy = await claimFinalTestEvaluation({registryPath, strategy:'core', datasetHash:digest('c'), protocolHash:digest('d'), testStartMonth:'2020-06', testSignalEndMonth:'2020-12', testEndMonth:'2021-06'});
  assert.equal(differentStrategy.status, 'CLAIMED');
  const futureWindow = await claimFinalTestEvaluation({registryPath, strategy:'bounce', datasetHash:digest('e'), protocolHash:digest('f'), testStartMonth:'2020-09', testSignalEndMonth:'2020-12', testEndMonth:'2021-06'});
  assert.equal(futureWindow.status, 'CLAIMED');
});

test('final-test ledger fails closed on malformed history and active locks', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'radar-test-ledger-lock-'));
  const registryPath = path.join(directory, 'evaluation-ledger.jsonl');
  await fs.writeFile(registryPath, '{bad json}\n');
  await fs.writeFile(`${registryPath}.head`, JSON.stringify({schemaVersion:1,entryCount:1,recordHash:digest('0')}));
  await assert.rejects(() => claimFinalTestEvaluation({registryPath, strategy:'bounce', datasetHash:digest('a'), protocolHash:digest('b'), testStartMonth:'2020-01', testEndMonth:'2022-01'}), /invalid JSON/);
  await fs.rm(registryPath);await fs.rm(`${registryPath}.head`);
  await fs.writeFile(`${registryPath}.lock`, 'active');
  await assert.rejects(() => claimFinalTestEvaluation({registryPath, strategy:'bounce', datasetHash:digest('a'), protocolHash:digest('b'), testStartMonth:'2020-01', testEndMonth:'2022-01'}), /ledger is locked/);
});

test('hash-chain head detects valid-looking edits and deletion of only the ledger file', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'radar-test-ledger-integrity-'));
  const registryPath = path.join(directory, 'evaluation-ledger.jsonl');
  await claimFinalTestEvaluation({registryPath, strategy:'bounce', datasetHash:digest('a'), protocolHash:digest('b'), testStartMonth:'2020-01', testEndMonth:'2022-01'});
  const original = JSON.parse(await fs.readFile(registryPath, 'utf8'));
  await fs.writeFile(registryPath, `${JSON.stringify({...original, strategy:'core'})}\n`);
  await assert.rejects(() => claimFinalTestEvaluation({registryPath, strategy:'bounce', datasetHash:digest('c'), protocolHash:digest('d'), testStartMonth:'2023-01', testEndMonth:'2024-01'}), /integrity chain failed/);
  await fs.rm(registryPath);
  await assert.rejects(() => claimFinalTestEvaluation({registryPath, strategy:'bounce', datasetHash:digest('c'), protocolHash:digest('d'), testStartMonth:'2023-01', testEndMonth:'2024-01'}), /integrity head remains/);
});


test('concurrent final-test claims cannot append two overlapping releases', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'radar-test-ledger-race-'));
  const registryPath = path.join(directory, 'evaluation-ledger.jsonl');
  const claim = () => claimFinalTestEvaluation({registryPath, strategy:'opportunity', datasetHash:digest('a'), protocolHash:digest('b'), testStartMonth:'2020-01', testEndMonth:'2025-12'});
  const results = await Promise.allSettled([claim(), claim()]);
  assert.equal(results.filter(result => result.status === 'fulfilled' && result.value.status === 'CLAIMED').length, 1);
  assert.equal(results.filter(result => result.status === 'rejected' && /ledger is locked/.test(result.reason.message)).length, 1);
  assert.equal((await fs.readFile(registryPath, 'utf8')).trim().split('\n').length, 1);
});
