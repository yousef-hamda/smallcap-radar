import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {summarizeOpportunityPanelReplay} from '../research/opportunity-panel-report-summary.mjs';

const pass={tradable:'PASS',conflict:'PASS',criticalData:'PASS'};

function fixture(){
  const rows=[
    {status:'VALID',row:{symbol:'AAA',firmId:'F1',asOf:'2020-01-01',safety:pass,outcome:{label:1,observedAt:'2020-02-01',netUtility:.1,costBps:20,grossReturn:.2},benchmark:{availableAt:'2020-02-03'},securityMaster:{listedAtAsOf:true,statusAtOutcome:'listed'}}},
    {status:'VALID',row:{symbol:'BBB',firmId:'F2',asOf:'2020-02-01',safety:pass,outcome:{label:0,observedAt:'2020-03-01'},benchmark:{availableAt:'2020-04-04'},securityMaster:{listedAtAsOf:true,statusAtOutcome:'delisted'}}},
    {status:'EXCLUDED',row:{symbol:'CCC',firmId:'F3',asOf:'2020-03-01',safety:{...pass,tradable:'FAIL'},outcome:{label:0,observedAt:'2020-04-01'}}},
  ].map((entry,index)=>({index,...entry}));
  const splitPlan={cutoffs:{},partitionIndexDigests:{test:createHash('sha256').update('1\n').digest('hex')},splitReadiness:Object.fromEntries(['train','validation','test','firmTrain','firmValidation','firmTest'].map(name=>[name,{rows:name==='test'?1:name==='firmTest'?1:0}]))};
  return {rows,splitPlan,store:{aggregateCounts:()=>({rows:rows.length}),async *replayRows({partition}={}){for(const entry of rows)if(partition==='test'?(entry.status==='VALID'&&entry.row.asOf!=='2020-01-01'):true)yield entry;}}};
}

test('report summary replay computes scalar coverage and windows without retaining source rows',async()=>{
  const {rows,splitPlan,store}=fixture();
  const result=await summarizeOpportunityPanelReplay({store,expectedRowCount:rows.length,splitPlan});
  assert.deepEqual(result,{rawRows:3,validRows:2,companies:2,firms:2,holdoutFirms:new Set(['F1','F2'].filter(firm=>{
    let value=2166136261;for(const character of `fixed-research-salt:${firm}`){value^=character.charCodeAt(0);value=Math.imul(value,16777619);}return (value>>>0)%100>=80;
  })).size,train:0,validation:0,test:1,firmTrain:0,firmValidation:0,firmHoldout:1,
    activeMonths:2,expectedMonths:2,spanMonths:1,monthCoverage:1,utilityCoverage:.5,executionCostCoverage:.5,
    securityMasterCoverage:1,delistedOutcomes:1,testStartMonth:'2020-02',testSignalEndMonth:'2020-02',testEndMonth:'2020-04'});
});

test('test-window summary replay verifies partition count, ordering, status, and membership digest',async()=>{
  const {rows,splitPlan,store}=fixture();
  const testPlan={...splitPlan,partitionIndexDigests:{test:createHash('sha256').update('1\n3\n').digest('hex')},splitReadiness:{...splitPlan.splitReadiness,test:{rows:2}}};
  const secondTestRow={...rows[2],index:3,status:'VALID'};
  const partitionStore=entries=>({...store,async *replayRows(options={}){if(options.partition==='test'){yield* entries;return;}yield* rows;}});
  await assert.rejects(()=>summarizeOpportunityPanelReplay({store:partitionStore([]),expectedRowCount:rows.length,splitPlan:testPlan}),/returned 0 rows; expected 2/);
  await assert.rejects(()=>summarizeOpportunityPanelReplay({store:partitionStore([rows[1]]),expectedRowCount:rows.length,splitPlan:testPlan}),/returned 1 rows; expected 2/);
  await assert.rejects(()=>summarizeOpportunityPanelReplay({store:partitionStore([secondTestRow,rows[1]]),expectedRowCount:rows.length,splitPlan:testPlan}),/unordered row index/);
  await assert.rejects(()=>summarizeOpportunityPanelReplay({store:partitionStore([rows[1],{...secondTestRow,status:'INVALID'}]),expectedRowCount:rows.length,splitPlan:testPlan}),/is not VALID/);
  await assert.rejects(()=>summarizeOpportunityPanelReplay({store:partitionStore([rows[1],{...secondTestRow,index:4}]),expectedRowCount:rows.length,splitPlan:testPlan}),/membership differs/);
});

test('test-window summary keeps only month extrema while accounting for delayed outcomes out of order',async()=>{
  const {rows,splitPlan,store}=fixture();
  const later={index:4,status:'VALID',row:{symbol:'DDD',firmId:'F4',asOf:'2020-03-01',safety:pass,outcome:{observedAt:'2020-05-01'}}};
  const earlier={...rows[1],row:{...rows[1].row,outcome:{...rows[1].row.outcome,observedAt:'2020-07-01'}}};
  const entries=[earlier,later];
  const testPlan={...splitPlan,partitionIndexDigests:{test:createHash('sha256').update('1\n4\n').digest('hex')},splitReadiness:{...splitPlan.splitReadiness,test:{rows:2}}};
  const testStore={...store,async *replayRows(options={}){if(options.partition==='test'){yield* entries;return;}yield* rows;}};
  const result=await summarizeOpportunityPanelReplay({store:testStore,expectedRowCount:rows.length,splitPlan:testPlan});
  assert.equal(result.testStartMonth,'2020-02');
  assert.equal(result.testSignalEndMonth,'2020-03');
  assert.equal(result.testEndMonth,'2020-07');
});

test('report summary replay rejects changed row counts and noncontiguous indices',async()=>{
  const {rows,splitPlan,store}=fixture();
  await assert.rejects(()=>summarizeOpportunityPanelReplay({store,expectedRowCount:rows.length+1,splitPlan}),/has 3 rows; expected 4/);
  const reordered={...store,async *replayRows(){yield rows[1];yield rows[0];yield rows[2];}};
  await assert.rejects(()=>summarizeOpportunityPanelReplay({store:reordered,expectedRowCount:rows.length,splitPlan}),/expected row index 0/);
});
