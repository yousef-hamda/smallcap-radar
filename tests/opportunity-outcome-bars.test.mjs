import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {sourceEvidenceRecordSha256} from '../research/source-evidence-bundle.mjs';
import {
  OPPORTUNITY_OUTCOME_BARS_ARTIFACT_ID,
  OPPORTUNITY_OUTCOME_BARS_MAX_BYTES,
  OPPORTUNITY_OUTCOME_BARS_SCHEMA,
  createOpportunityOutcomeBarsRecord,
  serializeOpportunityOutcomeBarsRecord,
  verifyOpportunityOutcomeBarsSidecar,
} from '../research/opportunity-outcome-bars.mjs';

const sha256=value=>createHash('sha256').update(value).digest('hex');
function fixtureRows(){
 return [0,1].map(index=>{
  const securityId=`PERMNO-${index+1}`,issuerId=`CIK-${index+1}`,asOf=`2020-0${index+1}-01`,entryAt=`2020-0${index+1}-02`,exitAt=`2020-0${index+1}-04`;
  const bars=[{at:entryAt,close:10,dividend:0},{at:`2020-0${index+1}-03`,close:11,dividend:.1},{at:exitAt,close:12,dividend:0}];
  const benchmarkObservations=[{at:entryAt,close:100,dividend:0},{at:exitAt,close:105,dividend:0}];
  const result=createOpportunityOutcomeBarsRecord({securityId,issuerId,asOf,entryAt,exitAt,source:'fixture prices',bars,benchmarkObservations,benchmarkSource:'fixture benchmark',benchmarkEntryAt:entryAt,benchmarkExitAt:exitAt,benchmarkCurrency:'USD',benchmarkShareBasis:'entry-share-equivalent'});
  return {symbol:`S${index}`,asOf,firmId:issuerId,securityMaster:{securityId,issuerId},benchmark:{source:'fixture benchmark',entryAt,exitAt,currency:'USD',sourceValuesRef:result.reference.benchmarkReference},outcome:{entryAt,exitAt,source:'fixture prices',sourcePriceBarsRef:result.reference},record:result.record};
 });
}
function artifactFor(records,content,pathName='bars.jsonl'){
 return {schemaVersion:OPPORTUNITY_OUTCOME_BARS_SCHEMA,artifactId:OPPORTUNITY_OUTCOME_BARS_ARTIFACT_ID,path:pathName,bytes:Buffer.byteLength(content),sha256:sha256(content),recordCount:records};
}
async function writeSidecar(root,content){await fs.writeFile(path.join(root,'bars.jsonl'),content,{mode:0o600});await fs.chmod(path.join(root,'bars.jsonl'),0o600);}
const serializeRecords=records=>records.map(serializeOpportunityOutcomeBarsRecord).join('\n')+'\n';

test('outcome bars stream joins ordered compact panel rows by exact stable identity and hash',async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'radar-outcome-bars-'));
 const rows=fixtureRows(),records=rows.map(row=>row.record),content=serializeRecords(records);
 await writeSidecar(root,content);
 const calls=[];
 const result=await verifyOpportunityOutcomeBarsSidecar({rows,rootPath:root,artifact:artifactFor(records.length,content),onRecord:(row,bars,index)=>{calls.push([row.securityMaster.securityId,bars.length,index]);return [];}});
 assert.equal(result.status,'VERIFIED_INTEGRITY_ONLY');assert.equal(result.verifiedRecords,2);
 assert.deepEqual(calls,[['PERMNO-1',3,0],['PERMNO-2',3,1]]);
});

test('outcome-bar replayable row streams match array verification and reject count/order drift',async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'radar-outcome-bars-replay-'));
 try{
  const rows=fixtureRows(),content=serializeRecords(rows.map(row=>row.record)),artifact=artifactFor(rows.length,content);
  await writeSidecar(root,content);
  const calls=[];
  const arrayResult=await verifyOpportunityOutcomeBarsSidecar({rows,rootPath:root,artifact});
  const streamResult=await verifyOpportunityOutcomeBarsSidecar({streamRows:async function*(){for(const row of rows)yield row;},expectedRowCount:rows.length,rootPath:root,artifact,onRecord:async(row,bars,index)=>{calls.push([row.securityMaster.securityId,bars.length,index]);return [];}});
  assert.equal(streamResult.status,arrayResult.status);assert.equal(streamResult.integrity,arrayResult.integrity);assert.equal(streamResult.verifiedRecords,arrayResult.verifiedRecords);assert.equal(streamResult.sha256,arrayResult.sha256);
  assert.deepEqual(calls,[['PERMNO-1',3,0],['PERMNO-2',3,1]]);
  for(const [name,source,expectedRowCount] of [
   ['missing',async function*(){yield rows[0];},rows.length],
   ['reordered',async function*(){yield rows[1];yield rows[0];},rows.length],
   ['extra',async function*(){yield* rows;yield rows[1];},rows.length],
  ]){
   const result=await verifyOpportunityOutcomeBarsSidecar({streamRows:source,expectedRowCount,rootPath:root,artifact});
   assert.equal(result.status,'INVALID',name);assert(result.errors.length,name);
  }
  let pass=0;
  const changedBetweenPasses=await verifyOpportunityOutcomeBarsSidecar({streamRows:async function*(){pass++;yield*(pass===1?rows:[...rows].reverse());},expectedRowCount:rows.length,rootPath:root,artifact});
  assert.equal(changedBetweenPasses.status,'INVALID');assert(changedBetweenPasses.errors.length);
  const visitorFailure=await verifyOpportunityOutcomeBarsSidecar({streamRows:async function*(){yield* rows;},expectedRowCount:rows.length,rootPath:root,artifact,onRecord:async()=>{throw new Error('async visitor failure');}});
  assert.equal(visitorFailure.status,'INVALID');assert.match(visitorFailure.errors.join(' '),/async visitor failure/);
 }finally{await fs.rm(root,{recursive:true,force:true});}
});

test('outcome-bar parser preserves a record tail across 64-KiB reads',async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'radar-outcome-bars-boundary-'));
 try{
  const securityId='PERMNO-BOUNDARY',issuerId='CIK-BOUNDARY',asOf='2021-01-01',entryAt='2021-01-02',exitAt='2021-01-03';
  const payload=createOpportunityOutcomeBarsRecord({securityId,issuerId,asOf,entryAt,exitAt,source:'fixture prices',bars:[{at:entryAt,close:10,dividend:0,padding:'z'.repeat(70_000)},{at:exitAt,close:11,dividend:0}],benchmarkObservations:[{at:entryAt,close:100,dividend:0},{at:exitAt,close:101,dividend:0}],benchmarkSource:'fixture benchmark',benchmarkEntryAt:entryAt,benchmarkExitAt:exitAt,benchmarkCurrency:'USD',benchmarkShareBasis:'entry-share-equivalent'});
  const row={asOf,firmId:issuerId,securityMaster:{securityId,issuerId},benchmark:{source:'fixture benchmark',entryAt,exitAt,currency:'USD',sourceValuesRef:payload.reference.benchmarkReference},outcome:{entryAt,exitAt,source:'fixture prices',sourcePriceBarsRef:payload.reference}};
  const content=serializeRecords([payload.record]),artifact=artifactFor(1,content);assert(Buffer.byteLength(content)>64*1024);await writeSidecar(root,content);
  const result=await verifyOpportunityOutcomeBarsSidecar({rows:[row],rootPath:root,artifact});assert.equal(result.status,'VERIFIED_INTEGRITY_ONLY',result.errors.join('; '));
 }finally{await fs.rm(root,{recursive:true,force:true});}
});

test('outcome bars reject reordered, duplicate, missing, and orphan records',async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'radar-outcome-bars-order-'));
 const rows=fixtureRows(),records=rows.map(row=>row.record),content=serializeRecords(records);
 await writeSidecar(root,content);
 const reordered=await verifyOpportunityOutcomeBarsSidecar({rows:[...rows].reverse(),rootPath:root,artifact:artifactFor(2,content)});
 assert.equal(reordered.status,'INVALID');assert.match(reordered.errors.join(' '),/deterministic asOf\/securityId order/);
 const duplicate=await verifyOpportunityOutcomeBarsSidecar({rows:[rows[0],rows[0]],rootPath:root,artifact:artifactFor(2,content)});
 assert.equal(duplicate.status,'INVALID');
 const missingContent=serializeRecords(records.slice(0,1));await writeSidecar(root,missingContent);
 const missing=await verifyOpportunityOutcomeBarsSidecar({rows,rootPath:root,artifact:artifactFor(2,missingContent)});
 assert.equal(missing.status,'INVALID');
 const orphanContent=serializeRecords([...records,records[1]]);await writeSidecar(root,orphanContent);
 const orphan=await verifyOpportunityOutcomeBarsSidecar({rows,rootPath:root,artifact:artifactFor(2,orphanContent)});
 assert.equal(orphan.status,'INVALID');assert.match(orphan.errors.join(' '),/orphan records/);
});

test('outcome bars reject hash tampering and row identity/time mismatches',async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'radar-outcome-bars-mutate-'));
 const rows=fixtureRows(),records=rows.map(row=>row.record),content=serializeRecords(records),artifact=artifactFor(2,content);
 const tampered=JSON.parse(JSON.stringify(records[0]));tampered.fields.bars[1].close+=1;
 await writeSidecar(root,serializeRecords([tampered,records[1]]));
 const hashMismatch=await verifyOpportunityOutcomeBarsSidecar({rows,rootPath:root,artifact});
 assert.equal(hashMismatch.status,'INVALID');

 const wrongIdentity=JSON.parse(JSON.stringify(records[0]));wrongIdentity.fields.securityId='PERMNO-WRONG';
 delete wrongIdentity.recordSha256;wrongIdentity.recordSha256=sourceEvidenceRecordSha256(wrongIdentity);
 const identityContent=serializeRecords([wrongIdentity,records[1]]);await writeSidecar(root,identityContent);
 const identity=await verifyOpportunityOutcomeBarsSidecar({rows,rootPath:root,artifact:artifactFor(2,identityContent)});
 assert.equal(identity.status,'INVALID');assert.match(identity.errors.join(' '),/bind its exact panel security/);

 const wrongTime=JSON.parse(JSON.stringify(records[0]));wrongTime.fields.entryAt='2020-01-03';
 delete wrongTime.recordSha256;wrongTime.recordSha256=sourceEvidenceRecordSha256(wrongTime);
 const timeContent=serializeRecords([wrongTime,records[1]]);await writeSidecar(root,timeContent);
 const time=await verifyOpportunityOutcomeBarsSidecar({rows,rootPath:root,artifact:artifactFor(2,timeContent)});
 assert.equal(time.status,'INVALID');assert.match(time.errors.join(' '),/entry, exit/);
});

test('outcome bars reject truncation and check the locked byte budget before opening',async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'radar-outcome-bars-size-'));
 const rows=fixtureRows(),records=rows.map(row=>row.record),content=serializeRecords(records);
 await writeSidecar(root,content.slice(0,-2));
 const truncated=await verifyOpportunityOutcomeBarsSidecar({rows,rootPath:root,artifact:artifactFor(2,content)});
 assert.equal(truncated.status,'INVALID');
 const overBudget=await verifyOpportunityOutcomeBarsSidecar({rows,rootPath:root,artifact:{schemaVersion:OPPORTUNITY_OUTCOME_BARS_SCHEMA,artifactId:OPPORTUNITY_OUTCOME_BARS_ARTIFACT_ID,path:'missing.jsonl',bytes:OPPORTUNITY_OUTCOME_BARS_MAX_BYTES+1,sha256:sha256(''),recordCount:rows.length}});
 assert.equal(overBudget.status,'INVALID');assert.match(overBudget.errors.join(' '),/outside its locked limits/);

 const securityId='PERMNO-LARGE',issuerId='CIK-LARGE',asOf='2020-01-01',entryAt='2020-01-02',exitAt='2020-01-03';
 const payload=createOpportunityOutcomeBarsRecord({securityId,issuerId,asOf,entryAt,exitAt,source:'fixture prices',bars:[{at:entryAt,close:10,dividend:0,padding:'x'.repeat(1024*1024)}],benchmarkObservations:[{at:entryAt,close:100,dividend:0},{at:exitAt,close:101,dividend:0}],benchmarkSource:'fixture benchmark',benchmarkEntryAt:entryAt,benchmarkExitAt:exitAt,benchmarkCurrency:'USD',benchmarkShareBasis:'entry-share-equivalent'});
 const largeRow={asOf,firmId:issuerId,securityMaster:{securityId,issuerId},benchmark:{source:'fixture benchmark',entryAt,exitAt,currency:'USD',sourceValuesRef:payload.reference.benchmarkReference},outcome:{entryAt,exitAt,source:'fixture prices',sourcePriceBarsRef:payload.reference}};
 const largeContent=serializeRecords([payload.record]);await writeSidecar(root,largeContent);
 const tooLargeRecord=await verifyOpportunityOutcomeBarsSidecar({rows:[largeRow],rootPath:root,artifact:artifactFor(1,largeContent)});
 assert.equal(tooLargeRecord.status,'INVALID');assert.match(tooLargeRecord.errors.join(' '),/record exceeds/);
});

test('outcome bars reject a world-readable licensed raw sidecar',async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'radar-outcome-bars-permissions-'));
 try{
  const rows=fixtureRows(),content=serializeRecords(rows.map(row=>row.record));
  await writeSidecar(root,content);
  await fs.chmod(path.join(root,'bars.jsonl'),0o644);
  const result=await verifyOpportunityOutcomeBarsSidecar({rows,rootPath:root,artifact:artifactFor(rows.length,content)});
  assert.equal(result.status,'INVALID');
  assert.match(result.errors.join(' '),/sidecar must be private/);
 }finally{await fs.rm(root,{recursive:true,force:true});}
});

