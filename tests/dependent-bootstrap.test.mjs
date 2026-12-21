import test from 'node:test';
import assert from 'node:assert/strict';
import {independentTimeBlockCoverage, pairedIssuerTimeBlockAucDelta} from '../research/dependent-bootstrap.mjs';

test('independent block readiness counts actual contiguous calendar months and gaps',()=>{
 const contiguous=Array.from({length:48},(_,index)=>({asOf:new Date(Date.UTC(2020,index,1)).toISOString().slice(0,10)}));
 const gapped=contiguous.filter((_,index)=>index%2===0);
 const short=contiguous.slice(0,47);
 assert.deepEqual(independentTimeBlockCoverage(contiguous),{
  monthCount:48,
  runs:[{startMonth:'2020-01',endMonth:'2023-12',monthCount:48,completeBlocks:8}],
  independentBlocks:8,blockLengthMonths:6,minimumIndependentBlocks:8,ready:true,
 });
 assert.equal(independentTimeBlockCoverage(gapped).independentBlocks,0);
 assert.equal(independentTimeBlockCoverage(gapped).ready,false);
 assert.equal(independentTimeBlockCoverage(short).independentBlocks,7);
 assert.equal(independentTimeBlockCoverage(short).ready,false);
});

test('independent block readiness consumes replayable iterables without materializing row arrays',()=>{
 function* replay(){for(let index=0;index<48;index++)yield {asOf:new Date(Date.UTC(2020,index,1)).toISOString().slice(0,10)};}
 assert.deepEqual(independentTimeBlockCoverage(replay()),independentTimeBlockCoverage(Array.from(replay())));
});

function rowsForMonths(count, {gapAt = null, firms = 40} = {}) {
  const rows = [];
  for (let monthIndex = 0; monthIndex < count; monthIndex += 1) {
    if (monthIndex === gapAt) continue;
    const year = 2010 + Math.floor(monthIndex / 12), month = monthIndex % 12 + 1;
    const asOf = `${year}-${String(month).padStart(2, '0')}-28`;
    for (let firmIndex = 0; firmIndex < firms; firmIndex += 1) {
      const label = (firmIndex + Math.floor(monthIndex / 6)) % 2;
      const sharedRegime = Math.floor(monthIndex / 6) % 2;
      rows.push({
        asOf,
        firmId: `CIK-${firmIndex}`,
        outcome: {label, netUtility: label ? .8 : -.2},
        candidate: label * 2 + sharedRegime * .1 + (firmIndex % 7) * .1,
        benchmark: ((firmIndex * 31 + monthIndex * 17) % 97) / 97,
      });
    }
  }
  return rows;
}

const candidate = row => row.candidate;
const benchmark = row => row.benchmark;

test('paired bootstrap resamples issuer clusters and contiguous six-month blocks deterministically', () => {
  const rows = rowsForMonths(60);
  const options = {seed: 'fixture-hash', repetitions: 200};
  const result = pairedIssuerTimeBlockAucDelta(rows, candidate, benchmark, options);
  const replay = pairedIssuerTimeBlockAucDelta(rows, candidate, benchmark, options);
  assert.deepEqual(result, replay);
  assert.equal(result.method, 'paired two-way issuer-cluster and contiguous calendar-month moving-block bootstrap for AUC and top-decile net utility');
  assert.equal(result.repetitions, 200);
  assert.equal(result.blockLengthMonths, 6);
  assert.equal(result.distinctTestMonths, 60);
  assert.equal(result.independentTimeBlocks, 10);
  assert.equal(result.issuerClusters, 40);
  assert(result.lower95 > 0);
  assert(result.upper95 >= result.median);
  assert(result.topDecileNetUtilityDelta.lower95 > 0);
});

test('many securities on a short or discontinuous test window cannot produce an interval', () => {
  assert.equal(pairedIssuerTimeBlockAucDelta(rowsForMonths(47), candidate, benchmark, {repetitions: 100}), null);
  assert.equal(pairedIssuerTimeBlockAucDelta(rowsForMonths(60, {gapAt: 25}), candidate, benchmark, {repetitions: 100, minimumIndependentBlocks: 10}), null);
  assert.equal(pairedIssuerTimeBlockAucDelta(rowsForMonths(60, {firms: 19}), candidate, benchmark, {repetitions: 100}), null);
});

test('missing utility outcomes cannot be dropped to manufacture a top-decile interval', () => {
  const rows = rowsForMonths(60);
  for (let index = 0; index < rows.length; index += 40) delete rows[index].outcome.netUtility;
  assert.equal(pairedIssuerTimeBlockAucDelta(rows, candidate, benchmark, {repetitions: 100}), null);
});

test('paired bootstrap rejects invalid controls instead of silently weakening its interval', () => {
  assert.throws(() => pairedIssuerTimeBlockAucDelta([], candidate, benchmark, {repetitions: 10}), /repetitions must be an integer >= 100/);
  assert.throws(() => pairedIssuerTimeBlockAucDelta([], candidate, benchmark, {blockLengthMonths: 0}), /blockLengthMonths must be a positive integer/);
  assert.throws(() => pairedIssuerTimeBlockAucDelta([], candidate, benchmark, {minimumIndependentBlocks: 1}), /minimumIndependentBlocks must be an integer >= 2/);
});
