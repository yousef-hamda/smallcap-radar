import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {canonicalEvidenceJson,sourceEvidenceRecordSha256} from '../research/source-evidence-bundle.mjs';
import {createOpportunityRowTraceRecord,OPPORTUNITY_ROW_TRACE_ARTIFACT_ID,OPPORTUNITY_ROW_TRACE_SCHEMA,serializeOpportunityRowTraceRecord,verifyOpportunityRowTraceSidecar} from '../research/opportunity-row-trace.mjs';

const sha256=value=>createHash('sha256').update(value).digest('hex');
const identity=(securityId,asOf)=>({symbol:securityId,firmId:`ISSUER-${securityId}`,asOf,securityMaster:{securityId,issuerId:`ISSUER-${securityId}`},traceRef:null});
function fixture(){
 const rows=[],records=[];
 for(const [securityId,asOf] of [['SEC-A','2020-01-01'],['SEC-B','2020-01-01'],['SEC-A','2020-02-01']]){
  const row=identity(securityId,asOf),trace=createOpportunityRowTraceRecord({securityId,issuerId:row.firmId,asOf,
   dataRights:{researchUse:true,license:'test',evidence:'fixture',review:{status:'approved',reviewer:'reviewer',scope:'test',evidence:'fixture',reviewedAt:'2019-01-01'},sourceReviews:[{source:'source',researchUse:true,machineLearningTraining:true}]},
   factorAudit:Object.fromEntries(['valuation','catalysts','financialStrength','earningsQuality','competitivePosition','downsideRisk','management','technicalTiming'].map(id=>[id,{score:5,calculation:{inputs:[{name:'x',value:1}]}}])),
   sourceEvidenceBindings:[{role:'feature:valuation',artifactId:'facts',recordId:`facts-${securityId}-${asOf}`,source:'fixture',recordSha256:'a'.repeat(64),fieldBindings:[{observationPath:'/features/valuation',recordPath:'/fields/value'}]}],
  });
  row.traceRef=trace.reference;rows.push(row);records.push(trace.record);
 }
 const content=records.map(serializeOpportunityRowTraceRecord).join('\n')+'\n';
 const artifact={schemaVersion:OPPORTUNITY_ROW_TRACE_SCHEMA,artifactId:OPPORTUNITY_ROW_TRACE_ARTIFACT_ID,path:'panel.row-trace.jsonl',bytes:Buffer.byteLength(content),sha256:sha256(content),recordCount:records.length};
 return {rows,records,content,artifact};
}
async function withRoot(fn){const root=await fs.mkdtemp(path.join(os.tmpdir(),'opportunity-row-trace-'));try{return await fn(root);}finally{await fs.rm(root,{recursive:true,force:true});}}
async function writeTrace(root,name,content){const target=path.join(root,name);await fs.writeFile(target,content,{mode:0o600});await fs.chmod(target,0o600);}

test('row-trace schema is canonical, ordered, identity-bound, and exposes trace fields only through callback',async()=>withRoot(async root=>{
 const {rows,records,content,artifact}=fixture(),hydrated=[];
 await writeTrace(root,artifact.path,content);
 const result=await verifyOpportunityRowTraceSidecar({rows,rootPath:root,artifact,onRecord:(row,fields,index)=>{hydrated.push({index,securityId:fields.securityId,bindings:fields.sourceEvidenceBindings});row.dataRights=fields.dataRights;row.factorAudit=fields.factorAudit;row.sourceEvidenceBindings=fields.sourceEvidenceBindings;return [];}});
 assert.equal(result.status,'VERIFIED_INTEGRITY_ONLY');assert.equal(result.verifiedRecords,3);assert.equal(result.sha256,artifact.sha256);
 assert.deepEqual(hydrated.map(item=>item.index),[0,1,2]);assert.deepEqual(hydrated.map(item=>item.securityId),rows.map(row=>row.securityMaster.securityId));
 assert.equal(hydrated[0].bindings.length,1);assert.equal(records[0].recordSha256,rows[0].traceRef.recordSha256);
}));

test('row-trace replayable row streams match arrays and reject count/order drift and async visitor errors',async()=>withRoot(async root=>{
 const {rows,content,artifact}=fixture();await writeTrace(root,artifact.path,content);
 const arrayResult=await verifyOpportunityRowTraceSidecar({rows,rootPath:root,artifact});
 const streamed=await verifyOpportunityRowTraceSidecar({streamRows:async function*(){yield* rows;},expectedRowCount:rows.length,rootPath:root,artifact});
 assert.equal(streamed.status,arrayResult.status);assert.equal(streamed.integrity,arrayResult.integrity);assert.equal(streamed.verifiedRecords,arrayResult.verifiedRecords);assert.equal(streamed.sha256,arrayResult.sha256);
 for(const [name,source,expectedRowCount] of [
  ['missing',async function*(){yield rows[0];},rows.length],
  ['reordered',async function*(){yield rows[1];yield rows[0];yield rows[2];},rows.length],
  ['extra',async function*(){yield* rows;yield rows[2];},rows.length],
 ]){
  const result=await verifyOpportunityRowTraceSidecar({streamRows:source,expectedRowCount,rootPath:root,artifact});assert.equal(result.status,'INVALID',name);assert(result.errors.length,name);
 }
 let pass=0;
 const drift=await verifyOpportunityRowTraceSidecar({streamRows:async function*(){pass++;yield*(pass===1?rows:[rows[1],rows[0],rows[2]]);},expectedRowCount:rows.length,rootPath:root,artifact});
 assert.equal(drift.status,'INVALID');assert(drift.errors.length);
 const failure=await verifyOpportunityRowTraceSidecar({streamRows:async function*(){yield* rows;},expectedRowCount:rows.length,rootPath:root,artifact,onRecord:async()=>{throw new Error('async visitor failure');}});
 assert.equal(failure.status,'INVALID');assert.match(failure.errors.join(' '),/async visitor failure/);
}));

test('row-trace parser preserves a record tail across 64-KiB reads',async()=>withRoot(async root=>{
 const {rows,records}=fixture(),large=structuredClone(records[0]);
 large.fields.factorAudit.padding='q'.repeat(70_000);delete large.recordSha256;large.recordSha256=sourceEvidenceRecordSha256(large);rows[0].traceRef={...rows[0].traceRef,recordSha256:large.recordSha256};
 const updated=[large,...records.slice(1)],content=updated.map(serializeOpportunityRowTraceRecord).join('\n')+'\n';
 const artifact={schemaVersion:OPPORTUNITY_ROW_TRACE_SCHEMA,artifactId:OPPORTUNITY_ROW_TRACE_ARTIFACT_ID,path:'panel.row-trace.jsonl',bytes:Buffer.byteLength(content),sha256:sha256(content),recordCount:rows.length};
 assert(Buffer.byteLength(serializeOpportunityRowTraceRecord(large))>64*1024);await writeTrace(root,artifact.path,content);
 const result=await verifyOpportunityRowTraceSidecar({rows,rootPath:root,artifact});assert.equal(result.status,'VERIFIED_INTEGRITY_ONLY',result.errors.join('; '));
}));

test('row-trace rejects order, omissions, duplicates, orphans, and identity/time mismatches',async()=>{
 const base=fixture();
 await withRoot(async root=>{
  for(const [name,rows,records] of [
   ['row order',[base.rows[1],base.rows[0],base.rows[2]],base.records],
   ['record reorder',base.rows,[base.records[1],base.records[0],base.records[2]]],
   ['missing',base.rows,base.records.slice(0,2)],
   ['orphan',base.rows,[...base.records,{...base.records.at(-1),recordId:'orphan'}]],
   ['identity mismatch',base.rows,[base.records[0],{...base.records[1],fields:{...base.records[1].fields,issuerId:'wrong'},recordSha256:'0'.repeat(64)},base.records[2]]],
  ]){
   const content=records.map(serializeOpportunityRowTraceRecord).join('\n')+'\n',artifact={...base.artifact,bytes:Buffer.byteLength(content),sha256:sha256(content),recordCount:records.length};
   await writeTrace(root,artifact.path,content);
   const result=await verifyOpportunityRowTraceSidecar({rows,rootPath:root,artifact});assert.equal(result.status,'INVALID',name);assert(result.errors.length,name);
  }
 });
});

test('row-trace rejects raw-byte mutation, truncation, unsafe paths, symlinks, and over-budget metadata',async()=>withRoot(async root=>{
 const initial=fixture();
 await writeTrace(root,initial.artifact.path,initial.content);
 await writeTrace(root,'link.jsonl',initial.content);await fs.symlink(path.join(root,'link.jsonl'),path.join(root,'symlink.jsonl'));
 for(const [name,artifact,content] of [
  ['unsafe path',{...initial.artifact,path:'../outside.jsonl'},initial.content],
  ['symlink',{...initial.artifact,path:'symlink.jsonl'},initial.content],
  ['truncated',initial.artifact,initial.content.slice(0,-2)],
  ['mutated bytes',initial.artifact,initial.content.replace('"score":5','"score":4')],
  ['oversized declaration',{...initial.artifact,bytes:initial.artifact.bytes+1},initial.content],
  ['over row count',{...initial.artifact,recordCount:25001},initial.content],
 ]){
  if(artifact.path===initial.artifact.path)await writeTrace(root,artifact.path,content);
  const result=await verifyOpportunityRowTraceSidecar({rows:initial.rows,rootPath:root,artifact});assert.equal(result.status,'INVALID',name);assert(result.errors.length,name);
 }
}));

test('row-trace rejects a world-readable licensed provenance sidecar',async()=>withRoot(async root=>{
 const {rows,content,artifact}=fixture();
 await writeTrace(root,artifact.path,content);
 await fs.chmod(path.join(root,artifact.path),0o644);
 const result=await verifyOpportunityRowTraceSidecar({rows,rootPath:root,artifact});
 assert.equal(result.status,'INVALID');
 assert.match(result.errors.join(' '),/row-trace artifact must be private/);
}));

test('trace record digest binds all rights, grade-audit, and source-evidence binding fields',()=>{
 const {records}=fixture(),record=records[0],changed=structuredClone(record);
 changed.fields.dataRights.review.scope='weakened';
 assert.notEqual(sha256(canonicalEvidenceJson(changed.fields)),sha256(canonicalEvidenceJson(record.fields)));
 assert.notEqual(sourceEvidenceRecordSha256(changed),record.recordSha256);
});
