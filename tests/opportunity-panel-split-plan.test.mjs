import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {digestOpportunityPanelPartitionRows,planOpportunityPanelSplits} from '../research/opportunity-panel-split-plan.mjs';

const FEATURE_IDS=['alpha','beta'];
const SAFETY_KEYS=['tradable','conflict','criticalData'];

function strictTimestamp(value){
 if(typeof value!=='string'||!/^[0-9]{4}-[0-9]{2}-[0-9]{2}(?:T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?(?:Z|[+-][0-9]{2}:[0-9]{2}))?$/.test(value))return NaN;
 const day=Date.parse(`${value.slice(0,10)}T00:00:00Z`),instant=Date.parse(value);
 return Number.isFinite(day)&&new Date(day).toISOString().slice(0,10)===value.slice(0,10)?instant:NaN;
}
function firmIdentity(row){const value=row?.firmId??row?.firm??row?.cik??row?.companyId??row?.symbol;return value==null?'':String(value).trim();}
function firmBucket(firm){let value=2166136261;for(const character of `fixed-research-salt:${firm}`){value^=character.charCodeAt(0);value=Math.imul(value,16777619);}return (value>>>0)%100;}
function monthOrdinal(at){const date=new Date(at);return date.getUTCFullYear()*12+date.getUTCMonth();}
function label(ordinal){const y=Math.floor(ordinal/12),m=ordinal%12+1;return `${y}-${String(m).padStart(2,'0')}`;}
function timeCoverage(months,blockLengthMonths=6,minimumIndependentBlocks=8){
 const ordered=[...months].sort((a,b)=>a-b),runs=[];
 for(const month of ordered){const run=runs.at(-1);if(!run||month!==run.at(-1)+1)runs.push([month]);else run.push(month);}
 const details=runs.map(run=>({startMonth:label(run[0]),endMonth:label(run.at(-1)),monthCount:run.length,completeBlocks:Math.floor(run.length/blockLengthMonths)}));
 const independentBlocks=details.reduce((sum,run)=>sum+run.completeBlocks,0);
 return {monthCount:ordered.length,runs:details,independentBlocks,blockLengthMonths,minimumIndependentBlocks,ready:independentBlocks>=minimumIndependentBlocks};
}

function fixtureRows(){
 const missingMonths=new Set([4,80]),rows=[];
 for(let month=0;month<240;month++){
  if(missingMonths.has(month))continue;
  const asOf=new Date(Date.UTC(2000,month,1)),asOfString=asOf.toISOString().slice(0,10);
  for(let security=0;security<24;security++){
   const firmNumber=(month*12+Math.floor(security/2))%1200,firmId=`CIK-${String(firmNumber).padStart(5,'0')}`;
   const observedAt=new Date(asOf.getTime()+183*86_400_000).toISOString();
   const benchmarkAvailableAt=new Date(asOf.getTime()+(security%7===0?220:183)*86_400_000).toISOString();
   const row={
    symbol:`${security%2?'ALT':'PRI'}-${firmNumber}`,
    firmId,
    asOf:asOfString,
    safety:Object.fromEntries(SAFETY_KEYS.map(key=>[key,'PASS'])),
    features:{alpha:(security%10)/10,beta:security%5===0?null:((month+security)%10)/10},
    outcome:{label:firmNumber%2,observedAt},
    benchmark:{score:security%4===0?null:.5,availableAt:benchmarkAvailableAt},
   };
   let status='VALID';
   if(month===10&&security===1)status='INVALID';
   if(month===20&&security===2){row.safety.criticalData='FAIL';status='EXCLUDED';}
   rows.push({index:rows.length,row,status});
  }
 }
 return rows;
}

function referencePlan(entries){
 const valid=entries.filter(({row,status})=>status==='VALID'&&SAFETY_KEYS.every(key=>row.safety?.[key]==='PASS'));
 const dates=[...new Set(valid.map(({row})=>strictTimestamp(row.asOf)).filter(Number.isFinite))].sort((a,b)=>a-b);
 const trainEnd=dates[Math.max(0,Math.floor(dates.length*.6)-1)]??0;
 const validationEnd=dates[Math.max(0,Math.floor(dates.length*.8)-1)]??0;
 const validationStart=dates.find(date=>date>trainEnd)??Infinity;
 const testStart=dates.find(date=>date>validationEnd)??Infinity;
 const observedAt=row=>Math.max(strictTimestamp(row.outcome.observedAt),row.benchmark?.availableAt==null?NaN:strictTimestamp(row.benchmark.availableAt));
 const partitions={train:valid.filter(({row})=>strictTimestamp(row.asOf)<=trainEnd&&observedAt(row)<validationStart),validation:valid.filter(({row})=>strictTimestamp(row.asOf)>=validationStart&&strictTimestamp(row.asOf)<=validationEnd&&observedAt(row)<testStart),test:valid.filter(({row})=>strictTimestamp(row.asOf)>validationEnd)};
 const allFirms=new Set(valid.map(({row})=>firmIdentity(row)));
 const heldout=new Set([...allFirms].filter(firm=>firmBucket(firm)>=80));
 partitions.firmTrain=partitions.train.filter(({row})=>!heldout.has(firmIdentity(row)));
 partitions.firmValidation=partitions.validation.filter(({row})=>!heldout.has(firmIdentity(row)));
 partitions.firmTest=partitions.test.filter(({row})=>heldout.has(firmIdentity(row)));
 const splitReadiness=Object.fromEntries(Object.entries(partitions).map(([name,part])=>{
  const firms=new Set(part.map(({row})=>firmIdentity(row))),positive=part.filter(({row})=>row.outcome.label===1),negative=part.filter(({row})=>row.outcome.label===0);
  return [name,{rows:part.length,firms:firms.size,positive:positive.length,negative:negative.length,positiveFirms:new Set(positive.map(({row})=>firmIdentity(row))).size,negativeFirms:new Set(negative.map(({row})=>firmIdentity(row))).size}];
 }));
 const featureCoverageByPartition=Object.fromEntries(Object.entries(partitions).map(([name,part])=>[name,Object.fromEntries(FEATURE_IDS.map(id=>{
  const observedRows=part.filter(({row})=>typeof row.features?.[id]==='number'&&Number.isFinite(row.features[id])).length;
  return [id,{rows:part.length,observedRows,missingRows:part.length-observedRows,coverage:part.length?observedRows/part.length:0}];
 }))]));
 const featureCoverageBlockers=Object.entries(featureCoverageByPartition).flatMap(([name,features])=>{
  const insufficient=Object.entries(features).filter(([,counts])=>counts.coverage<.8);
  return insufficient.length?[`${name} partition feature coverage below 80%: ${insufficient.map(([id,counts])=>`${id} ${(counts.coverage*100).toFixed(1)}%`).join(', ')}`]:[];
 });
 const splitBlockers=[];
 for(const [name,counts] of Object.entries(splitReadiness)){
  if(counts.rows<40)splitBlockers.push(`${name} partition has fewer than 40 rows`);
  if(counts.positive<20||counts.negative<20)splitBlockers.push(`${name} partition requires at least 20 positive and 20 negative outcomes`);
  if(counts.positiveFirms<20||counts.negativeFirms<20)splitBlockers.push(`${name} partition requires at least 20 distinct issuers in each outcome class`);
 }
 const pairedMonths=part=>new Set(part.filter(({row})=>Number.isFinite(row.benchmark?.score)).map(({row})=>monthOrdinal(strictTimestamp(row.asOf))));
 const testUncertainty={chronological:timeCoverage(pairedMonths(partitions.test)),issuerHoldout:timeCoverage(pairedMonths(partitions.firmTest))};
 for(const [name,coverage] of Object.entries(testUncertainty))if(!coverage.ready)splitBlockers.push(`${name==='chronological'?'chronological test':'issuer-holdout test'} has ${coverage.independentBlocks} independent contiguous ${coverage.blockLengthMonths}-month blocks; ${coverage.minimumIndependentBlocks} are required before fitting or final-test access`);
 const first=dates[0],last=dates.at(-1);
 const monthSpan=dates.length?(new Date(last).getUTCFullYear()-new Date(first).getUTCFullYear())*12+new Date(last).getUTCMonth()-new Date(first).getUTCMonth():0;
 const partitionIndexDigests=Object.fromEntries(Object.entries(partitions).map(([name,part])=>{const digest=createHash('sha256');for(const entry of part)digest.update(`${entry.index}\n`);return [name,digest.digest('hex')];}));
 const activeMonths=new Set(dates.map(monthOrdinal)).size,expectedMonths=dates.length?Math.max(1,monthSpan+1):0;
 return {validRows:valid.length,purgedRows:valid.length-partitions.train.length-partitions.validation.length-partitions.test.length,distinctFirms:allFirms.size,distinctCompanies:new Set(valid.map(({row})=>row.symbol)).size,distinctSignalDates:dates.length,activeMonths,expectedMonths,monthCoverage:expectedMonths?activeMonths/expectedMonths:0,firstSignalAt:first==null?null:new Date(first).toISOString(),lastSignalAt:last==null?null:new Date(last).toISOString(),monthSpan,cutoffs:{trainEnd:dates.length?new Date(trainEnd).toISOString():null,validationStart:Number.isFinite(validationStart)?new Date(validationStart).toISOString():null,validationEnd:dates.length?new Date(validationEnd).toISOString():null,testStart:Number.isFinite(testStart)?new Date(testStart).toISOString():null},splitReadiness,featureCoverageByPartition,featureCoverageBlockers,testUncertainty,splitBlockers,partitionIndexDigests};
}

test('replayable split diagnostics match the in-memory Opportunity split on 240 calendar months',async()=>{
 const entries=fixtureRows();
 const result=await planOpportunityPanelSplits({streamRows:()=>entries,expectedRowCount:entries.length,featureIds:FEATURE_IDS});
 const reference=referencePlan(entries);
 for(const key of Object.keys(reference))assert.deepEqual(result[key],reference[key],`${key} differs from the in-memory reference`);
 const rowErrors=entries.map(({status})=>status==='INVALID'?['synthetic invalid row']:[]);
 assert.deepEqual(digestOpportunityPanelPartitionRows({rows:entries.map(({row})=>row),rowErrors,featureIds:FEATURE_IDS,safetyKeys:SAFETY_KEYS,cutoffs:result.cutoffs}),result.partitionIndexDigests,
  'single-pass reference digests must match the streamed planner across purged, excluded, held-out, and paired rows');
 const statuses=entries.map(entry=>entry.status);
 assert.deepEqual(digestOpportunityPanelPartitionRows({rows:entries.map(({row})=>row),statusAtIndex:index=>statuses[index],featureIds:FEATURE_IDS,safetyKeys:SAFETY_KEYS,cutoffs:result.cutoffs}),result.partitionIndexDigests,
  'persisted row statuses must produce the same six digests after diagnostic arrays are released');
 assert.equal(result.rowCount,entries.length);
 assert.equal(result.distinctSignalDates,238);
 assert.equal(result.monthSpan,239);
 assert.equal(result.testUncertainty.chronological.ready,true);
 assert.equal(result.testUncertainty.issuerHoldout.ready,true);
 assert(result.splitReadiness.train.rows>0&&result.splitReadiness.validation.rows>0&&result.splitReadiness.test.rows>0);
 assert(result.splitBlockers.every(blocker=>!blocker.includes('independent contiguous')));
});

test('stream verifier rejects count, index, and second-pass content drift',async()=>{
 const entries=fixtureRows().slice(0,48);
 await assert.rejects(()=>planOpportunityPanelSplits({streamRows:()=>entries,expectedRowCount:entries.length+1,featureIds:FEATURE_IDS}),/returned .* expected/);
 const reordered=entries.map(entry=>({...entry}));[reordered[0],reordered[1]]=[reordered[1],reordered[0]];
 await assert.rejects(()=>planOpportunityPanelSplits({streamRows:()=>reordered,expectedRowCount:reordered.length,featureIds:FEATURE_IDS}),/expected ordered row index/);
 let passes=0;
 await assert.rejects(()=>planOpportunityPanelSplits({streamRows:()=>{
  passes+=1;
  const copy=entries.map(entry=>({...entry,row:{...entry.row}}));
  if(passes===2)copy[0].row.outcome={...copy[0].row.outcome,label:copy[0].row.outcome.label===1?0:1};
  return copy;
 },expectedRowCount:entries.length,featureIds:FEATURE_IDS}),/changed between .* passes/);
});

test('split planner rejects malformed VALID rows and resource excesses',async()=>{
 const base=fixtureRows().slice(0,48);
 const malformed=base.map(entry=>({...entry,row:{...entry.row}}));malformed[0].row.asOf='2024-02-30';
 await assert.rejects(()=>planOpportunityPanelSplits({streamRows:()=>malformed,expectedRowCount:malformed.length,featureIds:FEATURE_IDS}),/invalid asOf timestamp/);
 const unsafe=base.map(entry=>({...entry,row:{...entry.row,safety:{...entry.row.safety}}}));unsafe[0].row.safety.tradable='FAIL';
 await assert.rejects(()=>planOpportunityPanelSplits({streamRows:()=>unsafe,expectedRowCount:unsafe.length,featureIds:FEATURE_IDS}),/non-PASS or missing safety state/);
 const pending=base.map(entry=>({...entry}));pending[0].status='PENDING';
 await assert.rejects(()=>planOpportunityPanelSplits({streamRows:()=>pending,expectedRowCount:pending.length,featureIds:FEATURE_IDS}),/no completed validation status/);
 await assert.rejects(()=>planOpportunityPanelSplits({streamRows:()=>base,expectedRowCount:base.length,featureIds:FEATURE_IDS,maxUniqueSignalDates:1}),/more than 1 distinct valid signal dates/);
 await assert.rejects(()=>planOpportunityPanelSplits({streamRows:()=>base,expectedRowCount:base.length,featureIds:FEATURE_IDS,maxObservations:47}),/expectedRowCount must be/);
});

test('split planner reports insufficient contiguous test support when a test month is missing',async()=>{
 const entries=fixtureRows();
 const withoutMonth=entries.filter(({row})=>!row.asOf.startsWith('2018-02')).map((entry,index)=>({...entry,index}));
 const result=await planOpportunityPanelSplits({streamRows:()=>withoutMonth,expectedRowCount:withoutMonth.length,featureIds:FEATURE_IDS});
 assert.equal(result.testUncertainty.chronological.ready,false);
 assert(result.splitBlockers.some(blocker=>blocker.startsWith('chronological test has ')));
});
