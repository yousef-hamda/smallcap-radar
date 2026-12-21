import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {chooseOpportunityThresholdFromReplay} from '../research/opportunity-stream-threshold.mjs';

const ids=['x','y'];
const model={ids,coefficients:[1.3,-.4],intercept:-.2,medians:{x:.5,y:.5}};
const sigmoid=value=>1/(1+Math.exp(-Math.max(-30,Math.min(30,value))));
const reference=(fit,rows)=>{
 if(!rows.length)return .5;
 const score=row=>fit.intercept+fit.ids.reduce((sum,id,index)=>sum+fit.coefficients[index]*(Number.isFinite(row.features?.[id])?row.features[id]:fit.medians[id]),0);
 const candidates=[...new Set(rows.map(row=>sigmoid(score(row))))].sort((a,b)=>a-b),minimum=Math.max(10,Math.ceil(rows.length*.05));
 return candidates.reduce((best,threshold)=>{
  const predicted=rows.filter(row=>sigmoid(score(row))>=threshold);
  if(predicted.length<minimum)return best;
  const positives=rows.filter(row=>row.outcome.label===1).length,truePositives=predicted.filter(row=>row.outcome.label===1).length;
  const utilities=predicted.map(row=>row.outcome?.netUtility).filter(Number.isFinite);
  const value=utilities.length===predicted.length?utilities.reduce((sum,item)=>sum+item,0)/predicted.length:.7*truePositives/predicted.length+.3*(positives?truePositives/positives:0);
  return value>best.utility?{threshold,utility:value}:best;
 },{threshold:.5,utility:-1}).threshold;
};
const digest=rows=>createHash('sha256').update(rows.map((_,index)=>`${index}\n`).join('')).digest('hex');
const digestIndices=indices=>createHash('sha256').update(indices.map(index=>`${index}\n`).join('')).digest('hex');
const replay=rows=>async function*(){for(const [index,row] of rows.entries())yield {index,row};};

test('streamed threshold matches in-memory utility selection including tied scores',async()=>{
 const rows=Array.from({length:120},(_,index)=>{
  const x=(index%15)/14,y=(Math.floor(index/15)%4)/3;
  return {features:{x,y},outcome:{label:(index*7+Math.floor(index/3))%5<2?1:0,netUtility:((index*13)%19-7)/100}};
 });
 const actual=await chooseOpportunityThresholdFromReplay({model,featureIds:ids,streamRows:replay(rows),expectedRowCount:rows.length,expectedIndexSha256:digest(rows)});
 assert.equal(actual,reference(model,rows));
});

test('streamed threshold accepts sparse original source indices while verifying exact partition membership',async()=>{
 const rows=Array.from({length:30},(_,index)=>({features:{x:index%2?0.9:0.1,y:.5},outcome:{label:index%2,netUtility:index%2?.2:-.1}}));
 const indices=rows.map((_row,index)=>index*3+2);
 const streamRows=async function*(){for(let index=0;index<rows.length;index++)yield {index:indices[index],row:rows[index]};};
 const actual=await chooseOpportunityThresholdFromReplay({model,featureIds:ids,streamRows,expectedRowCount:rows.length,expectedIndexSha256:digestIndices(indices)});
 assert.equal(actual,reference(model,rows));
 await assert.rejects(()=>chooseOpportunityThresholdFromReplay({model,featureIds:ids,streamRows:async function*(){yield {index:indices[0],row:rows[0]};yield {index:indices[0],row:rows[1]};},expectedRowCount:2,expectedIndexSha256:digestIndices(indices.slice(0,2))}),/strictly increasing source indices/);
 await assert.rejects(()=>chooseOpportunityThresholdFromReplay({model,featureIds:ids,streamRows:async function*(){yield {index:-1,row:rows[0]};},expectedRowCount:1,expectedIndexSha256:digestIndices([-1])}),/strictly increasing source indices/);
});

test('streamed threshold matches classification fallback for incomplete utilities and clipped scores',async()=>{
 const rows=Array.from({length:24},(_,index)=>({features:{x:index<12?-1000:1000,y:.5},outcome:{label:index%3===0?1:0,...(index%4?{netUtility:index/100}:{})}}));
 const extreme={...model,coefficients:[1000,0],intercept:0};
 const actual=await chooseOpportunityThresholdFromReplay({model:extreme,featureIds:ids,streamRows:replay(rows),expectedRowCount:rows.length,expectedIndexSha256:digest(rows)});
 assert.equal(actual,reference(extreme,rows));
});

test('streamed threshold rejects count, digest, order, labels, and model-schema mismatches',async()=>{
 const rows=Array.from({length:12},(_,index)=>({features:{x:index/12,y:.5},outcome:{label:index%2,netUtility:0}}));
 const options={model,featureIds:ids,streamRows:replay(rows),expectedRowCount:rows.length,expectedIndexSha256:digest(rows)};
 await assert.rejects(()=>chooseOpportunityThresholdFromReplay({...options,expectedRowCount:11}),/extra rows/);
 await assert.rejects(()=>chooseOpportunityThresholdFromReplay({...options,expectedIndexSha256:'0'.repeat(64)}),/membership digest/);
 await assert.rejects(()=>chooseOpportunityThresholdFromReplay({...options,streamRows:async function*(){for(let index=0;index<rows.length;index++)yield {index:index===0?1:index===1?0:index,row:rows[index]};}}),/strictly increasing source indices/);
 const invalid=rows.map(row=>({...row,outcome:{...row.outcome,label:2}}));
 await assert.rejects(()=>chooseOpportunityThresholdFromReplay({...options,streamRows:replay(invalid)}),/non-binary label/);
 await assert.rejects(()=>chooseOpportunityThresholdFromReplay({...options,featureIds:['y','x']}),/feature order/);
});
