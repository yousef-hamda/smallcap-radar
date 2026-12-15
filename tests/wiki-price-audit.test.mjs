import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

test('streaming WIKI audit records provenance, ticker coverage and invalid price rows', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'wiki-price-audit-'));
  const input = path.join(directory, 'WIKI_PRICES.csv');
  const output = path.join(directory, 'manifest.json');
  const columns = ['ticker','date','open','high','low','close','volume','ex-dividend','split_ratio','adj_open','adj_high','adj_low','adj_close','adj_volume'];
  const row = (ticker, date, open = 10, high = 11, low = 9, close = 10) => [ticker,date,open,high,low,close,100,0,1,open,high,low,close,100].join(',');
  await fs.writeFile(input, [columns.join(','),row('AAA','2017-12-29'),row('AAA','2018-01-02'),row('OLD','2016-01-04'),row('BAD','2018-01-02',10,8,9,10)].join('\n')+'\n');
  const script = path.resolve('research/audit-wiki-prices.py');
  execFileSync('python3',[script,'--input',input,'--output',output],{cwd:path.resolve('.')});
  const report = JSON.parse(await fs.readFile(output,'utf8'));
  assert.equal(report.status,'AUDITED_RESEARCH_INPUT');
  assert.equal(report.counts.rows,4);
  assert.equal(report.symbols,3);
  assert.equal(report.counts.invalid_raw_ohlc,1);
  assert.equal(report.dates.first,'2016-01-04');
  assert.equal(report.dates.last,'2018-01-02');
  assert.equal(report.symbolEndingSummary.endBeforeFinalCalendarYear,1);
  assert.equal(report.source.mirrorLicenseMetadata,'Unknown; Kaggle metadata is preserved as unknown.');
  assert.match(report.file.sha256,/^[a-f0-9]{64}$/);
});
