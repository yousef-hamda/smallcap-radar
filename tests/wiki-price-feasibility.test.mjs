import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

test('price-only feasibility audit uses next-open matured outcomes and censors unresolved terminal horizons', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'wiki-price-feasibility-'));
  const input = path.join(directory, 'WIKI_PRICES.csv');
  const output = path.join(directory, 'feasibility.json');
  const columns = ['ticker','date','open','high','low','close','volume','ex-dividend','split_ratio','adj_open','adj_high','adj_low','adj_close','adj_volume'];
  const row = (ticker,date,open,close) => [ticker,date,open,Math.max(open,close),Math.min(open,close),close,100,0,1,open,Math.max(open,close),Math.min(open,close),close,100].join(',');
  await fs.writeFile(input,[
    columns.join(','),
    row('AAA','2020-01-02',10,10),row('AAA','2020-01-03',10,10),row('AAA','2020-07-06',10,16),row('AAA','2020-07-07',10,10),row('AAA','2021-01-06',10,10),
    row('OLD','2020-01-02',10,10),row('OLD','2020-01-03',10,10),row('OLD','2020-01-15',10,10),
  ].join('\n')+'\n');
  execFileSync('python3',[path.resolve('research/wiki-price-feasibility.py'),'--input',input,'--output',output],{cwd:path.resolve('.')});
  const report=JSON.parse(await fs.readFile(output,'utf8'));
  assert.equal(report.status,'PRICE_ONLY_FEASIBILITY_NOT_A_BACKTEST');
  assert.equal(report.counts.monthlySignals,4);
  assert.equal(report.counts.maturePriceOutcomes,2);
  assert.equal(report.counts.censoredNoMatureHorizon,1);
  assert.equal(report.counts.censoredNoNextOpen,1);
  assert.equal(report.counts.netAtLeast50PctCost50Bps,1);
  assert.equal(report.monthlySignalLabelRate.cost50Bps,.5);
  assert.equal(report.tickerOrderViolations,0);
  assert.match(report.blockingLimitations[0],/does not train/);
});
