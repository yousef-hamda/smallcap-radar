import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {compactFinalMetrics,compactFinalMetricsFromReplay} from '../research/compact-final-metrics.mjs';
import {firmIdentity,metrics,monthlyRankingMetrics,rankCorrelation} from '../research/weight-lab.mjs';
import {pairedIssuerTimeBlockAucDelta} from '../research/dependent-bootstrap.mjs';

const model={ids:['x','y'],coefficients:[1.1,-.8],intercept:-.15,medians:{x:.5,y:.4}};
const score=row=>model.intercept+model.ids.reduce((total,id,index)=>total+model.coefficients[index]*(Number.isFinite(row.features[id])?row.features[id]:model.medians[id]),0);

function fixture(){
 const counts=[9,10,19,24],rows=[];let index=0;
 for(let month=0;month<counts.length;month++)for(let item=0;item<counts[month];item++,index++){
  const identity=index%5===0?{}:index%5===1?{symbol:`S${index}`}:{securityMaster:{securityId:`SEC${index}`}};
  const issuer=index%7===0?{firm:`F${index}`}:{firmId:`F${index}`};
  rows.push({
   ...identity,...issuer,asOf:`2024-${String(month+1).padStart(2,'0')}-01`,features:{x:[.1,.2,.2,.8,.8,.5][index%6],y:index%4===0?null:(index%9)/8},
   outcome:{label:(index*7+month)%11<4?1:0,...(index%13?{netUtility:((index*17)%23-9)/100}:{})},
   benchmark:{...(index%7?{score:Math.round((index%10)/2)/5}:{}),...(index%5?{netReturn:((index*3)%17-6)/100}:{})},
  });
 }
 return rows;
}

test('compact final diagnostics match legacy metrics and rank correlation without retaining source rows',()=>{
 const rows=fixture(),threshold=.47;
 const compact=compactFinalMetrics({rows,scoreForRow:score,threshold});
 assert.deepEqual(compact.metrics,metrics(model,rows,threshold));
 assert.equal(compact.rankCorrelation,rankCorrelation(model,rows));
 const expectedPaired=rows.filter(row=>Number.isFinite(score(row))&&Number.isFinite(row.benchmark?.score));
 assert.equal(compact.pairedRows.length,expectedPaired.length);
 assert.deepEqual(compact.pairedRows.map(row=>[row.asOf,row.firmId,row.securityMaster.securityId,row.outcome.label,row.outcome.netUtility,row.score,row.benchmark.score]),
  expectedPaired.map(row=>[row.asOf,firmIdentity(row),String(row.securityMaster?.securityId??row.symbol??row.firmId??row.cik??''),row.outcome.label,row.outcome.netUtility,score(row),row.benchmark.score]));
 assert.deepEqual(compact.pairedCandidateRanking,monthlyRankingMetrics(expectedPaired,row=>score(row)));
 assert.deepEqual(compact.pairedBenchmarkRanking,monthlyRankingMetrics(expectedPaired,row=>row.benchmark.score));
 const byMonth=new Map();for(const row of rows)if(Number.isFinite(row.benchmark?.netReturn)){const month=row.asOf.slice(0,7);if(!byMonth.has(month))byMonth.set(month,[]);byMonth.get(month).push(row.benchmark.netReturn);}
 const monthly=[...byMonth.values()].map(values=>values.reduce((sum,value)=>sum+value,0)/values.length);
 assert.deepEqual(compact.marketBenchmark,{crossSections:monthly.length,universeMeanMonthlyNetReturn:monthly.length?monthly.reduce((sum,value)=>sum+value,0)/monthly.length:null});
});

test('compact bootstrap rows preserve the seeded paired issuer and time-block interval exactly',()=>{
 const rows=fixture(),compact=compactFinalMetrics({rows,scoreForRow:score}).pairedRows;
 const full=rows.filter(row=>Number.isFinite(score(row))&&Number.isFinite(row.benchmark?.score));
 const options={seed:'compact-parity',repetitions:100,blockLengthMonths:1,minimumIndependentBlocks:2,firmIdentity};
 const expected=pairedIssuerTimeBlockAucDelta(full,row=>score(row),row=>row.benchmark.score,options);
 const actual=pairedIssuerTimeBlockAucDelta(compact,row=>row.score,row=>row.benchmark.score,options);
 assert.deepEqual(actual,expected);
});

test('replayed final metrics match compact in-memory metrics and verify ordered partition membership',async()=>{
 const sourceRows=fixture(),entries=sourceRows.map((row,index)=>({index:index*2+1,row})),digest=createHash('sha256');
 for(const entry of entries)digest.update(`${entry.index}\n`);
 const expected=compactFinalMetrics({rows:sourceRows,scoreForRow:score,threshold:.47});
 const actual=await compactFinalMetricsFromReplay({streamRows:()=>entries,expectedRowCount:entries.length,expectedIndexSha256:digest.digest('hex'),scoreForRow:score,threshold:.47});
 assert.deepEqual(actual,expected);
});

test('replayed final metrics fail closed on truncation, reorder, and wrong split digest',async()=>{
 const rows=fixture(),entries=rows.map((row,index)=>({index,row})),digest=createHash('sha256');
 for(const entry of entries)digest.update(`${entry.index}\n`);
 const expectedIndexSha256=digest.digest('hex'),options={expectedRowCount:entries.length,expectedIndexSha256,scoreForRow:score};
 await assert.rejects(()=>compactFinalMetricsFromReplay({streamRows:()=>entries.slice(0,-1),...options}),/returned .* expected/);
 const reordered=[...entries];[reordered[0],reordered[1]]=[reordered[1],reordered[0]];
 await assert.rejects(()=>compactFinalMetricsFromReplay({streamRows:()=>reordered,...options}),/increasing ordered row indices/);
 await assert.rejects(()=>compactFinalMetricsFromReplay({streamRows:()=>entries,...options,expectedIndexSha256:'0'.repeat(64)}),/membership digest differs/);
});
