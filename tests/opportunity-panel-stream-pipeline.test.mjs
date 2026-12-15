import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {createOpportunityPanelStore} from '../research/opportunity-panel-store.mjs';
import {planOpportunityPanelSplits} from '../research/opportunity-panel-split-plan.mjs';

const featureIds=['momentum','quality'];
const monthCount=240;
const rowsPerMonth=100;
const rowCount=monthCount*rowsPerMonth;

function makeRow(index){
 const monthIndex=Math.floor(index/rowsPerMonth);
 const year=2000+Math.floor(monthIndex/12),month=monthIndex%12;
 const asOf=new Date(Date.UTC(year,month,1));
 const asOfText=asOf.toISOString().slice(0,10);
 const firmNumber=index%1000;
 const observedAt=new Date(asOf.getTime()+183*86_400_000).toISOString();
 return {
  symbol:`S${firmNumber}`,
  firmId:`FIRM-${firmNumber}`,
  asOf:asOfText,
  safety:{tradable:'PASS',conflict:'PASS',criticalData:'PASS'},
  features:{momentum:(firmNumber%100)/100,quality:index%5===0?null:(index%10)/10},
  outcome:{label:firmNumber%2,observedAt},
  benchmark:{score:(index%101)/100,availableAt:observedAt},
 };
}

function projectRow(row){
 const asOfMs=Date.parse(row.asOf);
 return {
  securityId:`SECURITY-${row.firmId}-${row.asOf}`,
  firmId:row.firmId,
  asOfMs,
  asOfMonth:row.asOf.slice(0,7),
  observedAtMs:Date.parse(row.outcome.observedAt),
  label:row.outcome.label,
  benchmarkScore:row.benchmark.score,
  safetyPass:true,
  features:featureIds.map(id=>row.features[id]??null),
 };
}

test('disk-backed panel replay feeds bounded split diagnostics for a synthetic 240-month panel',async()=>{
 const tempRoot=await fs.mkdtemp(path.join(os.tmpdir(),'opportunity-panel-stream-pipeline-'));
 const input=path.join(tempRoot,'panel.jsonl');
 const handle=await fs.open(input,'w');
 for(let index=0;index<rowCount;index++)await handle.write(`${JSON.stringify(makeRow(index))}\n`);
 await handle.close();
 const store=await createOpportunityPanelStore({
  tempRoot,
  projectRow,
  featureNames:featureIds,
  limits:{maxBytes:16*1024*1024,maxRows:rowCount,maxRecordBytes:4096,maxTempBytes:128*1024*1024,batchRows:128},
 });
 try{
  const ingested=await store.ingestJsonl(input);
  assert.equal(ingested.rows,rowCount);
  for(let start=0;start<rowCount;start+=128){
   const end=Math.min(rowCount,start+128);
   await store.setRowDiagnosticsBatch(Array.from({length:end-start},(_,offset)=>({index:start+offset,status:'VALID',errors:[]})));
  }
  const result=await planOpportunityPanelSplits({
   streamRows:()=>store.replayRows({batchRows:128}),
   expectedRowCount:rowCount,
   featureIds,
   maxObservations:rowCount,
  });
  assert.equal(result.rowCount,rowCount);
  assert.equal(result.validRows,rowCount);
  assert.equal(result.distinctSignalDates,monthCount);
  assert.equal(result.monthSpan,monthCount-1);
  assert.equal(result.testUncertainty.chronological.ready,true);
  assert.equal(result.testUncertainty.issuerHoldout.ready,true);
  const chronologicallyAssigned=result.splitReadiness.train.rows+result.splitReadiness.validation.rows+result.splitReadiness.test.rows;
  assert.equal(chronologicallyAssigned+result.purgedRows,rowCount);
  assert(result.purgedRows>0,'maturity purging must be visible in the split report');
  assert.equal(result.splitReadiness.firmTest.firms,result.splitReadiness.firmTest.positiveFirms+result.splitReadiness.firmTest.negativeFirms);
  assert.equal(store.aggregateCounts().statusCounts.VALID,rowCount);
 }finally{
  await store.cleanup();
  await fs.rm(tempRoot,{recursive:true,force:true});
 }
});
