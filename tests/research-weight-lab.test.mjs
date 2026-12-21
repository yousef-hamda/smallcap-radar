import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {JSONL_INPUT_BUDGET,OPPORTUNITY_OUTCOME_METHOD,OPPORTUNITY_TARGET,averagePrecision,inspectJsonlBufferBudget,monthlyRankingMetrics,runLab,validateOpportunityRowStream,validateRows} from '../research/weight-lab.mjs';
import {opportunityCoverageSourceLineage} from '../research/opportunity-panel-evidence.mjs';
import {OPPORTUNITY_SOURCE_EVIDENCE_FIELDS} from '../research/opportunity-source-evidence.mjs';
import {OPPORTUNITY_OUTCOME_BARS_ARTIFACT_ID,OPPORTUNITY_OUTCOME_BARS_RELATIVE_SUFFIX,OPPORTUNITY_OUTCOME_BARS_SCHEMA,createOpportunityOutcomeBarsRecord,serializeOpportunityOutcomeBarsRecord} from '../research/opportunity-outcome-bars.mjs';
import {createOpportunityRowTraceRecord,OPPORTUNITY_ROW_TRACE_ARTIFACT_ID,OPPORTUNITY_ROW_TRACE_SCHEMA,OPPORTUNITY_ROW_TRACE_SUFFIX,serializeOpportunityRowTraceRecord} from '../research/opportunity-row-trace.mjs';
import {ensureSyntheticRightsSnapshot,syntheticOpportunityPanelEvidence} from './opportunity-panel-evidence-fixture.mjs';
import {syntheticOpportunityCostPolicy} from './opportunity-cost-policy-fixture.mjs';

test.before(async()=>{await ensureSyntheticRightsSnapshot();});

const sourceReviews=references=>[...new Set(references)].map(source=>({source,researchUse:true,machineLearningTraining:true,license:'CC0-1.0',evidence:'Synthetic test source license record',licenseEvidence:{url:'https://example.test/licenses/synthetic',snapshotRef:'test-fixtures/synthetic-terms.txt',snapshotSha256:'20be0914c5832b7ed77326b61a4056a390db3fd2f4152ff97876b72d9e847ac0',capturedAt:'2020-01-01'},review:{status:'approved',reviewer:'Synthetic test reviewer',reviewedAt:'2020-01-01',scope:'Synthetic fixture machine-learning test',evidence:'Synthetic source-rights review record'}}));
const sha256=value=>createHash('sha256').update(value).digest('hex');
const syntheticTechnicalAudit=value=>{
 const score=value==null?0:value*10,price=100*(1+(score-5)/20),low=score===0?price:price-50,high=score===0?price+100:low+500/score;
 return {score,featureValue:value,coverageState:value==null?'missing':'sourced',proxy:true,sources:value==null?[]:['SYNTHETIC TEST FIXTURE'],calculation:{rubricId:'technicalTiming-model-v5-opportunity',inputs:[
  {name:'moving-average:weight',value:40},{name:'moving-average:grade',value:score},{name:'moving-average:price',value:price},{name:'moving-average:ma30w',value:100},
  {name:'range:weight',value:30},{name:'range:grade',value:score},{name:'range:price',value:price},{name:'range:low52w',value:low},{name:'range:high52w',value:high},
  {name:'trailing-return:weight',value:30},{name:'trailing-return:grade',value:score},{name:'trailing-return:return12m',value:(score-5)/10},
 ]}};
};
const syntheticCatalystAudit=(value,sources)=>{
 const unavailable=value==null;
 return {score:0,featureValue:unavailable?null:0,coverageState:unavailable?'missing':'sourced',proxy:true,sources:unavailable?[]:sources,calculation:{rubricId:'catalysts-model-v5-opportunity',inputs:[
  {name:'growth-momentum:weight',value:50},{name:'growth-momentum:grade',value:unavailable?'missing-zero':0},{name:'growth-momentum:revenueGrowth',value:unavailable?'missing':.1},
  {name:'backlog:weight',value:30},{name:'backlog:grade',value:'missing-zero'},{name:'backlog:backlog',value:'missing'},{name:'backlog:revenue',value:100},
  {name:'earnings-window:weight',value:20},{name:'earnings-window:grade',value:'missing-zero'},{name:'earnings-window:nextEarnings',value:'missing'},
 ]}};
};
const syntheticFactorAudit=(id,value,sources)=>{
 const specs={
  financialStrength:[['cash-debt',40,[['cash',100],['debt',100]],5],['fcf-margin',40,[['fcf',5],['revenue',100]],2.5],['runway',20,[['cash',100],['fcf',5]],10]],
  earningsQuality:[['profit-margin',30,[['netIncome',10],['revenue',100]],5],['fcf-margin',40,[['fcf',7.954545454545454],['revenue',100]],3.977272727272727],['cash-conversion',30,[['fcf',7.954545454545454],['netIncome',10]],6.363636363636363]],
  downsideRisk:[['cash-debt',40,[['cash',130],['debt',100]],6.5],['dilution',30,[['dilution',.125]],5],['financing-review',30,[['deathSpiral','elevated']],3]],
  management:[['dilution-discipline',40,[['dilution',.06875]],7.25],['insider-purchase-materiality',30,[],null],['earnings-outcome',30,[['lastEarningsStatus','إيجابي']],7]],
 }[id];
 const unavailable=value==null;
 const inputs=specs.flatMap(([name,weight,raw,grade])=>[
  {name:`${name}:weight`,value:weight},{name:`${name}:grade`,value:unavailable||grade===null?'missing-zero':grade},
  ...raw.map(([key,input])=>({name:`${name}:${key}`,value:unavailable?'missing-or-ineligible':input})),
 ]);
 const score=unavailable?0:5;
 return {score,featureValue:unavailable?null:score/10,coverageState:unavailable?'missing':'sourced',proxy:true,sources:unavailable?[]:sources,calculation:{rubricId:`${id}-model-v5-opportunity`,inputs}};
};
async function writeOpportunityFixture(input, rows=[]) {
 const compactRows=[],barRecords=[],traceRecords=[];
 for(const original of rows){
  const row={...original,outcome:{...original.outcome},sourceEvidenceBindings:[...(original.sourceEvidenceBindings??[])]};
  const bars=row.outcome.sourcePriceBars;
  if(Array.isArray(bars)){
   const benchmarkValues=row.benchmark.sourceValues;
   const benchmarkObservations=[
    {at:row.benchmark.entryAt,close:benchmarkValues.entryPrice,dividend:0},
    {at:row.benchmark.exitAt,close:benchmarkValues.entryPrice*(1+benchmarkValues.grossReturn),dividend:0},
   ];
   const payload=createOpportunityOutcomeBarsRecord({securityId:row.securityMaster.securityId,issuerId:row.securityMaster.issuerId,asOf:row.asOf,entryAt:row.outcome.entryAt,exitAt:row.outcome.exitAt,source:row.outcome.source,bars,benchmarkObservations,benchmarkSource:row.benchmark.source,benchmarkEntryAt:row.benchmark.entryAt,benchmarkExitAt:row.benchmark.exitAt,benchmarkCurrency:row.benchmark.currency,benchmarkShareBasis:row.benchmark.sourceValues.shareBasis});
   delete row.outcome.sourcePriceBars;
   row.outcome.sourcePriceBarsRef=payload.reference;
   row.benchmark.sourceValuesRef=payload.reference.benchmarkReference;delete row.benchmark.sourceValues.observations;
   row.sourceEvidenceBindings=row.sourceEvidenceBindings.filter(binding=>!['outcome_price_bars','benchmark_price_bars'].includes(binding.role));
   row.sourceEvidenceBindings.push({role:'outcome_price_bars',artifactId:payload.reference.artifactId,recordId:payload.reference.recordId,source:payload.reference.source,recordSha256:payload.reference.recordSha256,fieldBindings:OPPORTUNITY_SOURCE_EVIDENCE_FIELDS.outcome_price_bars});
   row.sourceEvidenceBindings.push({role:'benchmark_price_bars',artifactId:payload.reference.artifactId,recordId:payload.reference.recordId,source:payload.reference.benchmarkReference.source,recordSha256:payload.reference.recordSha256,fieldBindings:OPPORTUNITY_SOURCE_EVIDENCE_FIELDS.benchmark_price_bars});
   barRecords.push(payload.record);
   const trace=createOpportunityRowTraceRecord({securityId:row.securityMaster.securityId,issuerId:row.securityMaster.issuerId,asOf:row.asOf,dataRights:row.dataRights,factorAudit:row.factorAudit,sourceEvidenceBindings:row.sourceEvidenceBindings});
   row.traceRef=trace.reference;traceRecords.push(trace.record);delete row.dataRights;delete row.factorAudit;delete row.sourceEvidenceBindings;
  }
  compactRows.push(row);
 }
 compactRows.sort((a,b)=>Date.parse(a.asOf)-Date.parse(b.asOf)||(a.securityMaster.securityId<b.securityMaster.securityId?-1:a.securityMaster.securityId>b.securityMaster.securityId?1:0));
 barRecords.sort((a,b)=>Date.parse(a.fields.asOf)-Date.parse(b.fields.asOf)||(a.fields.securityId<b.fields.securityId?-1:a.fields.securityId>b.fields.securityId?1:0));
 traceRecords.sort((a,b)=>Date.parse(a.fields.asOf)-Date.parse(b.fields.asOf)||(a.fields.securityId<b.fields.securityId?-1:a.fields.securityId>b.fields.securityId?1:0));
 const content=compactRows.map(JSON.stringify).join('\n')+(compactRows.length?'\n':'');
 const barsContent=barRecords.map(serializeOpportunityOutcomeBarsRecord).join('\n')+(barRecords.length?'\n':'');
 const traceContent=traceRecords.map(serializeOpportunityRowTraceRecord).join('\n')+(traceRecords.length?'\n':'');
 await fs.writeFile(input,content);
 await fs.writeFile(`${input}${OPPORTUNITY_OUTCOME_BARS_RELATIVE_SUFFIX}`,barsContent,{mode:0o600});
 await fs.chmod(`${input}${OPPORTUNITY_OUTCOME_BARS_RELATIVE_SUFFIX}`,0o600);
 await fs.writeFile(`${input}${OPPORTUNITY_ROW_TRACE_SUFFIX}`,traceContent,{mode:0o600});
 await fs.chmod(`${input}${OPPORTUNITY_ROW_TRACE_SUFFIX}`,0o600);
 const observed=compactRows.flatMap(row=>[row.outcome?.observedAt,row.benchmark?.availableAt]).map(Date.parse).filter(Number.isFinite);
 const cutoff=new Date(Math.max(Date.parse('2020-01-01'),...observed)).toISOString();
 await fs.writeFile(`${input}.manifest.json`,JSON.stringify({status:'PANEL_ONLY_NOT_A_MODEL',admissionStatus:'SOURCE_EVIDENCE_AND_CALCULATION_REPLAY_REQUIRED',trainingEligible:false,strategy:'opportunity',targetId:OPPORTUNITY_TARGET,outcomeMethod:OPPORTUNITY_OUTCOME_METHOD,executionCostPolicy:{version:'opportunity-round-trip-cost-v1',calibrationStatus:'ASSUMPTION_ONLY_UNCALIBRATED',components:['commissions_and_regulatory_fees','bid_ask_spread_and_slippage','market_impact'],empiricalCalibration:'NOT_ESTABLISHED'},outcomeBarsArtifact:{schemaVersion:OPPORTUNITY_OUTCOME_BARS_SCHEMA,artifactId:OPPORTUNITY_OUTCOME_BARS_ARTIFACT_ID,path:`${path.basename(input)}${OPPORTUNITY_OUTCOME_BARS_RELATIVE_SUFFIX}`,bytes:Buffer.byteLength(barsContent),sha256:sha256(barsContent),recordCount:barRecords.length},rowTraceArtifact:{schemaVersion:OPPORTUNITY_ROW_TRACE_SCHEMA,artifactId:OPPORTUNITY_ROW_TRACE_ARTIFACT_ID,path:`${path.basename(input)}${OPPORTUNITY_ROW_TRACE_SUFFIX}`,bytes:Buffer.byteLength(traceContent),sha256:sha256(traceContent),recordCount:traceRecords.length},modelMinimum:{rows:10000,issuers:1000,months:60,developmentHistoryFloorMonths:60,historyGateScope:'DEVELOPMENT_FLOOR_DIAGNOSTIC_ONLY'},finalTestWindow:{blockLengthMonths:6,minimumIndependentBlocks:8,minimumContiguousTestMonths:48,approximateContinuousHistoryMonthsAt20PercentTestSplit:240,gate:'derived from actual paired test months and calendar gaps before fitting, threshold selection, or final-test ledger access'},features:['valuation','catalysts','financialStrength','earningsQuality','competitivePosition','downsideRisk','management','technicalTiming'],inputSha256:sha256('synthetic fixture raw source'),outputSha256:sha256(content),cutoff,counts:{inputSignals:compactRows.length,matureRows:compactRows.length,pendingRows:0,censored:0,rejected:0,issuers:new Set(compactRows.map(row=>String(row.firmId??''))).size}}));
}
const withEvidence=row=>{
 if(row.outcome?.targetId==='opportunity-net-total-return-50pct-183d-v2'&&row.features?.catalysts!=null)row.features={...row.features,catalysts:0};
 const ids=Object.entries(row.features??{}).filter(([,value])=>value!=null).map(([id])=>id);
 const sources={...Object.fromEntries(ids.map(id=>[id,['SYNTHETIC TEST FIXTURE']])),...(row.sources??{})};
 for(const id of ids)if(typeof sources[id]==='string')sources[id]=[sources[id]];
 const featureLineage=ids.flatMap(id=>(sources[id]??[]).map(source=>({role:`feature:${id}`,source})));
 const opportunity=row.outcome?.targetId==='opportunity-net-total-return-50pct-183d-v2';
 let benchmarkCostPolicy=null;
 if(opportunity){
  const costAvailableAt=new Date(Date.parse(row.outcome.entryAt)-86400000).toISOString().slice(0,10);
  row.outcome={...row.outcome,costPolicy:syntheticOpportunityCostPolicy(row.outcome.costBps??50,costAvailableAt)};
  const benchmarkCost=row.benchmark.roundTripBps>0?row.benchmark.roundTripBps:5;
  row.benchmark={...row.benchmark,roundTripBps:benchmarkCost};
  benchmarkCostPolicy=syntheticOpportunityCostPolicy(benchmarkCost,costAvailableAt);
 }
 const panelEvidence=opportunity?syntheticOpportunityPanelEvidence({securityId:row.securityMaster.securityId,symbol:row.symbol,asOf:row.asOf,entryAt:row.outcome.entryAt,observedUntil:new Date(Math.max(Date.parse(row.outcome.observedAt),Date.parse(row.benchmark.availableAt))).toISOString().slice(0,10)}):null;
 const sourceLineage=opportunity?[
  ...featureLineage,
  {role:'market_prices',source:row.outcome.source},
  {role:'benchmark',source:row.benchmark.source},
  {role:'security_identity',source:row.securityMaster.issuerMappingEvidence.source},
  ...row.outcome.costPolicy.components.map(component=>({role:`execution_cost:${component.id}`,source:component.sourceEvidenceRef.source})),
  ...benchmarkCostPolicy.components.map(component=>({role:`benchmark_execution_cost:${component.id}`,source:component.sourceEvidenceRef.source})),
  ...opportunityCoverageSourceLineage({...row,securityMaster:{...row.securityMaster,membershipEvidence:panelEvidence.membershipEvidence},coverage:panelEvidence.coverage}),
  ...(row.outcome.terminalPayoffEvidence?[{role:'terminal_payoff',source:row.outcome.terminalPayoffEvidence.source}]:[]),
 ]:featureLineage;
 const references=sourceLineage.map(entry=>entry.source);
 const dataRights={researchUse:true,license:'CC0-1.0',evidence:'Synthetic test fixture only',review:{status:'approved',reviewer:'Synthetic test reviewer',reviewedAt:'2020-01-01',scope:'Synthetic fixture only',evidence:'Synthetic test record'},...(row.dataRights??{}),sourceReviews:sourceReviews(references)};
 let replayFields={};
 if(opportunity){
  const outcome=row.outcome,calc=outcome.returnCalculation,entryAt=outcome.entryAt,exitAt=outcome.exitAt;
  const terminal=outcome.terminalPayoffIncluded===true;
  const priorBarAt=terminal?new Date(Date.parse(exitAt)-86400000).toISOString().slice(0,10):exitAt;
  const exitClose=terminal?calc.entryPrice:calc.exitValuePerEntryShare;
  const sourcePriceBars=[
   {at:entryAt,close:calc.entryPrice,dividend:0},
   {at:priorBarAt,close:exitClose,dividend:calc.cashDividendsPerEntryShare},
  ];
  const benchmark=row.benchmark,benchmarkCost=benchmark.roundTripBps,benchmarkGross=benchmark.netReturn+benchmarkCost/10000;
  replayFields={
   outcome:{...outcome,terminalPayoffApplicable:terminal,sourcePriceBars},
   factorAudit:{...Object.fromEntries(Object.entries(row.features??{}).map(([id,value])=>[id,id==='technicalTiming'?syntheticTechnicalAudit(value):id==='catalysts'?syntheticCatalystAudit(value,value==null?[]:(sources[id]??[])):['financialStrength','earningsQuality','downsideRisk','management'].includes(id)?syntheticFactorAudit(id,value,value==null?[]:(sources[id]??[])):{score:value==null?0:value*10,featureValue:value,coverageState:value==null?'missing':'sourced',proxy:true,calculation:null,sources:value==null?[]:(sources[id]??[])}]))},
  benchmark:{...benchmark,sourceValues:{shareBasis:'entry-share-equivalent',entryPrice:1,observations:[{at:benchmark.entryAt,close:1,dividend:0},{at:benchmark.exitAt,close:1+benchmarkGross,dividend:0}],grossReturn:benchmarkGross,roundTripBps:benchmarkCost,costPolicy:benchmarkCostPolicy,entryAt:benchmark.entryAt,exitAt:benchmark.exitAt,currency:benchmark.currency}},
  };
 }
 return {...row,...replayFields,...(opportunity?{securityMaster:{...row.securityMaster,membershipEvidence:panelEvidence.membershipEvidence},coverage:panelEvidence.coverage}:{}),dataRights,sourceLineage,availableAt:{...Object.fromEntries(ids.map(id=>[id,row.asOf])),...(row.availableAt??{})},periodEnd:{...Object.fromEntries(ids.map(id=>[id,row.asOf])),...(row.periodEnd??{})},sources};
};

function opportunityValidationFixture({securityId='PERMNO-STREAM-1',firmId='CIK-STREAM-1',asOf='2023-01-01'}={}){
 return withEvidence({symbol:securityId,firmId,asOf,features:{valuation:.5,catalysts:.5,financialStrength:.5,earningsQuality:.5,competitivePosition:.5,downsideRisk:.5,management:.5,technicalTiming:.5},safety:{tradable:'PASS',conflict:'PASS',criticalData:'PASS'},securityMaster:{securityId,issuerId:firmId,issuerMappingEvidence:{source:'Synthetic fixture',availableAt:'2022-12-31',recordSha256:'a'.repeat(64)},listedAtAsOf:true,securityType:'us-common-equity',statusAtOutcome:'listed'},benchmark:{score:.5,source:'Synthetic locked benchmark',currency:'USD',entryAt:'2023-01-03',exitAt:'2023-07-05',availableAt:'2023-07-05',netReturn:.04},outcome:{targetId:OPPORTUNITY_TARGET,method:OPPORTUNITY_OUTCOME_METHOD,label:0,grossReturn:.2,netReturn:.198,costBps:20,netUtility:.198,entryAt:'2023-01-03',exitAt:'2023-07-05',observedAt:'2023-07-05',dividendsIncluded:true,corporateActionsApplied:true,currency:'USD',priceAdjustment:'split-adjusted-entry-share-equivalent-close-separate-cash-dividends',dividendBasis:'ex-date-cash-per-entry-share-equivalent',terminalPayoffIncluded:false,returnCalculation:{shareBasis:'entry-share-equivalent',entryPrice:10,exitValuePerEntryShare:12,cashDividendsPerEntryShare:0},source:'Synthetic outcome fixture'}});
}

function diagnosticSink(batchSize){
 return {staged:[],committed:null,rolledBack:false,async begin(){this.staged=[];},async writeBatch(entries){assert(entries.length<=batchSize);this.staged.push(...entries.map(entry=>structuredClone(entry)));},async commit(){this.committed=this.staged;},async rollback(){this.rolledBack=true;this.staged=[];}};
}

test('streamed Opportunity row validation exactly matches array validation and writes bounded complete diagnostics',async()=>{
 const valid=opportunityValidationFixture();
 const invalid=structuredClone(opportunityValidationFixture({securityId:'PERMNO-STREAM-2',firmId:'CIK-STREAM-2',asOf:'2023-02-01'}));
 invalid.features.valuation=1.5;
 const conflicting=structuredClone(opportunityValidationFixture({securityId:'PERMNO-STREAM-3',firmId:'CIK-STREAM-3',asOf:'2023-01-01'}));
 conflicting.coverage.attestations[0].auditReportSha256='f'.repeat(64);
 const rows=[valid,invalid,valid,conflicting];
 const replayErrors=new Map([[1,['PERMNO-STREAM-2:2023-02-01: synthetic sidecar replay failure']]]);
 const verifiedOutcomeBars=new Set(rows.map((_,index)=>index));
 const expected=validateRows(rows,'opportunity',Date.parse('2026-10-29'),{verifiedOutcomeBars,outcomeReplayErrors:replayErrors});
 const compact=rows.map(row=>{const value=structuredClone(row);delete value.dataRights;delete value.factorAudit;delete value.sourceEvidenceBindings;return value;});
 const sink=diagnosticSink(2);
 const result=await validateOpportunityRowStream({
  streamRows:async function*(){for(const row of compact)yield structuredClone(row);},
  expectedRowCount:compact.length,cutoff:'2026-10-29',featureIds:Object.keys(valid.features),batchSize:2,maxErrorSamples:1,sink,
  expandTrace:async(_row,index)=>rows[index],
  outcomeReplayStatus:async(_row,index)=>({verified:true,errors:replayErrors.get(index)??[]}),
 });
 assert.deepEqual(sink.committed.map(entry=>entry.errors),expected.rowErrors);
 assert.equal(result.rows,rows.length);assert.equal(result.errorCount,expected.errors.length);assert.equal(result.rejectedRows,expected.rowErrors.filter(errors=>errors.length).length);
 assert.equal(result.errorSamples.length,1);assert.equal(result.errorSamplesTruncated,true);assert.equal(result.coverageConflictCohorts,1);
 assert(sink.committed[2].errors.some(error=>error.includes('duplicate observation')));
 assert(sink.committed[1].errors.some(error=>error.includes('synthetic sidecar replay failure')));
 assert(sink.committed[0].errors.some(error=>error.includes('conflicts with another row')));
 assert(sink.committed[3].errors.some(error=>error.includes('conflicts with another row')));
 assert.equal(sink.rolledBack,false);
});

test('streamed Opportunity validation rolls back diagnostics when replay count or row content/order drifts',async()=>{
 const rows=[opportunityValidationFixture(),opportunityValidationFixture({securityId:'PERMNO-STREAM-4',firmId:'CIK-STREAM-4',asOf:'2023-02-01'})];
 for(const mutateSecondPass of [
  pass=>pass===1?[rows[0]]:rows,
  pass=>pass===1?[rows[1],rows[0]]:rows,
  pass=>pass===1?[{...rows[0],symbol:'CHANGED'} ,rows[1]]:rows,
 ]){
  let pass=0;const sink=diagnosticSink(1);
  await assert.rejects(()=>validateOpportunityRowStream({streamRows:()=>mutateSecondPass(pass++),expectedRowCount:2,cutoff:'2026-10-29',sink,batchSize:1}),/row stream (second pass yielded|order or content changed)/);
  assert.equal(sink.rolledBack,true);assert.equal(sink.committed,null);
 }
 const short=diagnosticSink(1);
 await assert.rejects(()=>validateOpportunityRowStream({streamRows:async function*(){yield rows[0];},expectedRowCount:2,cutoff:'2026-10-29',sink:short}),/first pass yielded 1 rows/);
 assert.equal(short.rolledBack,false);
 const overLimit=diagnosticSink(1);
 await assert.rejects(()=>validateOpportunityRowStream({streamRows:async function*(){},expectedRowCount:50_001,cutoff:'2026-10-29',sink:overLimit}),/bounded validation limit is 50000/);
 assert.equal(overLimit.staged.length,0);assert.equal(overLimit.committed,null);
 const emptyFeatures=diagnosticSink(1);
 await assert.rejects(()=>validateOpportunityRowStream({streamRows:async function*(){},expectedRowCount:0,cutoff:'2026-10-29',featureIds:[],sink:emptyFeatures}),/unique non-empty strings/);
 assert.equal(emptyFeatures.staged.length,0);
 const oversizedRecord=diagnosticSink(1);
 await assert.rejects(()=>validateOpportunityRowStream({streamRows:async function*(){yield {symbol:'X'.repeat(64)};},expectedRowCount:1,cutoff:'2026-10-29',featureIds:['feature'],maxRecordBytes:32,sink:oversizedRecord}),/record limit/);
 assert.equal(oversizedRecord.staged.length,0);
 const oversizedInput=diagnosticSink(1);
 await assert.rejects(()=>validateOpportunityRowStream({streamRows:async function*(){yield {symbol:'A'};yield {symbol:'B'};},expectedRowCount:2,cutoff:'2026-10-29',featureIds:['feature'],maxBytes:20,maxRecordBytes:20,sink:oversizedInput}),/validation limit/);
 assert.equal(oversizedInput.staged.length,0);
});

test('weight lab blocks insufficient data instead of publishing invented weights',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'radar-lab-')),input=path.join(dir,'bounce.jsonl');
 await fs.writeFile(input,JSON.stringify(withEvidence({symbol:'A',asOf:'2024-01-01',features:{collapse:1,reversal:1,liquidity:1,dilution:1,offLow:1,size:1},safety:{tradable:'PASS',conflict:'PASS',criticalData:'PASS'},outcome:{label:1,observedAt:'2024-05-01'}}))+'\n');
 const result=await runLab({strategy:'bounce',input});assert.equal(result.status,'BLOCKED');assert(result.blockers.some(x=>x.includes('rows')));assert.equal(result.modelFitStatus,'not-fit-insufficient-data');assert.equal(result.model,null);assert.deepEqual(result.weights,[]);
 assert.equal(result.evaluationScope,'HISTORICAL_RESEARCH_DIAGNOSTICS_ONLY');assert.equal(result.deploymentEligible,false);assert.equal(result.performanceClaimEligible,false);assert.equal(result.probabilityStatus,'NOT_CALIBRATED');
});

test('top-decile ranking diagnostics rank within each month and weight months equally',()=>{
 const rows=[];
 for(let index=0;index<10;index++)rows.push({asOf:'2024-01-01',symbol:`JAN${index}`,score:10-index,outcome:{label:index===0?0:1,netUtility:index===0?-1:0.2}});
 for(let index=0;index<100;index++)rows.push({asOf:'2024-02-01',symbol:`FEB${index}`,score:100-index,outcome:{label:index<50?1:0,netUtility:index<10?0.5:-0.1}});
 for(let index=0;index<19;index++)rows.push({asOf:'2024-03-01',symbol:`MAR${index}`,score:19-index,outcome:{label:index===1?1:0,netUtility:index===1?1:0}});
 const result=monthlyRankingMetrics(rows,row=>row.score);
 assert.equal(result.rows,129);assert.equal(result.crossSections,3);
 assert(Math.abs(result.topDecileNetUtility - ((-1 + 0.5 + (0.9 / 1.9)) / 3)) < 1e-12);
 assert(Math.abs(result.topDecileLift - ((0 + 2 + 9) / 3)) < 1e-12);
});

test('average precision uses ranking thresholds, groups ties, and reports no-positive samples as unavailable',()=>{
 const rows=[{score:.9,label:1},{score:.8,label:0},{score:.7,label:1},{score:.6,label:0}];
 assert(Math.abs(averagePrecision(rows,row=>row.score)-5/6)<1e-15);
 assert.equal(averagePrecision([{score:.9,label:1},{score:.9,label:0}],row=>row.score),.5);
 assert.equal(averagePrecision([{score:.9,label:0},{score:.8,label:0}],row=>row.score),null);
});

test('weight lab writes a machine-readable blocked admission report when the dataset is absent',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'radar-missing-panel-'));
 const input=path.join(dir,'opportunity.jsonl'),output=path.join(dir,'admission-report.json');
 await fs.writeFile(output,'old public report');await fs.chmod(output,0o644);
 const result=await runLab({strategy:'opportunity',input,output,cutoff:'2026-10-26'});
 assert.equal(result.status,'BLOCKED');
 assert.deepEqual(result.input,{path:input,status:'MISSING'});
 assert.equal(result.datasetHash,null);
 assert.equal(result.modelFitStatus,'not-fit-input-missing');
 assert.equal(result.counts.rawRows,0);
 assert.equal(result.panelManifest.status,'DATASET_MISSING');
 assert.equal(result.blockers.some(reason=>reason.includes('input validation rejected')),false);
 assert.equal(result.model,null);
 assert.deepEqual(result.weights,[]);
 assert(result.blockers.some(reason=>reason.includes('Training dataset file not found')));
 assert.deepEqual(JSON.parse(await fs.readFile(output,'utf8')),result);
 assert.equal((await fs.stat(output)).mode&0o777,0o600,'model reports and any learned weights must be private');
 await assert.rejects(()=>runLab({strategy:'opportunity'}),/input must be a non-empty dataset path/);
});

test('weight lab refuses a symlink report output without changing its target',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'radar-report-symlink-'));
 const input=path.join(dir,'missing.jsonl'),output=path.join(dir,'report.json'),target=path.join(dir,'protected.txt');
 await fs.writeFile(target,'do not overwrite');await fs.symlink(target,output);
 await assert.rejects(runLab({strategy:'opportunity',input,output,cutoff:'2026-10-26'}),/report output must be a regular file/);
 assert.equal(await fs.readFile(target,'utf8'),'do not overwrite');
 assert.equal((await fs.lstat(output)).isSymbolicLink(),true);
 assert.deepEqual((await fs.readdir(dir)).sort(),['protected.txt','report.json']);
});

test('JSONL preflight accepts exact byte and row limits and blocks either overage',()=>{
 assert.deepEqual(inspectJsonlBufferBudget(Buffer.from('a\nb\n'),{maxBytes:4,maxObservations:2}),{
  status:'ACCEPTED',observedBytes:4,observedObservations:2,
 });
 assert.deepEqual(inspectJsonlBufferBudget(Buffer.from('a\nb\n'),{maxBytes:3,maxObservations:2}),{
  status:'BLOCKED_BYTE_LIMIT',observedBytes:4,observedObservations:null,
 });
 assert.deepEqual(inspectJsonlBufferBudget(Buffer.from('a\nb'),{maxBytes:3,maxObservations:1}),{
  status:'BLOCKED_OBSERVATION_LIMIT',observedBytes:3,observedObservations:2,
 });
});

test('over-budget JSONL is blocked before parsing and never fits or accesses the final-test ledger',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'radar-jsonl-budget-'));
 const ledger=path.join(dir,'ledger.jsonl');
 const oversized=path.join(dir,'oversized.jsonl');
 const largeHandle=await fs.open(oversized,'w');
 await largeHandle.truncate(JSONL_INPUT_BUDGET.maxBytes+1);
 await largeHandle.write('{',0,'utf8',0);
 await largeHandle.close();
 const byteBlocked=await runLab({strategy:'bounce',input:oversized,registryPath:ledger});
 assert.equal(byteBlocked.resourcePreflight.status,'BLOCKED_BYTE_LIMIT');
 assert.equal(byteBlocked.input.status,'RESOURCE_BLOCKED');
 assert.equal(byteBlocked.modelFitStatus,'not-fit-input-resource-budget');
 assert.equal(byteBlocked.fitDiagnostics.train.iterations,0);
 assert.equal(byteBlocked.evaluationLedger.status,'NOT_CLAIMED_PREFIT_BLOCKED');
 assert.deepEqual(byteBlocked.weights,[]);
 await assert.rejects(()=>fs.access(ledger));

 const tooManyRows=path.join(dir,'too-many-rows.jsonl');
 await fs.writeFile(tooManyRows,`${'{invalid json}\n'.repeat(JSONL_INPUT_BUDGET.maxObservations+1)}`);
 const rowBlocked=await runLab({strategy:'bounce',input:tooManyRows,registryPath:ledger});
 assert.equal(rowBlocked.resourcePreflight.status,'BLOCKED_OBSERVATION_LIMIT');
 assert.equal(rowBlocked.resourcePreflight.observedObservations,JSONL_INPUT_BUDGET.maxObservations+1);
 assert.equal(rowBlocked.modelFitStatus,'not-fit-input-resource-budget');
 assert.equal(rowBlocked.fitDiagnostics.train.iterations,0);
 assert.equal(rowBlocked.evaluationLedger.status,'NOT_CLAIMED_PREFIT_BLOCKED');
 assert.deepEqual(rowBlocked.weights,[]);
 await assert.rejects(()=>fs.access(ledger));
});

test('weight lab rejects future evidence and duplicate observations',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'radar-lab-')),input=path.join(dir,'core.jsonl');
 const row=withEvidence({symbol:'A',asOf:'2024-01-01',features:{valuation:.5,quality:.5,shareDiscipline:.5,sizeCoverage:.5,growth:.5,insider:.5,marginTrend:.5,entry:.5,balance:.5},availableAt:{valuation:'2025-01-01'},safety:{tradable:'PASS',conflict:'PASS',criticalData:'PASS'},outcome:{label:0,observedAt:'2025-01-01'}});
 await fs.writeFile(input,[row,row].map(JSON.stringify).join('\n'));
 const result=await runLab({strategy:'core',input});assert(result.blockers.some(x=>x.includes('duplicate')));assert(result.blockers.some(x=>x.includes('future evidence')));
});

test('weight lab keeps deterministic diagnostics while withholding tiny-sample model output',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'radar-lab-')),input=path.join(dir,'bounce.jsonl');
 const rows=[];
 for(let month=0;month<12;month++) for(let company=0;company<8;company++){
  const asOf=new Date(Date.UTC(2023,month,1)).toISOString().slice(0,10);
  const collapse=company%4/3, reversal=(month%3)/2, label=collapse>.5?1:0;
  rows.push(withEvidence({symbol:'S'+company,asOf,features:{collapse,reversal,liquidity:.8,dilution:.7,offLow:.6,size:.5},safety:{tradable:'PASS',conflict:'PASS',criticalData:'PASS'},outcome:{label,netUtility:label ? .2 : -.15,observedAt:new Date(Date.UTC(2023,month,25)).toISOString().slice(0,10)}}));
 }
 await fs.writeFile(input,rows.map(JSON.stringify).join('\n'));
 const first=await runLab({strategy:'bounce',input}),second=await runLab({strategy:'bounce',input});
 assert.equal(first.datasetHash,second.datasetHash);assert.equal(first.protocolHash,second.protocolHash);assert.equal(first.evaluationId,second.evaluationId);assert.match(first.protocolHash,/^[a-f0-9]{64}$/);assert.deepEqual(first.weights,second.weights);assert.equal(first.weightBasisPointsTotal,0);
 assert.equal(first.modelFitStatus,'not-fit-insufficient-data');assert.equal(first.model,null);assert.deepEqual(first.weights,[]);
 assert.equal(first.metrics.test,null);assert.equal(first.metrics.firmHoldout,null);
});

test('minimum sample, issuer and history gates apply to Core and Bounce before fitting',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'radar-minimum-all-'));
 const inputs={
  core:{valuation:.5,quality:.5,shareDiscipline:.5,sizeCoverage:.5,growth:.5,insider:.5,marginTrend:.5,entry:.5,balance:.5},
  bounce:{collapse:.5,reversal:.5,liquidity:.5,dilution:.5,offLow:.5,size:.5},
 };
 for(const strategy of ['core','bounce']){
  const input=path.join(dir,`${strategy}.jsonl`);
  const row=withEvidence({symbol:'ONE',firmId:'CIK-ONE',asOf:'2024-01-01',features:inputs[strategy],safety:{tradable:'PASS',conflict:'PASS',criticalData:'PASS'},outcome:{label:1,observedAt:'2024-02-01'}});
  await fs.writeFile(input,JSON.stringify(row)+'\n');
  const result=await runLab({strategy,input,cutoff:'2024-03-01'});
  assert.equal(result.modelFitStatus,'not-fit-insufficient-data');assert.equal(result.model,null);assert.deepEqual(result.weights,[]);
  assert(result.blockers.some(reason=>reason.includes('rows')));assert(result.blockers.some(reason=>reason.includes('issuers')));assert(result.blockers.some(reason=>reason.includes('coverage')));
 }
});

test('Bounce minimum history uses exact calendar-month boundaries',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'radar-bounce-calendar-history-'));
 const features={collapse:.5,reversal:.5,liquidity:.5,dilution:.5,offLow:.5,size:.5};
 const makeRows=lastDate=>[
  withEvidence({symbol:'FIRST',firmId:'CIK-FIRST',asOf:'2010-01-01',features,safety:{tradable:'PASS',conflict:'PASS',criticalData:'PASS'},outcome:{label:0,observedAt:'2010-01-03'}}),
  withEvidence({symbol:'LAST',firmId:'CIK-LAST',asOf:lastDate,features,safety:{tradable:'PASS',conflict:'PASS',criticalData:'PASS'},outcome:{label:1,observedAt:new Date(Date.parse(lastDate)+2*864e5).toISOString().slice(0,10)}}),
 ];
 const exactPath=path.join(dir,'exact.jsonl');await fs.writeFile(exactPath,makeRows('2020-01-01').map(JSON.stringify).join('\n'));
 const exact=await runLab({strategy:'bounce',input:exactPath,cutoff:'2020-02-01'});
 assert.equal(exact.blockers.some(reason=>reason.startsWith('coverage ')),false);
 const shortPath=path.join(dir,'short.jsonl');await fs.writeFile(shortPath,makeRows('2019-12-01').map(JSON.stringify).join('\n'));
 const short=await runLab({strategy:'bounce',input:shortPath,cutoff:'2020-02-01'});
 assert(short.blockers.includes('coverage 119.0 months < 120'));
});

test('minimum independent-issuer gate cannot be satisfied by extra ticker aliases',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'radar-issuer-minimum-')),input=path.join(dir,'aliases.jsonl');
 const features={collapse:.5,reversal:.5,liquidity:.5,dilution:.5,offLow:.5,size:.5};
 const rows=[
  withEvidence({symbol:'OLD',firmId:'CIK-SAME',asOf:'2023-01-01',features,safety:{tradable:'PASS',conflict:'PASS',criticalData:'PASS'},outcome:{label:0,observedAt:'2023-02-01'}}),
  withEvidence({symbol:'NEW',firmId:'CIK-SAME',asOf:'2023-02-01',features,safety:{tradable:'PASS',conflict:'PASS',criticalData:'PASS'},outcome:{label:0,observedAt:'2023-03-01'}}),
 ];
 await fs.writeFile(input,rows.map(JSON.stringify).join('\n'));
 const result=await runLab({strategy:'bounce',input,cutoff:'2024-01-01'});
 assert.equal(result.counts.companies,2);assert.equal(result.counts.firms,1);
 assert(result.blockers.some(reason=>reason==='issuers 1 < 1000'));
});

test('strict report cutoff rejects impossible dates and outcomes not yet observed',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'radar-cutoff-')),input=path.join(dir,'cutoff.jsonl');
 const base=withEvidence({symbol:'A',firmId:'CIK-A',asOf:'2024-02-29',features:{valuation:.5,quality:.5,shareDiscipline:.5,sizeCoverage:.5,growth:.5,insider:.5,marginTrend:.5,entry:.5,balance:.5},safety:{tradable:'PASS',conflict:'PASS',criticalData:'PASS'},outcome:{label:1,observedAt:'2024-03-15'}});
 const invalidDate=withEvidence({...base,symbol:'BAD-DATE',asOf:'2024-02-30',outcome:{...base.outcome,observedAt:'2024-03-15'}});
 const futureOutcome=withEvidence({...base,symbol:'FUTURE-OUTCOME',outcome:{...base.outcome,observedAt:'2024-04-01'}});
 await fs.writeFile(input,[base,invalidDate,futureOutcome].map(JSON.stringify).join('\n'));
 const result=await runLab({strategy:'core',input,cutoff:'2024-03-31'});
 assert.equal(result.counts.validRows,1);assert.equal(result.counts.excludedRows,2);
 assert(result.blockers.some(reason=>reason.includes('invalid identity/date')));
 assert(result.blockers.some(reason=>reason.includes('no later than report cutoff')));
 assert.equal(result.cutoff,'2024-03-31T00:00:00.000Z');
});

test('split purging and final-test windows include delayed benchmark availability',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'radar-benchmark-availability-')),input=path.join(dir,'benchmark-lag.jsonl');
 const features={collapse:.5,reversal:.5,liquidity:.5,dilution:.5,offLow:.5,size:.5};
 const rows=[
  ['2024-01-01','2024-01-25','2024-05-01',0],
  ['2024-02-01','2024-02-25','2024-02-28',1],
  ['2024-03-01','2024-03-25','2024-06-01',0],
 ].map(([asOf,observedAt,benchmarkAt,label],index)=>withEvidence({
  symbol:`LAG${index}`,firmId:`CIK-LAG${index}`,asOf,features,
  safety:{tradable:'PASS',conflict:'PASS',criticalData:'PASS'},
  benchmark:{score:.5,availableAt:benchmarkAt},
  outcome:{label:Number(label),netUtility:label ? .2 : -.1,observedAt},
 }));
 await fs.writeFile(input,rows.map(JSON.stringify).join('\n'));
 const result=await runLab({strategy:'bounce',input,registryPath:path.join(dir,'ledger.jsonl'),cutoff:'2024-07-01'});
 assert.equal(result.counts.validRows,3);
 assert.equal(result.counts.train,0,'January label became available only after the February validation boundary');
 assert.equal(result.counts.validation,1);
 assert.equal(result.counts.test,1);
 assert.equal(result.evaluationLedger.testStartMonth,'2024-03');
 assert.equal(result.evaluationLedger.testEndMonth,'2024-06','final access interval extends through benchmark availability');
 assert.equal(result.metrics.test,null);
});

test('all strategies require explicit research rights before any input is accepted',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'radar-rights-all-')),input=path.join(dir,'unlicensed.jsonl');
 const row=withEvidence({symbol:'A',asOf:'2024-01-01',features:{valuation:.5,quality:.5,shareDiscipline:.5,sizeCoverage:.5,growth:.5,insider:.5,marginTrend:.5,entry:.5,balance:.5},safety:{tradable:'PASS',conflict:'PASS',criticalData:'PASS'},outcome:{label:1,observedAt:'2024-02-01'}});
 const unlicensed={...row};delete unlicensed.dataRights;
 await fs.writeFile(input,JSON.stringify(unlicensed)+'\n');
 const result=await runLab({strategy:'core',input});
 assert.equal(result.counts.validRows,0);assert(result.blockers.some(reason=>reason.includes('approved, dated review')));
 assert.equal(result.model,null);assert.deepEqual(result.weights,[]);
});

test('learner independently requires one machine-learning grant for every referenced feature source',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'radar-rights-per-source-'));
 const base=withEvidence({symbol:'A',asOf:'2024-01-01',features:{valuation:.5,quality:.5,shareDiscipline:.5,sizeCoverage:.5,growth:.5,insider:.5,marginTrend:.5,entry:.5,balance:.5},safety:{tradable:'PASS',conflict:'PASS',criticalData:'PASS'},outcome:{label:1,observedAt:'2024-02-01'}});
 const missing={...base,dataRights:{...base.dataRights,sourceReviews:[]}};
 const noMl={...base,dataRights:{...base.dataRights,sourceReviews:base.dataRights.sourceReviews.map(review=>({...review,machineLearningTraining:false}))}};
 const sourceChanged={...base,sources:{...base.sources,valuation:['UNREVIEWED SOURCE']}};
 for(const [index,row] of [missing,noMl,sourceChanged].entries()){
  const input=path.join(dir,`rights-${index}.jsonl`);await fs.writeFile(input,JSON.stringify(row)+'\n');
  const result=await runLab({strategy:'core',input});assert.equal(result.counts.validRows,0);assert.equal(result.model,null);assert.deepEqual(result.weights,[]);
  assert(result.blockers.some(reason=>reason.includes('per-source machine-learning rights'))||result.blockers.some(reason=>reason.includes('machine-learning training review'))||result.blockers.some(reason=>reason.includes('source-rights review')));
 }
});

test('unknown and failed safety states never enter the learning sample',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'radar-lab-')),input=path.join(dir,'bounce.jsonl');
 const base=withEvidence({symbol:'A',asOf:'2024-01-01',features:{collapse:.5,reversal:.5,liquidity:.5,dilution:.5,offLow:.5,size:.5},outcome:{label:1,observedAt:'2024-02-01'}});
 await fs.writeFile(input,[{...base,safety:{tradable:'PASS',conflict:'PASS',criticalData:'PASS'}},{...base,symbol:'B',safety:{tradable:'PASS',conflict:'PASS',criticalData:'UNKNOWN'}},{...base,symbol:'C',safety:{tradable:'FAIL',conflict:'PASS',criticalData:'PASS'}}].map(JSON.stringify).join('\n'));
 const result=await runLab({strategy:'bounce',input});assert.equal(result.counts.validRows,1);assert.equal(result.counts.excludedRows,2);assert(result.blockers.some(x=>x.includes('valid rows 1')));
});

test('firm holdout identity is stable across ticker aliases',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'radar-lab-')),input=path.join(dir,'bounce.jsonl');
 const row=(symbol,asOf,label)=>withEvidence({symbol,firmId:'CIK-42',asOf,features:{collapse:.5,reversal:.5,liquidity:.5,dilution:.5,offLow:.5,size:.5},safety:{tradable:'PASS',conflict:'PASS',criticalData:'PASS'},outcome:{label,observedAt:'2025-01-01'}});
 await fs.writeFile(input,[row('OLD','2023-01-01',1),row('NEW','2023-02-01',0)].map(JSON.stringify).join('\n'));
 const result=await runLab({strategy:'bounce',input});
 assert.equal(result.modelFitStatus,'not-fit-insufficient-data');
 assert(result.preFit.blockers.length>0);
 assert.equal(result.counts.firms,1);assert.equal(result.protocol.holdout.includes('firm identity'),true);
});

test('aggregate minimums cannot authorize fitting when a chronological training split is single-class',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'radar-prefit-split-')),input=path.join(dir,'single-class-train.jsonl');
 const rows=[],features={valuation:.5,quality:.5,shareDiscipline:.5,sizeCoverage:.5,growth:.5,insider:.5,marginTrend:.5,entry:.5,balance:.5};
 const cutoff=Date.parse('2020-01-01'),observedAfter=days=>new Date(days+2*864e5).toISOString().slice(0,10);
 const months=98,total=20000;
 for(let index=0;index<total;index++){
  const monthIndex=Math.floor(index*months/total),asOf=new Date(Date.UTC(2010,monthIndex,1)).toISOString().slice(0,10);
  const label=monthIndex<58?0:index%2;
  rows.push(withEvidence({symbol:`S${index}`,firmId:`CIK-${index}`,asOf,features,safety:{tradable:'PASS',conflict:'PASS',criticalData:'PASS'},outcome:{label,observedAt:observedAfter(Date.parse(asOf))}}));
 }
 await fs.writeFile(input,rows.map(JSON.stringify).join('\n'));
 const result=await runLab({strategy:'core',input,cutoff});
 assert.equal(result.counts.validRows,total);
 assert.equal(result.preFit.aggregateMinimumsMet,true);
 assert.equal(result.modelFitStatus,'not-fit-invalid-partitions');
 assert(result.preFit.splitReadiness.train.rows>0);
 assert.equal(result.preFit.splitReadiness.train.positive,0);
 assert(result.preFit.blockers.some(reason=>reason.startsWith('train partition requires at least 20 positive')));
 assert.equal(result.model,null);
 assert.deepEqual(result.weights,[]);
 assert.equal(result.metrics.test,null);
 assert.equal(result.metrics.firmHoldout,null);
 assert(Object.values(result.stability).every(value=>value===null));
});

test('a wholly missing feature blocks an otherwise sufficiently sized pre-fit sample',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'radar-feature-coverage-')),input=path.join(dir,'missing-factor.jsonl');
 const rows=[],features={valuation:null,quality:.5,shareDiscipline:.5,sizeCoverage:.5,growth:.5,insider:.5,marginTrend:.5,entry:.5,balance:.5};
 const cutoff=Date.parse('2020-01-01'),observedAfter=date=>new Date(Date.parse(date)+2*864e5).toISOString().slice(0,10),months=98,total=20000;
 for(let index=0;index<total;index++){
  const monthIndex=Math.floor(index*months/total),asOf=new Date(Date.UTC(2010,monthIndex,1)).toISOString().slice(0,10);
  rows.push(withEvidence({symbol:`M${index}`,firmId:`CIK-M${index}`,asOf,features,safety:{tradable:'PASS',conflict:'PASS',criticalData:'PASS'},outcome:{label:index%2,observedAt:observedAfter(asOf)}}));
 }
 await fs.writeFile(input,rows.map(JSON.stringify).join('\n'));
 const result=await runLab({strategy:'core',input,cutoff});
 assert.equal(result.counts.validRows,total);
 assert.equal(result.preFit.aggregateMinimumsMet,true);
 assert.equal(result.modelFitStatus,'not-fit-low-feature-coverage');
 assert.equal(result.preFit.featureCoverageByPartition.train.valuation.coverage,0);
 assert.equal(result.preFit.featureCoverageByPartition.test.valuation.missingRows,result.preFit.featureCoverageByPartition.test.valuation.rows);
 assert.equal(result.preFit.featureCoverageByPartition.train.quality.coverage,1);
 assert(result.preFit.featureCoverageBlockers.some(reason=>reason.startsWith('train partition feature coverage below 80%: valuation 0.0%')));
 assert.equal(result.model,null);assert.deepEqual(result.weights,[]);assert.equal(result.deploymentEligible,false);
});

test('synthetic fitted-path output remains research-only and explicitly uncalibrated',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'radar-research-candidate-')),input=path.join(dir,'synthetic-bounce.jsonl');
 const rows=[],months=121,firms=1000,rowsPerMonth=100,day=864e5;
 for(let month=0;month<months;month++){
  const asOf=new Date(Date.UTC(2010,month,1)).toISOString().slice(0,10);
  for(let offset=0;offset<rowsPerMonth;offset++){
   const firm=(month*rowsPerMonth+offset)%firms,label=firm%2;
   const features={collapse:label,reversal:label,liquidity:label,dilution:label,offLow:label,size:label};
   const status=label===0&&firm%10===0?'bankrupt':'listed';
   rows.push(withEvidence({symbol:`S${firm}`,firmId:`CIK-${firm}`,asOf,features,
    safety:{tradable:'PASS',conflict:'PASS',criticalData:'PASS'},
    securityMaster:{listedAtAsOf:true,statusAtOutcome:status},
    benchmark:{score:firm/(firms-1)},
    outcome:{label,observedAt:new Date(Date.parse(asOf)+2*day).toISOString().slice(0,10),netUtility:label ? 0.2 : -0.2,costBps:50,grossReturn:label ? 0.205 : -0.195},
   }));
  }
 }
 await fs.writeFile(input,rows.map(JSON.stringify).join('\n'));
 const result=await runLab({strategy:'bounce',input,registryPath:path.join(dir,'final-test-access.jsonl'),cutoff:'2021-01-01'});
 assert.equal(result.counts.validRows,months*rowsPerMonth);
 assert.equal(result.status,'RESEARCH_CANDIDATE',JSON.stringify(result.blockers));
 assert.equal(result.evaluationLedger.status,'CLAIMED');
 assert.match(result.protocolHash,/^[a-f0-9]{64}$/);assert.match(result.evaluationId,/^[a-f0-9]{64}$/);
 assert.equal(result.fitDiagnostics.converged,true);
 for(const fit of [result.fitDiagnostics.train,result.fitDiagnostics.firmTrain,...result.fitDiagnostics.stabilityFolds]){
  assert.equal(fit.converged,true);assert(Number.isFinite(fit.gradientNorm));assert(Number.isFinite(fit.objective));
  assert(fit.iterations<=result.fitDiagnostics.maximumIterations);
 }
 assert.match(result.protocol.regularization,/convergence requires gradient norm <= 0.0002/);
 assert.match(result.protocol.regularization,/max 1800 steps/);
 assert.match(result.protocol.regularization,/L2 lambda=0.2/);
 assert.match(result.protocol.regularization,/fixed step size 0.04/);
 assert.equal(result.fitDiagnostics.learningRate,0.04);assert.equal(result.fitDiagnostics.l2Lambda,0.2);
 assert.equal(result.modelFitStatus,'candidate-passed-research-gates');
 assert.equal(result.evaluationScope,'HISTORICAL_RESEARCH_DIAGNOSTICS_ONLY');
 assert.equal(result.deploymentEligible,false);assert.equal(result.performanceClaimEligible,false);
 assert.equal(result.probabilityStatus,'NOT_CALIBRATED');assert.equal(result.metrics.test.probability,null);
 assert.equal(result.metrics.test.calibrationStatus,'uncalibrated');
 assert(Number.isFinite(result.metrics.test.uncalibratedSigmoidBrierDiagnostic));
 assert(Number.isFinite(result.metrics.test.uncalibratedSigmoidLogLossDiagnostic));
 assert.equal(Object.hasOwn(result.metrics.test,'rawProbabilityBrier'),false);
 assert.equal(result.weights.reduce((sum,row)=>sum+row.weightBasisPoints,0),10000);
 assert.equal(result.preFit.testUncertainty.chronological.independentBlocks,8);
 assert.equal(result.preFit.testUncertainty.chronological.ready,true);
 assert.equal(result.preFit.testUncertainty.issuerHoldout.ready,true);
 const repeat=await runLab({strategy:'bounce',input,registryPath:path.join(dir,'final-test-access.jsonl'),cutoff:'2021-01-01'});
 assert.equal(repeat.status,'BLOCKED');assert.equal(repeat.evaluationLedger.status,'BLOCKED_OVERLAPPING_FINAL_TEST');
 assert.equal(repeat.metrics.test,null);assert.equal(repeat.metrics.firmHoldout,null);
 assert.equal(repeat.metrics.marketBenchmark.universeMeanMonthlyNetReturn,null);
 assert.equal(repeat.preFit.splitReadiness.test.positive,null);assert.deepEqual(repeat.weights,[]);
 const nonconverged=await runLab({strategy:'bounce',input,registryPath:path.join(dir,'nonconverged-final-test-access.jsonl'),cutoff:'2021-01-01',fitMaxIterations:1});
 assert.equal(nonconverged.status,'BLOCKED');assert.equal(nonconverged.fitDiagnostics.converged,false);
 assert(nonconverged.blockers.some(reason=>reason.includes('did not converge')));
 assert.equal(nonconverged.evaluationLedger.status,'NOT_CLAIMED_NON_CONVERGED');
 assert.equal(nonconverged.metrics.test,null);assert.equal(nonconverged.metrics.firmHoldout,null);
 assert.deepEqual(nonconverged.weights,[]);assert.equal(nonconverged.model,null);
 assert.equal(nonconverged.modelFitStatus,'fit-non-converged');
 assert.equal(nonconverged.preFit.splitReadiness.test.positive,null);
 await assert.rejects(()=>runLab({strategy:'bounce',input,fitMaxIterations:0}),/fitMaxIterations/);
});

test('Opportunity learner enforces its 183-day net-return target and blocks undersized research data',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'radar-opportunity-lab-')),input=path.join(dir,'opportunity.jsonl');
 const row=withEvidence({symbol:'A',firmId:'CIK-100',asOf:'2023-01-01',features:{valuation:.5,catalysts:.5,financialStrength:.5,earningsQuality:.5,competitivePosition:.5,downsideRisk:.5,management:.5,technicalTiming:.5},safety:{tradable:'PASS',conflict:'PASS',criticalData:'PASS'},dataRights:{researchUse:true,license:'CC0-1.0',evidence:'Synthetic fixture rights record',review:{status:'approved',reviewer:'Synthetic test reviewer',reviewedAt:'2023-01-01',scope:'Synthetic fixture only',evidence:'Synthetic test record'}},securityMaster:{securityId:'PERMNO-100',issuerId:'CIK-100',issuerMappingEvidence:{source:'Synthetic fixture',availableAt:'2022-12-31',recordSha256:'a'.repeat(64)},listedAtAsOf:true,securityType:'us-common-equity',statusAtOutcome:'listed'},benchmark:{score:.5,source:'Synthetic locked benchmark',currency:'USD',entryAt:'2023-01-03',exitAt:'2023-07-05',availableAt:'2023-07-05',netReturn:.04},outcome:{targetId:'opportunity-net-total-return-50pct-183d-v2',method:'executable-next-open-total-return-v3',label:0,grossReturn:.2,netReturn:.198,costBps:20,netUtility:.198,entryAt:'2023-01-03',exitAt:'2023-07-05',observedAt:'2023-07-05',dividendsIncluded:true,corporateActionsApplied:true,currency:'USD',priceAdjustment:'split-adjusted-entry-share-equivalent-close-separate-cash-dividends',dividendBasis:'ex-date-cash-per-entry-share-equivalent',terminalPayoffIncluded:false,returnCalculation:{shareBasis:'entry-share-equivalent',entryPrice:10,exitValuePerEntryShare:12,cashDividendsPerEntryShare:0},source:'Synthetic outcome fixture'}});
 await writeOpportunityFixture(input,[row]);
 const ledger=path.join(dir,'opportunity-final-test-access.jsonl');
 const result=await runLab({strategy:'opportunity',input,registryPath:ledger});
 assert.equal(result.status,'BLOCKED');assert.equal(result.counts.validRows,1);assert.equal(result.counts.excludedRows,0);
 assert.equal(result.streamedAdmission.status,'SIDECARS_VERIFIED_VALIDATED');assert.equal(result.streamedAdmission.parityStatus,'VERIFIED');assert.equal(result.streamedAdmission.outcomeReplayParityStatus,'VERIFIED');assert.equal(result.streamedAdmission.splitParityStatus,'VERIFIED');assert.equal(result.streamedAdmission.rowCount,1);
 assert.deepEqual(result.streamedAdmission.diagnosticReferenceParity,{status:'VERIFIED',rows:1,errorCount:0,errorSamples:[],mismatch:null});
 assert.equal(result.streamedAdmission.evidenceAggregation.status,'VERIFIED');assert.equal(result.streamedAdmission.evidenceAggregation.parityStatus,'VERIFIED');assert.equal(result.streamedAdmission.evidenceAggregation.rows,1);
 assert.equal(result.streamedAdmission.outcomeReplayStorage,'SQLITE_SIDECAR_PARITY_NO_PER_ROW_REFERENCE_COLLECTIONS');
 assert.equal(result.streamedAdmission.executionScope,'SHADOW_PARITY_AUDIT_ONLY_LEARNER_STILL_USES_BOUNDED_IN_MEMORY_ROWS');assert.equal(result.streamedAdmission.admissionOrder,'BEFORE_IN_MEMORY_REFERENCE_PARSE');assert.equal(result.streamedAdmission.diagnosticsStorage,'SQLITE_AFTER_EXACT_PARITY');assert.equal(result.streamedAdmission.cleanupStatus,'CLEANED');
 assert.equal(result.streamedAdmission.partitions.status,'VERIFIED');assert.equal(result.streamedAdmission.partitions.rows,1);
 assert.equal(result.fitDiagnostics.mode,'NOT_FIT');
 assert.equal(result.executionCosts.status,'BLOCKED_UNCALIBRATED');assert.equal(result.executionCosts.conservativeSensitivity.status,'NOT_RUN');
 assert.equal(result.protocol.executionCostPolicy.version,'opportunity-round-trip-cost-v1');
 assert.equal(result.protocol.executionCostPolicy.sensitivity,'BLOCKED_NOT_RUN_UNTIL_EMPIRICAL_INPUTS_EXIST');
 assert.equal(result.protocol.developmentHistoryFloorScope,'DIAGNOSTIC_ONLY');
 assert(result.preFit.blockers.some(reason=>reason.includes('costs are assumption-only')));
 assert.equal(result.modelFitStatus,'not-fit-insufficient-test-window');assert.equal(result.model,null);assert.deepEqual(result.weights,[]);
 assert.equal(result.preFit.testUncertainty.chronological.ready,false);
 assert.equal(result.preFit.testUncertainty.chronological.independentBlocks,0);
 assert.equal(result.evaluationLedger.status,'NOT_CLAIMED_PREFIT_BLOCKED');
 assert.equal(result.fitDiagnostics.train.iterations,0);
 assert(result.preFit.blockers.some(reason=>reason.startsWith('chronological test has 0 independent contiguous 6-month blocks')));
 await assert.rejects(()=>fs.access(ledger));await assert.rejects(()=>fs.access(`${ledger}.head`));
 assert.equal(result.protocol.finalTestWindow.minimumContiguousTestMonths,48);
 assert.equal(result.protocol.finalTestWindow.approximateContinuousHistoryMonthsAt20PercentTestSplit,240);
 assert(result.blockers.some(reason=>reason.includes('valid rows 1 < 10000')));assert(result.blockers.some(reason=>reason.includes('coverage')));
 assert.match(result.protocol.labels,/183-day horizon/);assert.equal(result.metrics.test,null);assert.equal(result.metrics.firmHoldout,null);
 const rightsInput=path.join(dir,'opportunity-unlicensed.jsonl');
 await writeOpportunityFixture(rightsInput,[{...row,dataRights:{...row.dataRights,researchUse:false}}]);
 const rights=await runLab({strategy:'opportunity',input:rightsInput});
 assert.equal(rights.counts.validRows,0);assert(rights.blockers.some(reason=>reason.includes('approved, dated review')));
 const conflictInput=path.join(dir,'opportunity-rights-conflict.jsonl');
 const second=withEvidence({...row,symbol:'B',firmId:'CIK-101',securityMaster:{...row.securityMaster,securityId:'PERMNO-101',issuerId:'CIK-101'}});
 const sameRightsInput=path.join(dir,'opportunity-rights-same-signature.jsonl');
 second.dataRights.sourceReviews[0].review.evidence='different review note, same license signature';
 await writeOpportunityFixture(sameRightsInput,[row,second]);
 const sameRights=await runLab({strategy:'opportunity',input:sameRightsInput});
 assert.equal(sameRights.streamedAdmission.evidenceAggregation.parityStatus,'VERIFIED');
 assert.equal(sameRights.streamedAdmission.evidenceAggregation.rightsConflictCount,0);
 assert.equal(sameRights.sourceRightsEvidence.status,'VERIFIED');
 const conflictingReview=second.dataRights.sourceReviews.find(review=>review.source==='SYNTHETIC TEST FIXTURE');
 conflictingReview.licenseEvidence.snapshotSha256='f'.repeat(64);
 await writeOpportunityFixture(conflictInput,[row,second]);
 const rightsConflict=await runLab({strategy:'opportunity',input:conflictInput});
 assert.equal(rightsConflict.streamedAdmission.parityStatus,'VERIFIED');
 assert.equal(rightsConflict.streamedAdmission.evidenceAggregation.status,'VERIFIED');
 assert.equal(rightsConflict.streamedAdmission.evidenceAggregation.rightsConflictCount,1);
 assert.equal(rightsConflict.sourceRightsEvidence.status,'INVALID');
 assert(rightsConflict.sourceRightsEvidence.errors.some(reason=>reason==='source SYNTHETIC TEST FIXTURE: license evidence differs across rows in the training panel'));
 assert.deepEqual(rightsConflict.weights,[]);assert.equal(rightsConflict.evaluationLedger.status,'NOT_CLAIMED_PREFIT_BLOCKED');
 const invalidInput=path.join(dir,'opportunity-invalid.jsonl');
 await writeOpportunityFixture(invalidInput,[{...row,outcome:{...row.outcome,label:1}}]);
 const invalid=await runLab({strategy:'opportunity',input:invalidInput});
 assert.equal(invalid.counts.validRows,0);assert(invalid.blockers.some(reason=>reason.includes('label must match net total return >= 50%')));
 const terminalInput=path.join(dir,'opportunity-bankruptcy.jsonl');
 const terminal=withEvidence({...row,securityMaster:{...row.securityMaster,statusAtOutcome:'bankrupt',terminalAt:'2023-02-01'},benchmark:{...row.benchmark,exitAt:'2023-02-01',netReturn:-.95},outcome:{...row.outcome,label:0,grossReturn:-1,netReturn:-1.01,costBps:100,netUtility:-1.01,exitAt:'2023-02-01',observedAt:'2023-02-01',terminalPayoffIncluded:true,returnCalculation:{shareBasis:'entry-share-equivalent',entryPrice:10,exitValuePerEntryShare:0,cashDividendsPerEntryShare:0},terminalPayoffEvidence:{source:'Synthetic terminal record',evidenceRef:'fixture://terminal',availableAt:'2023-02-01',recordSha256:'b'.repeat(64),currency:'USD',proceedsPerEntryShare:0,shareBasis:'entry-share-equivalent',settlementStatus:'resolved_worthless'}}});
 await writeOpportunityFixture(terminalInput,[terminal]);
 const terminalResult=await runLab({strategy:'opportunity',input:terminalInput});
 assert.equal(terminalResult.counts.validRows,1);assert.equal(terminalResult.counts.excludedRows,0);
 const incompatibleInputs=[
  {...row,securityMaster:{...row.securityMaster,listedAtAsOf:'true'}},
  {...row,securityMaster:{...row.securityMaster,securityType:'preferred-equity'}},
  {...row,securityMaster:{...row.securityMaster,issuerId:'CIK-WRONG'}},
  {...row,benchmark:{...row.benchmark,currency:'EUR'}},
  {...row,outcome:{...row.outcome,dividendBasis:undefined}},
  {...terminal,outcome:{...terminal.outcome,terminalPayoffEvidence:undefined}},
  {...terminal,outcome:{...terminal.outcome,terminalPayoffEvidence:{...terminal.outcome.terminalPayoffEvidence,availableAt:'2024-01-01'}}},
  {...terminal,outcome:{...terminal.outcome,terminalPayoffEvidence:{...terminal.outcome.terminalPayoffEvidence,currency:'EUR'}}},
  {...terminal,outcome:{...terminal.outcome,terminalPayoffEvidence:{...terminal.outcome.terminalPayoffEvidence,recordSha256:'not-a-hash'}}},
  {...terminal,outcome:{...terminal.outcome,terminalPayoffEvidence:{...terminal.outcome.terminalPayoffEvidence,proceedsPerEntryShare:1}}},
  {...terminal,outcome:{...terminal.outcome,grossReturn:-.9,netReturn:-.91,netUtility:-.91,terminalPayoffEvidence:{...terminal.outcome.terminalPayoffEvidence,proceedsPerEntryShare:1,settlementStatus:'resolved_worthless'}}},
  {...terminal,securityMaster:{...terminal.securityMaster,terminalAt:'2023-08-01'},outcome:{...terminal.outcome,exitAt:'2023-08-01',observedAt:'2023-08-01'},benchmark:{...terminal.benchmark,exitAt:'2023-08-01'}},
  {...row,outcome:{...row.outcome,exitAt:'2023-07-03',observedAt:'2023-07-03'},benchmark:{...row.benchmark,exitAt:'2023-07-03'}},
  {...row,outcome:{...row.outcome,grossReturn:.3}},
  {...row,factorAudit:{...row.factorAudit,valuation:{...row.factorAudit.valuation,score:6}}},
  {...row,securityMaster:{...row.securityMaster,statusAtOutcome:'bankrupt'}},
  {...row,outcome:{...row.outcome,returnCalculation:{...row.outcome.returnCalculation,shareBasis:'current-share'}}},
 ];
 for(let index=0;index<incompatibleInputs.length;index++){
  const invalidPath=path.join(dir,`opportunity-contract-${index}.jsonl`);
  await writeOpportunityFixture(invalidPath,[incompatibleInputs[index]]);
  const rejectedContract=await runLab({strategy:'opportunity',input:invalidPath});
  assert.equal(rejectedContract.counts.validRows,0);
  assert.equal(rejectedContract.model,null);
  assert.deepEqual(rejectedContract.weights,[]);
  assert(rejectedContract.blockers.some(reason=>reason.includes('input validation rejected')));
 }
 for(const mutatedField of ['bars','benchmarkObservations']){
  const tamperedInput=path.join(dir,`opportunity-tampered-${mutatedField}.jsonl`);
  await writeOpportunityFixture(tamperedInput,[row]);
  const sidecarPath=`${tamperedInput}${OPPORTUNITY_OUTCOME_BARS_RELATIVE_SUFFIX}`;
  const record=JSON.parse((await fs.readFile(sidecarPath,'utf8')).trim());
  const observations=record.fields[mutatedField];
  observations[observations.length-1]={...observations.at(-1),close:observations.at(-1).close+1};
  await fs.writeFile(sidecarPath,`${JSON.stringify(record)}\n`);
  const tampered=await runLab({strategy:'opportunity',input:tamperedInput});
  assert.equal(tampered.counts.validRows,0,`${mutatedField} mutation must not be admitted`);
  assert(tampered.blockers.some(reason=>reason.includes('outcome-bar sidecar')));
 }
});

test('Opportunity learner emits no model or weights when no labeled signal exists',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'radar-opportunity-empty-')),input=path.join(dir,'empty.jsonl');
 await writeOpportunityFixture(input,[]);
 const result=await runLab({strategy:'opportunity',input});
 assert.equal(result.status,'BLOCKED');assert.equal(result.modelFitStatus,'not-fit-empty-input');
 assert.equal(result.model,null);assert.deepEqual(result.weights,[]);assert.equal(result.metrics.test,null);assert.equal(result.metrics.firmHoldout,null);
});

test('Opportunity learner verifies the immutable panel sidecar before accepting edited rows',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'radar-opportunity-manifest-')),input=path.join(dir,'panel.jsonl');
 const row=withEvidence({symbol:'A',firmId:'CIK-100',asOf:'2023-01-01',features:{valuation:.5,catalysts:.5,financialStrength:.5,earningsQuality:.5,competitivePosition:.5,downsideRisk:.5,management:.5,technicalTiming:.5},safety:{tradable:'PASS',conflict:'PASS',criticalData:'PASS'},securityMaster:{securityId:'PERMNO-100',issuerId:'CIK-100',issuerMappingEvidence:{source:'Synthetic fixture',availableAt:'2022-12-31',recordSha256:'a'.repeat(64)},listedAtAsOf:true,securityType:'us-common-equity',statusAtOutcome:'listed'},benchmark:{score:.5,source:'Synthetic benchmark',currency:'USD',entryAt:'2023-01-03',exitAt:'2023-07-05',availableAt:'2023-07-05',netReturn:.04},outcome:{targetId:'opportunity-net-total-return-50pct-183d-v2',method:'executable-next-open-total-return-v3',label:0,grossReturn:.2,netReturn:.198,costBps:20,netUtility:.198,entryAt:'2023-01-03',exitAt:'2023-07-05',observedAt:'2023-07-05',dividendsIncluded:true,corporateActionsApplied:true,currency:'USD',priceAdjustment:'split-adjusted-entry-share-equivalent-close-separate-cash-dividends',dividendBasis:'ex-date-cash-per-entry-share-equivalent',terminalPayoffIncluded:false,returnCalculation:{shareBasis:'entry-share-equivalent',entryPrice:10,exitValuePerEntryShare:12,cashDividendsPerEntryShare:0},source:'Synthetic outcome fixture'}});
 await writeOpportunityFixture(input,[row]);
 let result=await runLab({strategy:'opportunity',input});
 assert.equal(result.counts.validRows,1,JSON.stringify(result.blockers));
 assert.equal(result.streamedAdmission.status,'SIDECARS_VERIFIED_VALIDATED');assert.equal(result.streamedAdmission.parityStatus,'VERIFIED');assert.equal(result.streamedAdmission.splitParityStatus,'VERIFIED');
 assert.equal(result.streamedAdmission.partitions.status,'VERIFIED');
 assert.equal(result.executionCosts.status,'BLOCKED_UNCALIBRATED');
 assert.equal(result.panelManifest.status,'OUTPUT_HASH_VERIFIED');assert.match(result.panelManifest.sha256,/^[a-f0-9]{64}$/);
 const admissionManifest=JSON.parse(await fs.readFile(`${input}.manifest.json`,'utf8'));
 await fs.writeFile(`${input}.manifest.json`,JSON.stringify({...admissionManifest,trainingEligible:true}));
 const falselyEligible=await runLab({strategy:'opportunity',input});
 assert.equal(falselyEligible.panelManifest.status,'INVALID');
 assert(falselyEligible.blockers.some(reason=>reason.includes('must explicitly remain training-ineligible')));
 await writeOpportunityFixture(input,[row]);
 const invalidManifest=JSON.parse(await fs.readFile(`${input}.manifest.json`,'utf8'));
 invalidManifest.status='INVALID_FIXTURE_STATUS';
 await fs.writeFile(`${input}.manifest.json`,JSON.stringify(invalidManifest));
 result=await runLab({strategy:'opportunity',input});
 assert.equal(result.counts.validRows,1,JSON.stringify(result.blockers.slice(0,10)));
 assert.equal(result.streamedAdmission.admissionOrder,'BEFORE_IN_MEMORY_REFERENCE_PARSE');
 assert.equal(result.streamedAdmission.stage,'MANIFEST');
 assert.equal(result.streamedAdmission.outcomeReplayStorage,'IN_MEMORY_DIAGNOSTIC_FALLBACK');
 assert.equal(result.preFit.aggregateMinimumsMet,false);
 assert.equal(result.panelManifest.status,'INVALID');
 assert.equal(result.fitDiagnostics.train.iterations,0);
 assert.equal(result.evaluationLedger.status,'NOT_CLAIMED_PREFIT_BLOCKED');
 assert.equal(result.metrics.test,null);
 invalidManifest.status='PANEL_ONLY_NOT_A_MODEL';
 invalidManifest.counts.rejected=1;
 invalidManifest.counts.inputSignals+=1;
 await fs.writeFile(`${input}.manifest.json`,JSON.stringify(invalidManifest));
 result=await runLab({strategy:'opportunity',input});
 assert.equal(result.counts.validRows,1);
 assert.equal(result.panelManifest.status,'INVALID');
 assert(result.blockers.some(reason=>reason.includes('reports rejected source signals')));
 assert.equal(result.fitDiagnostics.train.iterations,0);
 assert.equal(result.evaluationLedger.status,'NOT_CLAIMED_PREFIT_BLOCKED');
 assert.equal(result.metrics.test,null);
 invalidManifest.counts.rejected=0;
 invalidManifest.counts.censored=1;
 await fs.writeFile(`${input}.manifest.json`,JSON.stringify(invalidManifest));
 result=await runLab({strategy:'opportunity',input});
 assert.equal(result.counts.validRows,1);
 assert.equal(result.panelManifest.status,'INVALID');
 assert(result.blockers.some(reason=>reason.includes('reports censored outcomes')));
 assert.equal(result.fitDiagnostics.train.iterations,0);
 assert.equal(result.evaluationLedger.status,'NOT_CLAIMED_PREFIT_BLOCKED');
 assert.equal(result.metrics.test,null);
 const badEvidenceRow=structuredClone(row);
 badEvidenceRow.securityMaster.membershipEvidence.recordSha256='f'.repeat(64);
 await writeOpportunityFixture(input,[badEvidenceRow]);
 result=await runLab({strategy:'opportunity',input});
 assert.equal(result.counts.validRows,0);
 assert(result.blockers.some(reason=>reason.includes('Historical-membership record must have a matching canonical SHA-256')));
 assert.equal(result.fitDiagnostics.train.iterations,0);
 assert.equal(result.evaluationLedger.status,'NOT_CLAIMED_PREFIT_BLOCKED');
 assert.equal(result.metrics.test,null);
 await writeOpportunityFixture(input,[row]);
 const edited={...row,features:{...row.features,valuation:.99}};
 await fs.writeFile(input,JSON.stringify(edited)+'\n');
 result=await runLab({strategy:'opportunity',input});
 assert(result.blockers.some(reason=>reason.includes('outputSha256 does not match')));
 assert.equal(result.panelManifest.status,'INVALID');
 assert.equal(result.model,null);assert.deepEqual(result.weights,[]);
 assert.equal(result.fitDiagnostics.train.iterations,0);
 assert.equal(result.evaluationLedger.status,'NOT_CLAIMED_PREFIT_BLOCKED');
 assert.equal(result.metrics.test,null);
 await fs.rm(`${input}.manifest.json`);
 result=await runLab({strategy:'opportunity',input});
 assert(result.blockers.some(reason=>reason.includes('manifest is required')));
 assert.equal(result.model,null);assert.deepEqual(result.weights,[]);
 assert.equal(result.fitDiagnostics.train.iterations,0);
 assert.equal(result.evaluationLedger.status,'NOT_CLAIMED_PREFIT_BLOCKED');
 assert.equal(result.metrics.test,null);
});

test('Opportunity learner rejects conflicting same-date coverage artifacts across share classes',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'radar-opportunity-cohort-evidence-')),input=path.join(dir,'panel.jsonl');
 const first=withEvidence({symbol:'A',firmId:'CIK-100',asOf:'2023-01-01',features:{valuation:.5,catalysts:.5,financialStrength:.5,earningsQuality:.5,competitivePosition:.5,downsideRisk:.5,management:.5,technicalTiming:.5},safety:{tradable:'PASS',conflict:'PASS',criticalData:'PASS'},securityMaster:{securityId:'PERMNO-100',issuerId:'CIK-100',issuerMappingEvidence:{source:'Synthetic fixture',availableAt:'2022-12-31',recordSha256:'a'.repeat(64)},listedAtAsOf:true,securityType:'us-common-equity',statusAtOutcome:'listed'},benchmark:{score:.5,source:'Synthetic benchmark',currency:'USD',entryAt:'2023-01-03',exitAt:'2023-07-05',availableAt:'2023-07-05',netReturn:.04},outcome:{targetId:'opportunity-net-total-return-50pct-183d-v2',method:'executable-next-open-total-return-v3',label:0,grossReturn:.2,netReturn:.198,costBps:20,netUtility:.198,entryAt:'2023-01-03',exitAt:'2023-07-05',observedAt:'2023-07-05',dividendsIncluded:true,corporateActionsApplied:true,currency:'USD',priceAdjustment:'split-adjusted-entry-share-equivalent-close-separate-cash-dividends',dividendBasis:'ex-date-cash-per-entry-share-equivalent',terminalPayoffIncluded:false,returnCalculation:{shareBasis:'entry-share-equivalent',entryPrice:10,exitValuePerEntryShare:12,cashDividendsPerEntryShare:0},source:'Synthetic outcome fixture'}});
 const second=withEvidence({...first,symbol:'B',firmId:'CIK-200',securityMaster:{...first.securityMaster,securityId:'PERMNO-200',issuerId:'CIK-200',issuerMappingEvidence:{...first.securityMaster.issuerMappingEvidence}}});
 second.coverage.attestations.find(attestation=>attestation.scope==='delisted-outcomes').sourceArtifactSha256='e'.repeat(64);
 await writeOpportunityFixture(input,[first,second]);
 const result=await runLab({strategy:'opportunity',input});
 assert.equal(result.counts.validRows,0);
 assert.equal(result.streamedAdmission.evidenceAggregation.parityStatus,'VERIFIED');assert.equal(result.streamedAdmission.evidenceAggregation.coverageConflictCohortCount,1);
 assert.equal(result.streamedAdmission.outcomeReplayParityStatus,'VERIFIED');
 assert(result.blockers.some(reason=>reason.includes('attestation conflicts with another row in the same asOf cohort')));
 assert.equal(result.model,null);assert.deepEqual(result.weights,[]);
 await writeOpportunityFixture(input,[second,first]);
 const reversed=await runLab({strategy:'opportunity',input});
 assert.equal(reversed.counts.validRows,result.counts.validRows);
 assert.equal(reversed.streamedAdmission.evidenceAggregation.parityStatus,'VERIFIED');assert.equal(reversed.streamedAdmission.evidenceAggregation.coverageConflictCohortCount,1);
 assert.equal(reversed.streamedAdmission.outcomeReplayParityStatus,'VERIFIED');
 assert.equal(reversed.fitDiagnostics.train.iterations,0);
 assert.equal(reversed.evaluationLedger.status,'NOT_CLAIMED_PREFIT_BLOCKED');
});
