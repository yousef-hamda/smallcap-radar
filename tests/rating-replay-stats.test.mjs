import test from 'node:test';
import assert from 'node:assert/strict';
import { hasUsableRatingInputs, summarizeRatingReplay, summarizeComponentDiagnostics, validateArchivedRubricIdentities } from '../research/rating-replay-stats.mjs';

test('replay distribution reports interpolated quantiles, complete bins and factor coverage separately', () => {
  const rows = [0,25,50,75,100].map((score,index)=>({
    score,
    factors: [{ id: 'valuation', score: score/10, points: score/4, modelInputCoveragePct: index*20, coveragePct: 100-index*10 }],
  }));
  const report = summarizeRatingReplay(rows);
  assert.equal(report.count,5);
  assert.equal(report.minimum,0);
  assert.equal(report.p10,10);
  assert.equal(report.p25,25);
  assert.equal(report.median,50);
  assert.equal(report.mean,50);
  assert.equal(report.p90,90);
  assert.equal(report.maximum,100);
  assert.equal(report.zero,1);
  assert.equal(report.above50,2);
  assert.equal(report.bins.reduce((sum,bin)=>sum+bin.count,0),5);
  assert.equal(report.factors.valuation.meanGrade,5);
  assert.equal(report.factors.valuation.meanPoints,12.5);
  assert.equal(report.factors.valuation.meanModelInputCoveragePct,40);
  assert.equal(report.factors.valuation.meanSourceReviewCoveragePct,80);
});

test('replay distribution rejects empty and out-of-range inputs', () => {
  assert.throws(()=>summarizeRatingReplay([]),/at least one row/);
  assert.throws(()=>summarizeRatingReplay([{score:100.1,factors:[]}]),/invalid score/);
});

test('reviewed sourced evidence counts as usable replay input even when model coverage is zero', () => {
  assert.equal(hasUsableRatingInputs({factors:[{modelInputCoveragePct:0,evidenced:true,coveragePct:40,sources:[{url:'https://example.org/source'}]}]}),true);
  assert.equal(hasUsableRatingInputs({factors:[{modelInputCoveragePct:0,evidenced:false,coveragePct:0,sources:[]}]}),false);
  assert.equal(hasUsableRatingInputs({factors:[{modelInputCoveragePct:75,evidenced:false,coveragePct:0,sources:[]}]}),true);
});

test('archived rubric identity validation requires every row and the full strategy prefix to agree', () => {
  const valid = { strategyHash: 'UNIFIED_OPPORTUNITY:abc123', strategyId: 'UNIFIED_OPPORTUNITY', evaluationHashes: ['abc123','abc123'], rankingHashes: ['abc123','abc123'], expectedRowCount: 2 };
  assert.equal(validateArchivedRubricIdentities(valid), 'abc123');
  assert.throws(() => validateArchivedRubricIdentities({...valid, evaluationHashes:['abc123',null]}), /incomplete|missing or disagree/);
  assert.throws(() => validateArchivedRubricIdentities({...valid, rankingHashes:['abc123',null]}), /missing or disagree/);
  assert.throws(() => validateArchivedRubricIdentities({...valid, rankingHashes:['abc123','other']}), /missing or disagree/);
  assert.throws(() => validateArchivedRubricIdentities({...valid, strategyHash:'OTHER_STRATEGY:abc123'}), /missing or disagree/);
});

test('component diagnostics separate observed zero grades from missing and withheld points', () => {
  const report = summarizeComponentDiagnostics([
    {factors:[{id:'catalysts',conflicts:['source conflict'],calculation:{inputs:[
      {name:'growth:grade',value:0},
      {name:'backlog:grade',value:'missing-zero'},
      {name:'earnings:grade',value:'withheld-conflict'},
      {name:'proxy:grade',value:'withheld-instrument'},
    ]}}]},
    {factors:[{id:'catalysts',conflicts:['unrelated factor conflict'],calculation:{inputs:[
      {name:'growth:grade',value:2},
      {name:'untraced:weight',value:10},
    ]}}]},
  ]);
  assert.deepEqual(report.catalysts.components.growth,{observedZero:1,observedPositive:1,missingZero:0,withheldConflict:0,withheldInstrument:0,traceMissing:0,other:0});
  assert.equal(report.catalysts.components.backlog.missingZero,1);
  assert.equal(report.catalysts.components.earnings.withheldConflict,1);
  assert.equal(report.catalysts.components.proxy.withheldInstrument,1);
  assert.equal(report.catalysts.components.untraced.traceMissing,1);
  assert.equal(report.catalysts.factorConflictRows,2);
  assert.equal(report.catalysts.factorConflictEntries,2);
  assert.equal(report.catalysts.components.growth.withheldConflict,0,'an unrelated factor conflict must not be treated as a component block');
});
