import test from 'node:test';
import assert from 'node:assert/strict';
import {OPPORTUNITY_SOURCE_EVIDENCE_FIELDS,OPPORTUNITY_SOURCE_EVIDENCE_ROLES} from '../research/opportunity-source-evidence.mjs';
import {OPPORTUNITY_EXECUTION_COST_COMPONENTS} from '../research/opportunity-execution-cost-policy.mjs';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {canonicalEvidenceJson,sourceEvidenceRecordSha256} from '../research/source-evidence-bundle.mjs';
import {verifyOpportunitySourceEvidence} from '../research/opportunity-source-evidence.mjs';
import {OPPORTUNITY_OUTCOME_BARS_ARTIFACT_ID,OPPORTUNITY_OUTCOME_BARS_SCHEMA,createOpportunityOutcomeBarsRecord,serializeOpportunityOutcomeBarsRecord} from '../research/opportunity-outcome-bars.mjs';
import {createOpportunityRowTraceRecord,OPPORTUNITY_ROW_TRACE_ARTIFACT_ID,OPPORTUNITY_ROW_TRACE_SCHEMA,serializeOpportunityRowTraceRecord} from '../research/opportunity-row-trace.mjs';

test('Opportunity admission contract requires identity, membership, all grades, and complete outcome source roles', () => {
  for (const role of [
    'security_identity','historical_membership','outcome_entry','outcome_price_bars',
    'outcome_costs','benchmark','terminal_payoff',
  ]) assert(OPPORTUNITY_SOURCE_EVIDENCE_ROLES.includes(role), `missing required role ${role}`);
  for (const factor of [
    'valuation','catalysts','financialStrength','earningsQuality',
    'competitivePosition','downsideRisk','management','technicalTiming',
  ]) assert(OPPORTUNITY_SOURCE_EVIDENCE_ROLES.includes(`feature:${factor}`), `missing feature role ${factor}`);
  assert.deepEqual(Object.keys(OPPORTUNITY_SOURCE_EVIDENCE_FIELDS).sort(), [...OPPORTUNITY_SOURCE_EVIDENCE_ROLES].sort());
  for (const role of OPPORTUNITY_SOURCE_EVIDENCE_ROLES) {
    const fields = OPPORTUNITY_SOURCE_EVIDENCE_FIELDS[role];
    assert(fields.length > 0, `role has no required field map ${role}`);
    assert(fields.every(field => field.observationPath.startsWith('/') && field.recordPath.startsWith('/fields/')));
  }
  for (const factor of ['valuation','catalysts','financialStrength','earningsQuality','competitivePosition','downsideRisk','management','technicalTiming']) {
    const fields = OPPORTUNITY_SOURCE_EVIDENCE_FIELDS[`feature:${factor}`];
    assert(fields.some(field => field.observationPath === `/features/${factor}`));
    assert(fields.some(field => field.observationPath === `/factorAudit/${factor}`), `grade replay evidence missing ${factor}`);
  }
  assert(OPPORTUNITY_SOURCE_EVIDENCE_FIELDS.outcome_price_bars.some(field => field.observationPath === '/outcome/sourcePriceBarsRef/recordId'));
  assert(OPPORTUNITY_SOURCE_EVIDENCE_FIELDS.outcome_price_bars.every(field=>field.recordPath.startsWith('/fields/')));
  for(const [prefix,policyPath] of [['execution_cost','/outcome/costPolicy'],['benchmark_execution_cost','/benchmark/sourceValues/costPolicy']]) {
    for(const [index,component] of OPPORTUNITY_EXECUTION_COST_COMPONENTS.entries()) {
      const role=`${prefix}:${component}`;
      assert(OPPORTUNITY_SOURCE_EVIDENCE_ROLES.includes(role),`missing fixed cost evidence role ${role}`);
      const fields=OPPORTUNITY_SOURCE_EVIDENCE_FIELDS[role];
      for(const suffix of ['/roundTripBps','/assumption','/sourceEvidenceRef/artifactId','/sourceEvidenceRef/recordId','/sourceEvidenceRef/source','/sourceEvidenceRef/evidenceRef','/sourceEvidenceRef/availableAt']) {
        assert(fields.some(field=>field.observationPath===`${policyPath}/components/${index}${suffix}`),`missing required cost source field ${role}${suffix}`);
      }
    }
  }
});

test('trusted source manifest independently pins the compact outcome-bars sidecar',async()=>{
 const sha256=value=>createHash('sha256').update(value).digest('hex');
 const get=(root,pointer)=>pointer.slice(1).split('/').reduce((value,key)=>value[key.replace(/~1/g,'/').replace(/~0/g,'~')],root);
 const set=(root,pointer,value)=>{
  const keys=pointer.slice(1).split('/').map(key=>key.replace(/~1/g,'/').replace(/~0/g,'~'));
  let target=root;
  for(let index=0;index<keys.length-1;index++){
   const key=keys[index],next=keys[index+1];
   if(target[key]==null)target[key]=/^\d+$/.test(next)?[]:{};
   target=target[key];
  }
  target[keys.at(-1)]=structuredClone(value);
 };
 const row={symbol:'S',firmId:'CIK',asOf:'2026-01-01',securityMaster:{securityId:'PERMNO',issuerId:'CIK',listedAtAsOf:true,membershipEvidence:{recordSha256:'a'.repeat(64)}},
  outcome:{entryAt:'2026-01-02',exitAt:'2026-07-04',source:'fixture:prices',costBps:30,terminalPayoffApplicable:false,terminalPayoffEvidence:null,returnCalculation:{entryPrice:10},sourcePriceBarsRef:null,costPolicy:null},
  benchmark:{source:'fixture:benchmark',currency:'USD',entryAt:'2026-01-02',exitAt:'2026-07-04',availableAt:'2026-07-05',sourceValues:{entryPrice:10,grossReturn:.1,roundTripBps:30,costPolicy:null,entryAt:'2026-01-02',exitAt:'2026-07-04',currency:'USD',shareBasis:'entry-share-equivalent',observations:[{at:'2026-01-02',close:10,dividend:0},{at:'2026-07-04',close:11,dividend:0}]}},features:{},factorAudit:{},sourceEvidenceBindings:[]};
 const makePolicy=(prefix)=>({version:'opportunity-round-trip-cost-v1',calibrationStatus:'ASSUMPTION_ONLY_UNCALIBRATED',method:'component_sum_round_trip_bps',roundTripBps:30,components:OPPORTUNITY_EXECUTION_COST_COMPONENTS.map(id=>({id,roundTripBps:10,assumption:`fixture ${id}`,sourceEvidenceRef:{artifactId:'other',recordId:`${prefix}-${id}`,source:`source:${prefix}:${id}`,evidenceRef:`ref:${prefix}:${id}`,availableAt:'2020-01-01',recordSha256:null}}))});
 row.outcome.costPolicy=makePolicy('outcome');row.benchmark.sourceValues.costPolicy=makePolicy('benchmark');
 for(const factor of ['valuation','catalysts','financialStrength','earningsQuality','competitivePosition','downsideRisk','management','technicalTiming']){row.features[factor]=.5;row.factorAudit[factor]={score:5};}
 const payload=createOpportunityOutcomeBarsRecord({securityId:'PERMNO',issuerId:'CIK',asOf:row.asOf,entryAt:row.outcome.entryAt,exitAt:row.outcome.exitAt,source:row.outcome.source,bars:[{at:row.outcome.entryAt,close:10,dividend:0},{at:row.outcome.exitAt,close:11,dividend:.1}],benchmarkObservations:row.benchmark.sourceValues.observations,benchmarkSource:row.benchmark.source,benchmarkEntryAt:row.benchmark.entryAt,benchmarkExitAt:row.benchmark.exitAt,benchmarkCurrency:row.benchmark.currency,benchmarkShareBasis:row.benchmark.sourceValues.shareBasis});
 row.outcome.sourcePriceBarsRef=payload.reference;
 row.benchmark.sourceValuesRef=payload.reference.benchmarkReference;delete row.benchmark.sourceValues.observations;
 const records=[],bindings=[];
 const makeRecord=(role,source,recordId)=>{
  const fields={};
  for(const mapping of OPPORTUNITY_SOURCE_EVIDENCE_FIELDS[role])set(fields,mapping.recordPath.replace(/^\/fields/,''),get(row,mapping.observationPath));
  const content={recordId,role,source,fields};
  return {...content,recordSha256:sourceEvidenceRecordSha256(content)};
 };
 for(const [prefix,policy] of [['execution_cost',row.outcome.costPolicy],['benchmark_execution_cost',row.benchmark.sourceValues.costPolicy]]){
  for(const component of policy.components){
   const role=`${prefix}:${component.id}`,ref=component.sourceEvidenceRef;
   const record=makeRecord(role,ref.source,ref.recordId);
   ref.recordSha256=record.recordSha256;records.push(record);
   bindings.push({role,artifactId:'other',recordId:record.recordId,source:record.source,recordSha256:record.recordSha256,fieldBindings:OPPORTUNITY_SOURCE_EVIDENCE_FIELDS[role]});
  }
 }
 for(const role of OPPORTUNITY_SOURCE_EVIDENCE_ROLES){
  if(role==='outcome_price_bars'||role==='benchmark_price_bars'||role.startsWith('execution_cost:')||role.startsWith('benchmark_execution_cost:'))continue;
  const recordId=`record-${role.replaceAll(':','-')}`,source=`source:${role}`;
  const record=makeRecord(role,source,recordId);records.push(record);
  bindings.push({role,artifactId:'other',recordId,source,recordSha256:record.recordSha256,fieldBindings:OPPORTUNITY_SOURCE_EVIDENCE_FIELDS[role]});
 }
 const barsBinding={role:'outcome_price_bars',artifactId:OPPORTUNITY_OUTCOME_BARS_ARTIFACT_ID,recordId:payload.record.recordId,source:payload.record.source,recordSha256:payload.record.recordSha256,fieldBindings:OPPORTUNITY_SOURCE_EVIDENCE_FIELDS.outcome_price_bars};
 const benchmarkBarsBinding={role:'benchmark_price_bars',artifactId:OPPORTUNITY_OUTCOME_BARS_ARTIFACT_ID,recordId:payload.record.recordId,source:payload.record.fields.benchmarkReference.source,recordSha256:payload.record.recordSha256,fieldBindings:OPPORTUNITY_SOURCE_EVIDENCE_FIELDS.benchmark_price_bars};
 bindings.push(barsBinding,benchmarkBarsBinding);row.sourceEvidenceBindings=bindings;
 const tracePayload=createOpportunityRowTraceRecord({securityId:'PERMNO',issuerId:'CIK',asOf:row.asOf,dataRights:{researchUse:true,license:'fixture',evidence:'fixture',review:{status:'approved',reviewer:'reviewer',scope:'fixture',evidence:'fixture',reviewedAt:'2020-01-01'},sourceReviews:[]},factorAudit:row.factorAudit,sourceEvidenceBindings:bindings});
 row.traceRef=tracePayload.reference;
 const otherContent=records.sort((a,b)=>a.recordId<b.recordId?-1:a.recordId>b.recordId?1:0).map(canonicalEvidenceJson).join('\n')+'\n';
 const barsContent=`${serializeOpportunityOutcomeBarsRecord(payload.record)}\n`;
 const traceContent=`${serializeOpportunityRowTraceRecord(tracePayload.record)}\n`;
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'radar-opportunity-trusted-bars-'));
 await fs.writeFile(path.join(root,'other.jsonl'),otherContent);await fs.writeFile(path.join(root,'bars.jsonl'),barsContent);await fs.writeFile(path.join(root,'trace.jsonl'),traceContent);
 const manifest={schemaVersion:'source-evidence-bundle-v1',artifacts:[
  {artifactId:'other',path:'other.jsonl',bytes:Buffer.byteLength(otherContent),sha256:sha256(otherContent),recordCount:records.length},
  {artifactId:OPPORTUNITY_OUTCOME_BARS_ARTIFACT_ID,path:'bars.jsonl',bytes:Buffer.byteLength(barsContent),sha256:sha256(barsContent),recordCount:1},
  {artifactId:OPPORTUNITY_ROW_TRACE_ARTIFACT_ID,path:'trace.jsonl',bytes:Buffer.byteLength(traceContent),sha256:sha256(traceContent),recordCount:1},
 ]};
 const manifestBytes=`${canonicalEvidenceJson(manifest)}\n`;await fs.writeFile(path.join(root,'manifest.json'),manifestBytes);
 const expected={schemaVersion:OPPORTUNITY_OUTCOME_BARS_SCHEMA,artifactId:OPPORTUNITY_OUTCOME_BARS_ARTIFACT_ID,path:'bars.jsonl',bytes:Buffer.byteLength(barsContent),sha256:sha256(barsContent),recordCount:1};
 const expectedTrace={schemaVersion:OPPORTUNITY_ROW_TRACE_SCHEMA,artifactId:OPPORTUNITY_ROW_TRACE_ARTIFACT_ID,path:'trace.jsonl',bytes:Buffer.byteLength(traceContent),sha256:sha256(traceContent),recordCount:1};
 const options={evidenceRoot:root,trustedManifestSha256:sha256(manifestBytes),outcomeBarsArtifact:expected,rowTraceArtifact:expectedTrace};
 const verified=await verifyOpportunitySourceEvidence([row],options);
 assert.equal(verified.status,'VERIFIED_INTEGRITY_ONLY',JSON.stringify(verified.errors));assert.equal(verified.authenticity,'NOT_ESTABLISHED');
 const streamedVerified=await verifyOpportunitySourceEvidence(undefined,{...options,expectedObservationCount:1,streamTraceObservations:async visit=>visit(row)});
 assert.equal(streamedVerified.status,'VERIFIED_INTEGRITY_ONLY',JSON.stringify(streamedVerified.errors));
 assert.equal(streamedVerified.verifiedObservations,1);
 for(const role of ['outcome_price_bars','benchmark_price_bars'])for(const malformed of ['non-array','duplicate-pair','extra-pair']){
  const candidate=structuredClone(row),binding=candidate.sourceEvidenceBindings.find(item=>item.role===role);
  if(malformed==='non-array')binding.fieldBindings={observationPath:'/unexpected',recordPath:'/fields/unexpected'};
  else if(malformed==='duplicate-pair')binding.fieldBindings.push(structuredClone(binding.fieldBindings[0]));
  else binding.fieldBindings.push({observationPath:'/unexpected',recordPath:'/fields/unexpected'});
  const checked=await verifyOpportunitySourceEvidence([candidate],options);
  assert.equal(checked.status,'INVALID',`${role} ${malformed} must fail closed`);
  assert(checked.errors.some(error=>error.includes(`${role} binding`)||error.includes('evidence binding')||error.includes('source evidence binding')),
   `${role} ${malformed} should return a structured binding error: ${JSON.stringify(checked.errors)}`);
 }
 await fs.writeFile(path.join(root,'bars.jsonl'),`${serializeOpportunityOutcomeBarsRecord({...payload.record,fields:{...payload.record.fields,bars:[...payload.record.fields.bars,{at:'2026-07-03',close:99,dividend:0}]},recordSha256:'0'.repeat(64)})}\n`);
 const tampered=await verifyOpportunitySourceEvidence([row],options);
 assert.equal(tampered.status,'INVALID');assert(tampered.errors.length>0, 'tampered raw sidecar must be rejected');
});
