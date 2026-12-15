import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {admitOpportunityPanelStream} from '../research/opportunity-panel-admission.mjs';
import {replayOpportunityObservationsFromStore} from '../research/opportunity-panel-observations.mjs';
import {createOpportunityOutcomeBarsRecord,OPPORTUNITY_OUTCOME_BARS_ARTIFACT_ID,OPPORTUNITY_OUTCOME_BARS_SCHEMA,serializeOpportunityOutcomeBarsRecord,OPPORTUNITY_OUTCOME_BARS_RELATIVE_SUFFIX} from '../research/opportunity-outcome-bars.mjs';
import {createOpportunityRowTraceRecord,OPPORTUNITY_ROW_TRACE_ARTIFACT_ID,OPPORTUNITY_ROW_TRACE_SCHEMA,serializeOpportunityRowTraceRecord,OPPORTUNITY_ROW_TRACE_SUFFIX} from '../research/opportunity-row-trace.mjs';
import {OPPORTUNITY_OUTCOME_METHOD,OPPORTUNITY_TARGET,FEATURE_IDS,validateOpportunityRowStream} from '../research/weight-lab.mjs';

const sha256=value=>createHash('sha256').update(value).digest('hex');
async function withRoot(callback){const root=await fs.mkdtemp(path.join(os.tmpdir(),'opportunity-panel-admission-'));try{return await callback(root);}finally{await fs.rm(root,{recursive:true,force:true});}}

async function writePanelBundle(root,{rowCount=1,reverseTrace=false,tamperOutcome=false}={}){
 const rows=[],barRecords=[],traceRecords=[];
 for(let index=0;index<rowCount;index++){
  const asOf=`2020-0${index+1}-01`,securityId=`SECURITY-${index}`,firmId=`FIRM-${index}`;
  const row={symbol:`S${index}`,firmId,asOf,securityMaster:{securityId,issuerId:firmId},outcome:{source:'synthetic-price-source',entryAt:asOf,exitAt:`2020-0${index+1}-03`,sourcePriceBarsRef:null},benchmark:{source:'synthetic-benchmark',currency:'USD',entryAt:asOf,exitAt:`2020-0${index+1}-03`,sourceValuesRef:null}};
  const bars=[{at:row.outcome.entryAt,close:10,dividend:0},{at:row.outcome.exitAt,close:11,dividend:0}];
  const benchmarkObservations=[{at:row.benchmark.entryAt,close:100,dividend:0},{at:row.benchmark.exitAt,close:101,dividend:0}];
  const bar=createOpportunityOutcomeBarsRecord({securityId,issuerId:firmId,asOf,entryAt:row.outcome.entryAt,exitAt:row.outcome.exitAt,source:row.outcome.source,bars,benchmarkObservations,benchmarkSource:row.benchmark.source,benchmarkEntryAt:row.benchmark.entryAt,benchmarkExitAt:row.benchmark.exitAt,benchmarkCurrency:row.benchmark.currency});
  row.outcome.sourcePriceBarsRef=bar.reference;row.benchmark.sourceValuesRef=bar.reference.benchmarkReference;
  const trace=createOpportunityRowTraceRecord({securityId,issuerId:firmId,asOf,dataRights:{researchUse:true},factorAudit:{valuation:{score:5}},sourceEvidenceBindings:[]});
  row.traceRef=trace.reference;rows.push(row);barRecords.push(bar.record);traceRecords.push(trace.record);
 }
 const inputPath=path.join(root,'panel.jsonl');
 const panelText=rows.map(JSON.stringify).join('\n')+'\n';await fs.writeFile(inputPath,panelText);
 let outcomeText=barRecords.map(serializeOpportunityOutcomeBarsRecord).join('\n')+'\n';
 if(tamperOutcome)outcomeText=outcomeText.replace('"close":11','"close":12');
 let traceRows=reverseTrace?[...traceRecords].reverse():traceRecords;
 const traceText=traceRows.map(serializeOpportunityRowTraceRecord).join('\n')+'\n';
 const outcomePath=`panel.jsonl${OPPORTUNITY_OUTCOME_BARS_RELATIVE_SUFFIX}`,tracePath=`panel.jsonl${OPPORTUNITY_ROW_TRACE_SUFFIX}`;
 await fs.writeFile(path.join(root,outcomePath),outcomeText,{mode:0o600});await fs.chmod(path.join(root,outcomePath),0o600);
 await fs.writeFile(path.join(root,tracePath),traceText,{mode:0o600});await fs.chmod(path.join(root,tracePath),0o600);
 const panelManifest={status:'PANEL_ONLY_NOT_A_MODEL',admissionStatus:'SOURCE_EVIDENCE_AND_CALCULATION_REPLAY_REQUIRED',trainingEligible:false,strategy:'opportunity',targetId:OPPORTUNITY_TARGET,outcomeMethod:OPPORTUNITY_OUTCOME_METHOD,outputSha256:sha256(panelText),counts:{matureRows:rows.length},
  outcomeBarsArtifact:{schemaVersion:OPPORTUNITY_OUTCOME_BARS_SCHEMA,artifactId:OPPORTUNITY_OUTCOME_BARS_ARTIFACT_ID,path:outcomePath,bytes:Buffer.byteLength(outcomeText),sha256:sha256(outcomeText),recordCount:rows.length},
  rowTraceArtifact:{schemaVersion:OPPORTUNITY_ROW_TRACE_SCHEMA,artifactId:OPPORTUNITY_ROW_TRACE_ARTIFACT_ID,path:tracePath,bytes:Buffer.byteLength(traceText),sha256:sha256(traceText),recordCount:rows.length},
 };
 return {inputPath,panelManifest,rows,barRecords,traceRecords};
}

test('streams a panel through exact sidecar audits, stores only replay status and trace fields, then validates',async()=>{
 await withRoot(async root=>{
  const fixture=await writePanelBundle(root);
  const replayed=[];
  const result=await admitOpportunityPanelStream({inputPath:fixture.inputPath,panelManifest:fixture.panelManifest,rootPath:root,tempRoot:root,cutoff:'2026-10-29',replayOutcome:async(_row,bars,benchmark,index)=>{replayed.push(index);assert.equal(bars.length,2);assert.equal(benchmark.length,2);return [];},featureIds:FEATURE_IDS.opportunity,targetId:OPPORTUNITY_TARGET,outcomeMethod:OPPORTUNITY_OUTCOME_METHOD,validateStream:validateOpportunityRowStream});
  try{
   assert.equal(result.status,'SIDECARS_VERIFIED_VALIDATED');assert.equal(result.trainingEligible,false);assert.equal(result.fitEnabled,false);
   assert.equal(result.audits.outcomeBars.status,'VERIFIED_INTEGRITY_ONLY');assert.equal(result.audits.rowTrace.status,'VERIFIED_INTEGRITY_ONLY');
   assert.deepEqual(replayed,[0]);assert.equal(result.ingestion.rows,1);assert.equal(result.validation.rows,1);
   const outcomeStatus=result.store.getRowSidecar('outcome-bars',0);
   assert.deepEqual(outcomeStatus,{verified:true,errors:[]});
   const traceStatus=result.store.getRowSidecar('row-trace',0);
   assert.deepEqual(traceStatus,{outcomeReplay:{verified:true,errors:[]},fields:{securityId:'SECURITY-0',issuerId:'FIRM-0',asOf:'2020-01-01',dataRights:{researchUse:true},factorAudit:{valuation:{score:5}},sourceEvidenceBindings:[]}});
   assert.equal(JSON.stringify(outcomeStatus).includes('bars'),false);
   assert.equal(result.store.getRowDiagnostics(0).status,'INVALID');
   assert.equal(result.sourceEvidence.status,'NOT_CHECKED_SEPARATE_TRUSTED_BUNDLE_REQUIRED');
   assert.equal(result.executionCosts.status,'NOT_CALIBRATED_SEPARATE_EMPIRICAL_COST_GATE_REQUIRED');
   const streamedObservations=[];
   for await(const row of replayOpportunityObservationsFromStore({store:result.store,expectedRowCount:result.ingestion.rows}))streamedObservations.push(row);
   assert.deepEqual(streamedObservations,[{...fixture.rows[0],
    dataRights:fixture.traceRecords[0].fields.dataRights,
    factorAudit:fixture.traceRecords[0].fields.factorAudit,
    sourceEvidenceBindings:fixture.traceRecords[0].fields.sourceEvidenceBindings,
   }]);
   await assert.rejects(async()=>{
    let rowsRead=0;for await(const row of replayOpportunityObservationsFromStore({store:result.store,expectedRowCount:2}))rowsRead+=row?1:0;
    assert.equal(rowsRead,0);
   },/contains 1 rows; expected 2/);
   const originalGetSidecar=result.store.getRowSidecar;
   result.store.getRowSidecar=()=>null;
   await assert.rejects(async()=>{
    let rowsRead=0;for await(const row of replayOpportunityObservationsFromStore({store:result.store,expectedRowCount:1}))rowsRead+=row?1:0;
    assert.equal(rowsRead,0);
   },/does not bind panel row 0/);
   result.store.getRowSidecar=originalGetSidecar;
  }finally{await result.store.cleanup();}
 });
});

test('outcome-bar byte tampering blocks the pipeline and deletes staged sidecars and diagnostics',async()=>{
 await withRoot(async root=>{
  const fixture=await writePanelBundle(root,{tamperOutcome:true});
  const result=await admitOpportunityPanelStream({inputPath:fixture.inputPath,panelManifest:fixture.panelManifest,rootPath:root,tempRoot:root,cutoff:'2026-10-29',replayOutcome:async()=>[],featureIds:FEATURE_IDS.opportunity,targetId:OPPORTUNITY_TARGET,outcomeMethod:OPPORTUNITY_OUTCOME_METHOD,validateStream:validateOpportunityRowStream});
  assert.equal(result.status,'BLOCKED');assert.equal(result.stage,'OUTCOME_BARS');
  assert.equal(result.audits.outcomeBars.status,'INVALID');assert.equal(result.validation,null);
  assert.deepEqual((await fs.readdir(root)).filter(name=>name.startsWith('opportunity-panel-store-')),[]);
 });
});

test('row-trace order drift after outcome verification removes the private panel and all staged output',async()=>{
 await withRoot(async root=>{
  const fixture=await writePanelBundle(root,{rowCount:2,reverseTrace:true});
  const result=await admitOpportunityPanelStream({inputPath:fixture.inputPath,panelManifest:fixture.panelManifest,rootPath:root,tempRoot:root,cutoff:'2026-10-29',replayOutcome:async()=>[],featureIds:FEATURE_IDS.opportunity,targetId:OPPORTUNITY_TARGET,outcomeMethod:OPPORTUNITY_OUTCOME_METHOD,validateStream:validateOpportunityRowStream});
  assert.equal(result.status,'BLOCKED');assert.equal(result.stage,'ROW_TRACE');
  assert.equal(result.audits.outcomeBars.status,'VERIFIED_INTEGRITY_ONLY');assert.equal(result.audits.rowTrace.status,'INVALID');
  assert.equal(result.validation,null);
  assert.deepEqual((await fs.readdir(root)).filter(name=>name.startsWith('opportunity-panel-store-')),[]);
 });
});
