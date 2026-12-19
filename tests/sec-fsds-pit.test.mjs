import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

test('SEC FSDS tools preserve accession data and enforce safe offline/download contracts', () => {
  const result = spawnSync('python3', ['tests/test_sec_fsds_pit.py'], { encoding: 'utf8' });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
});
