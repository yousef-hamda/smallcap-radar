import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {fitOpportunityStream} from '../research/opportunity-stream-fit.mjs';
import {fitOpportunityPanelPartition,fitOpportunityPanelRollingFold} from '../research/opportunity-stream-fit-adapter.mjs';
import {createOpportunityPartitionAssignmentHasher,createOpportunityPanelStore} from '../research/opportunity-panel-store.mjs';

const featureIds=['value','momentum','quality','vacant'];
const indexDigest=indices=>{const hasher=createHash('sha256');for(const index of indices)hasher.update(`${index}\n`);return hasher.digest('hex');};

function upperMedian(values){const ordered=values.filter(value=>typeof value==='number'&&Number.isFinite(value)).sort((a,b)=>a-b);return ordered.length?ordered[Math.floor(ordered.length/2)]:.5;}
function referenceFit(rows,ids,maximumIterations,l2Lambda,learningRate,gradientTolerance){
 const medians=Object.fromEntries(ids.map(id=>[id,upperMedian(rows.map(row=>row.features[id]))]));
 const coefficients=ids.map(()=>0);let intercept=0;
 const evaluate=()=>{
  const gradient=ids.map(()=>0);let biasGradient=0,logLoss=0;
  for(const row of rows){
   const vector=ids.map(id=>typeof row.features[id]==='number'?row.features[id]:medians[id]);
   const linear=intercept+coefficients.reduce((sum,coefficient,index)=>sum+coefficient*vector[index],0);
   const probability=1/(1+Math.exp(-Math.max(-30,Math.min(30,linear))));const error=probability-row.outcome.label;
   const bounded=Math.max(1e-12,Math.min(1-1e-12,probability));
   logLoss-=row.outcome.label*Math.log(bounded)+(1-row.outcome.label)*Math.log(1-bounded);
   biasGradient+=error;for(let index=0;index<coefficients.length;index++)gradient[index]+=error*vector[index];
  }
  const normalized=gradient.map((value,index)=>value/rows.length+l2Lambda*coefficients[index]),bias=biasGradient/rows.length;
  return {gradient:normalized,biasGradient:bias,gradientNorm:Math.sqrt(bias**2+normalized.reduce((sum,value)=>sum+value**2,0)),objective:logLoss/rows.length+l2Lambda*coefficients.reduce((sum,value)=>sum+value**2,0)/2};
 };
 let iterations=0;
 for(let epoch=0;epoch<maximumIterations;epoch++){
  const state=evaluate();if(!Number.isFinite(state.gradientNorm)||!Number.isFinite(state.objective))break;if(state.gradientNorm<=gradientTolerance)break;
  intercept-=learningRate*state.biasGradient;for(let index=0;index<coefficients.length;index++)coefficients[index]-=learningRate*state.gradient[index];iterations=epoch+1;
 }
 const final=evaluate();return {ids:[...ids],coefficients,intercept,medians,converged:Number.isFinite(final.gradientNorm)&&final.gradientNorm<=gradientTolerance,iterations,gradientNorm:Number.isFinite(final.gradientNorm)?final.gradientNorm:null,objective:Number.isFinite(final.objective)?final.objective:null,count:rows.length,partition:'train'};
}

function sampleRows(count){return Array.from({length:count},(_,index)=>({
 index:index*3+2,
 row:{features:{value:[.2,.2,.8,.8,.4][index%5],momentum:index%4===0?null:(index%4)/3,quality:[.5,.5,.5,.1,.9][index%5],vacant:null},outcome:{label:index%3===0?1:0}},
}));}

test('stream fit exactly matches in-memory full-batch math with even/odd upper medians, ties, and missing features',async()=>{
 for(const count of [8,9]){
  const entries=sampleRows(count),calls=[];
  const medians={value:upperMedian(entries.map(item=>item.row.features.value)),momentum:upperMedian(entries.map(item=>item.row.features.momentum)),quality:upperMedian(entries.map(item=>item.row.features.quality))};
  const result=await fitOpportunityStream({featureIds,partition:'train',expectedRowCount:count,maximumIterations:55,l2Lambda:.2,learningRate:.04,gradientTolerance:1e-14,
   replayRows:async function*(partition){calls.push(partition);for(const entry of entries)yield structuredClone(entry);},
   featureMedian:async(partition,id)=>{assert.equal(partition,'train');return id==='vacant'?null:medians[id];},
  });
  const expected=referenceFit(entries.map(entry=>entry.row),featureIds,55,.2,.04,1e-14);
  assert.deepEqual(result,expected);assert.equal(result.count,count);assert.equal(calls.length,result.iterations+2);assert(calls.every(partition=>partition==='train'));
  assert.equal(result.medians.vacant,.5);
 }
});

test('stream fit supports the issuer-disjoint training partition and rejects any holdout fit before replay',async()=>{
 const entries=sampleRows(5);let replayCalls=0;
 const options={featureIds,partition:'firmTrain',expectedRowCount:entries.length,maximumIterations:2,
  replayRows:async function*(partition){assert.equal(partition,'firmTrain');replayCalls++;yield* entries;},featureMedian:async(_partition,id)=>upperMedian(entries.map(entry=>entry.row.features[id]))};
 const result=await fitOpportunityStream(options);assert.equal(result.partition,'firmTrain');assert.equal(replayCalls,result.iterations+2);
 await assert.rejects(()=>fitOpportunityStream({...options,partition:'test',replayRows:()=>{throw new Error('must not be called');}}),/restricted to train, firmTrain, or historical rollingFold/);
 assert.equal(replayCalls,result.iterations+2);
});

test('stream fit fails closed on replay count, order, content drift, invalid labels and out-of-range features',async()=>{
 const entries=sampleRows(5),median=async(_partition,id)=>upperMedian(entries.map(entry=>entry.row.features[id]));
 const create=source=>fitOpportunityStream({featureIds,partition:'train',featureMedian:median,maximumIterations:2,replayRows:source});
 let pass=0;
 await assert.rejects(()=>create(async function*(partition){assert.equal(partition,'train');pass++;yield* (pass===1?entries:entries.slice(0,-1));}),/expected stable count/);
 pass=0;
 await assert.rejects(()=>create(async function*(partition){assert.equal(partition,'train');pass++;yield* (pass===1?entries:[...entries].reverse());}),/strictly increasing/);
 pass=0;
 await assert.rejects(()=>create(async function*(partition){assert.equal(partition,'train');pass++;if(pass===1){yield* entries;return;}for(const entry of entries)yield entry.index===entries[0].index?{...entry,row:{...entry.row,outcome:{label:1-entry.row.outcome.label}}}:entry;}),/content changed/);
 await assert.rejects(()=>create(async function*(partition){assert.equal(partition,'train');yield {...entries[0],row:{...entries[0].row,outcome:{label:2}}};}),/label must be binary/);
 await assert.rejects(()=>create(async function*(partition){assert.equal(partition,'train');yield {...entries[0],row:{...entries[0].row,features:{...entries[0].row.features,value:1.1}}};}),/feature value must be null or finite within \[0,1\]/);
});

test('stream fit requires explicit feature medians and rejects unsupported or oversized inputs',async()=>{
 const entry=sampleRows(1)[0];
 await assert.rejects(()=>fitOpportunityStream({featureIds,partition:'validation',replayRows:()=>{throw new Error('must not be called');},featureMedian:()=>.5}),/restricted to train, firmTrain, or historical rollingFold/);
 await assert.rejects(()=>fitOpportunityStream({featureIds,partition:'train',replayRows:async function*(){yield entry;},featureMedian:async()=>1.1}),/feature median/);
 await assert.rejects(()=>fitOpportunityStream({featureIds,partition:'train',expectedRowCount:50_001,replayRows:async function*(){},featureMedian:async()=>.5}),/expectedRowCount/);
 await assert.rejects(()=>fitOpportunityStream({featureIds,partition:'train',replayRows:async function*(){yield entry;},featureMedian:async()=>undefined}),/must be null or finite/);
});

test('stream fit rejects a partition snapshot change during median lookup or row replay',async()=>{
 const entry=sampleRows(1)[0];let version=4,replays=0,medianCalls=0;
 await assert.rejects(()=>fitOpportunityStream({featureIds,partition:'train',expectedPartitionVersion:4,getPartitionVersion:()=>version,
  replayRows:async function*(){replays++;yield entry;},
  featureMedian:async()=>{medianCalls++;if(medianCalls===featureIds.length)version=5;return .5;},
 }),/snapshot changed during fit/);
 assert.equal(replays,0,'fit must stop before reading rows when median queries crossed snapshots');
 version=8;medianCalls=0;
 await assert.rejects(()=>fitOpportunityStream({featureIds,partition:'train',expectedPartitionVersion:8,getPartitionVersion:()=>version,expectedRowCount:1,
  replayRows:async function*(){replays++;yield entry;version=9;},
  featureMedian:async()=>.5,
 }),/snapshot changed during fit/);
 assert.equal(replays,1,'row replay that changes the pinned assignment version must be rejected immediately');
});

test('SQLite partition filters and SQL medians feed the same bounded streaming trainer',async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'opportunity-stream-fit-store-'));
 const input=path.join(root,'panel.jsonl');
 const rows=Array.from({length:10},(_,index)=>({
  symbol:`S${index}`,firmId:`F${index}`,asOf:`2024-01-${String(index+1).padStart(2,'0')}`,
  outcome:{label:index%2,observedAt:`2024-08-${String(index+1).padStart(2,'0')}`},
  benchmark:{score:.5,availableAt:`2024-08-${String(index+2).padStart(2,'0')}`},
  safety:{tradable:'PASS',conflict:'PASS',criticalData:'PASS'},
  features:{value:[.1,.7,.4,.9,.3,.8,.2,.6,.5,.95][index],momentum:index%3===0?null:index/10,quality:.5,vacant:null},
 }));
 await fs.writeFile(input,`${rows.map(JSON.stringify).join('\n')}\n`);
 const featureNames=[...featureIds];
 const store=await createOpportunityPanelStore({tempRoot:root,projectRow:(row)=>({
  securityId:row.symbol,firmId:row.firmId,asOfMs:Date.parse(row.asOf),asOfMonth:row.asOf.slice(0,7),
  observedAtMs:Math.max(Date.parse(row.outcome.observedAt),Date.parse(row.benchmark.availableAt)),
  label:row.outcome.label,benchmarkScore:row.benchmark.score,safetyPass:true,
  features:featureNames.map(id=>row.features[id]??null),
 }),featureNames,limits:{maxBytes:64*1024,maxRows:rows.length,maxRecordBytes:4096,maxTempBytes:16*1024*1024,batchRows:4}});
 try{
  await store.ingestJsonl(input);
  for(let start=0;start<rows.length;start+=4)await store.setRowDiagnosticsBatch(Array.from({length:Math.min(4,rows.length-start)},(_,offset)=>({index:start+offset,status:'VALID',errors:[]})));
  const assignments=rows.map((_,index)=>({index,chronology:index<6?'TRAIN':index<8?'VALIDATION':'TEST',isIssuerHoldout:index===1||index===5||index===9}));
  const hasher=createOpportunityPartitionAssignmentHasher();for(const assignment of assignments)hasher.update(assignment);const expectedDigest=hasher.finish();
  const sink=store.createPartitionSink();await sink.begin({expectedRowCount:rows.length,expectedSha256:expectedDigest.sha256});
  for(let start=0;start<assignments.length;start+=4)await sink.writeBatch(assignments.slice(start,start+4));
  await sink.commit();
  const fitFrom=async(partition,indices)=>fitOpportunityPanelPartition({store,featureIds,partition,maximumIterations:15,expectedRowCount:indices.length,expectedIndexSha256:indexDigest(indices)});
  const actual=await fitFrom('train',[0,1,2,3,4,5]);
  const expectedRows=rows.slice(0,6);
  const expected=await fitOpportunityStream({featureIds,partition:'train',maximumIterations:15,expectedRowCount:expectedRows.length,
   replayRows:async function*(){for(const [index,row] of expectedRows.entries())yield {index,row};},
   featureMedian:async(_partition,id)=>upperMedian(expectedRows.map(row=>row.features[id])),
  });
  const expectedModel={...expected};delete expectedModel.partition;
  assert.deepEqual(actual,expectedModel);
  assert.equal(actual.count,6);
  const firmTrain=await fitFrom('firmTrain',[0,2,3,4]);
  assert.equal(firmTrain.count,4,'issuer holdout rows are absent from the issuer-disjoint fit');
  const foldCutoff=Date.parse('2024-08-06T00:00:00Z'),foldIndices=[0,1,2,3,4],foldRows=foldIndices.map(index=>rows[index]);
  const rollingFold=await fitOpportunityPanelRollingFold({store,featureIds,asOfCutoffMs:foldCutoff,observedAtCutoffMs:foldCutoff,
   expectedRowCount:foldIndices.length,expectedIndexSha256:indexDigest(foldIndices),expectedPartitionVersion:store.partitionMetadata.version,
   maximumIterations:15,l2Lambda:.2,learningRate:.04,gradientTolerance:1e-14});
  const expectedFold=await fitOpportunityStream({featureIds,partition:'rollingFold',maximumIterations:15,l2Lambda:.2,learningRate:.04,gradientTolerance:1e-14,
   expectedRowCount:foldRows.length,replayRows:async function*(){for(const [index,row] of foldRows.entries())yield {index:foldIndices[index],row};},
   featureMedian:async(_partition,id)=>upperMedian(foldRows.map(row=>row.features[id]))});
  delete expectedFold.partition;delete expectedFold.count;assert.deepEqual(rollingFold,expectedFold);
  await assert.rejects(()=>fitOpportunityPanelRollingFold({store,featureIds,asOfCutoffMs:foldCutoff,observedAtCutoffMs:foldCutoff,
   expectedRowCount:foldIndices.length,expectedIndexSha256:'0'.repeat(64),expectedPartitionVersion:store.partitionMetadata.version,
   maximumIterations:2,l2Lambda:.2,learningRate:.04,gradientTolerance:1e-14}),/membership digest differs/);
  await assert.rejects(()=>fitOpportunityPanelRollingFold({store,featureIds,asOfCutoffMs:foldCutoff,observedAtCutoffMs:foldCutoff,
   expectedRowCount:foldIndices.length,expectedIndexSha256:indexDigest(foldIndices),expectedPartitionVersion:store.partitionMetadata.version+1,
   maximumIterations:2,l2Lambda:.2,learningRate:.04,gradientTolerance:1e-14}),/snapshot changed before fit/);
  const emptyFold=await fitOpportunityPanelRollingFold({store,featureIds,asOfCutoffMs:Date.parse('2024-01-31T00:00:00Z'),observedAtCutoffMs:Date.parse('2024-01-31T00:00:00Z'),
   expectedRowCount:0,expectedIndexSha256:indexDigest([]),expectedPartitionVersion:store.partitionMetadata.version,maximumIterations:15,l2Lambda:.2,learningRate:.04,gradientTolerance:1e-14});
  assert.deepEqual(emptyFold,{ids:featureIds,coefficients:featureIds.map(()=>0),intercept:0,medians:Object.fromEntries(featureIds.map(id=>[id,.5])),converged:false,iterations:0,gradientNorm:null,objective:null});
  await assert.rejects(()=>fitOpportunityPanelPartition({store,featureIds,partition:'validation',expectedRowCount:0,expectedIndexSha256:indexDigest([])}),/restricted to train or firmTrain/);
  await assert.rejects(()=>fitOpportunityPanelPartition({store,featureIds,partition:'train',maximumIterations:1,expectedRowCount:6,expectedIndexSha256:'0'.repeat(64)}),/membership digest differs/);
  const beforeMutation=store.partitionMetadata.version;
  await store.setRowDiagnostics(0,{status:'INVALID',errors:['snapshot mutation fixture']});
  assert.equal(store.partitionMetadata.version,beforeMutation+1,'eligibility changes must advance the store fit-snapshot version');
  await assert.rejects(()=>fitOpportunityStream({featureIds,partition:'train',expectedPartitionVersion:beforeMutation,getPartitionVersion:()=>store.partitionMetadata.version,
   replayRows:async function*(){throw new Error('stale fit must reject before replay');},featureMedian:async()=>.5}),/snapshot changed during fit/);
  await assert.rejects(()=>fitOpportunityPanelRollingFold({store,featureIds,asOfCutoffMs:foldCutoff,observedAtCutoffMs:foldCutoff,
   expectedRowCount:foldIndices.length,expectedIndexSha256:indexDigest(foldIndices),expectedPartitionVersion:beforeMutation,
   maximumIterations:2,l2Lambda:.2,learningRate:.04,gradientTolerance:1e-14}),/snapshot changed before fit/);
 }finally{await store.cleanup();await fs.rm(root,{recursive:true,force:true});}
});
