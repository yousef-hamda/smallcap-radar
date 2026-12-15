import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {planOpportunityRollingFolds} from '../research/opportunity-rolling-fold-plan.mjs';

const safety={tradable:'PASS',conflict:'PASS',criticalData:'PASS'};

function makeRows(){
  const rows=[];
  for(let month=0;month<18;month++)for(let company=0;company<3;company++){
    const asOf=new Date(Date.UTC(2000,month,1)),delay=company===0?30:20;
    rows.push({index:rows.length,status:month===4&&company===1?'INVALID':'VALID',row:{
      firmId:`F${company}`,symbol:`S${company}`,asOf:asOf.toISOString().slice(0,10),safety,
      features:{x:month/18},outcome:{label:(month+company)%2,observedAt:new Date(asOf.getTime()+delay*86_400_000).toISOString()},
      benchmark:company===2?{availableAt:new Date(asOf.getTime()+40*86_400_000).toISOString()}:null,
    }});
  }
  rows[7].row.safety={...safety,criticalData:'FAIL'};
  return rows;
}

function reference(rows){
  const valid=rows.filter(({status,row})=>status==='VALID'&&Object.values(row.safety).every(value=>value==='PASS'));
  const dates=[...new Set(valid.map(({row})=>Date.parse(`${row.asOf}T00:00:00Z`)))].sort((a,b)=>a-b);
  return [.5,.65,.8].map(fraction=>{
    const cutoff=dates[Math.floor(dates.length*fraction)],digest=createHash('sha256');let expectedRowCount=0;
    rows.forEach(({index,status,row})=>{
      if(status!=='VALID'||Object.values(row.safety).some(value=>value!=='PASS'))return;
      const asOf=Date.parse(`${row.asOf}T00:00:00Z`),outcomeAt=Date.parse(row.outcome.observedAt),benchmarkAt=row.benchmark?Date.parse(row.benchmark.availableAt):NaN;
      const observed=Number.isFinite(benchmarkAt)?Math.max(outcomeAt,benchmarkAt):outcomeAt;
      if(asOf<=cutoff&&observed<=cutoff){digest.update(`${index}\n`);expectedRowCount+=1;}
    });
    return {cutoff,expectedRowCount,expectedIndexSha256:digest.digest('hex')};
  });
}

test('streamed rolling folds match the reference cutoffs, purge rules, and ordered membership digests',async()=>{
  const rows=makeRows();
  assert.deepEqual(await planOpportunityRollingFolds({streamRows:()=>rows,expectedRowCount:rows.length}),reference(rows));
});

test('streamed rolling-fold planner rejects short, reordered, truncated, and drifted panels',async()=>{
  const rows=makeRows();
  assert.deepEqual(await planOpportunityRollingFolds({streamRows:()=>rows.slice(0,12),expectedRowCount:12}),[]);
  const reordered=[...rows];[reordered[0],reordered[1]]=[reordered[1],reordered[0]];
  await assert.rejects(()=>planOpportunityRollingFolds({streamRows:()=>reordered,expectedRowCount:rows.length}),/ordered row index/);
  await assert.rejects(()=>planOpportunityRollingFolds({streamRows:()=>rows.slice(0,-1),expectedRowCount:rows.length}),/expected/);
  let pass=0;
  await assert.rejects(()=>planOpportunityRollingFolds({streamRows:()=>{
    pass+=1;
    const copy=rows.map(entry=>({...entry,row:{...entry.row,features:{...entry.row.features}}}));
    if(pass===2)copy[0].row.features.x=.99;
    return copy;
  },expectedRowCount:rows.length}),/changed between planning passes/);
});
