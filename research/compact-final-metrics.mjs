import {createHash} from 'node:crypto';

const finite=value=>typeof value==='number'&&Number.isFinite(value);
const mean=values=>values.length?values.reduce((sum,value)=>sum+value,0)/values.length:null;
const sigmoid=value=>1/(1+Math.exp(-Math.max(-30,Math.min(30,value))));
const monthKey=row=>typeof row?.asOf==='string'&&/^\d{4}-\d{2}-\d{2}/.test(row.asOf)?row.asOf.slice(0,7):null;
const identity=row=>{const value=row?.firmId??row?.firm??row?.cik??row?.companyId??row?.symbol;return value==null?'':String(value).trim();};
const tieKey=row=>String(row?.securityMaster?.securityId??row?.symbol??row?.firmId??row?.cik??'');

function auc(entries,scoreOf){
  const ranked=entries.map(entry=>({score:scoreOf(entry),label:entry.outcome.label})).sort((a,b)=>a.score-b.score);
  const positives=ranked.filter(item=>item.label===1).length,negatives=ranked.filter(item=>item.label===0).length;
  if(!positives||!negatives)return null;
  let index=0,positiveRankSum=0;
  while(index<ranked.length){
    let end=index+1,groupPositives=Number(ranked[index].label===1);
    while(end<ranked.length&&ranked[end].score===ranked[index].score){groupPositives+=Number(ranked[end].label===1);end++;}
    positiveRankSum+=groupPositives*(index+1+end)/2;index=end;
  }
  return (positiveRankSum-positives*(positives+1)/2)/(positives*negatives);
}

function averagePrecision(entries){
  const ranked=entries.map(entry=>({score:entry.score,label:entry.outcome.label})).sort((a,b)=>b.score-a.score);
  const positives=ranked.reduce((sum,item)=>sum+Number(item.label===1),0);
  if(!positives)return null;
  let seen=0,ap=0,index=0;
  while(index<ranked.length){
    let end=index+1,groupPositives=Number(ranked[index].label===1);
    while(end<ranked.length&&ranked[end].score===ranked[index].score){groupPositives+=Number(ranked[end].label===1);end++;}
    seen+=groupPositives;
    if(groupPositives)ap+=(groupPositives/positives)*(seen/end);
    index=end;
  }
  return ap;
}

function monthlyRanking(entries,scoreOf,totalRows){
  const usable=entries.filter(entry=>finite(scoreOf(entry))),byMonth=new Map();
  for(const entry of usable){
    if(entry.month===null)continue;
    if(!byMonth.has(entry.month))byMonth.set(entry.month,[]);
    byMonth.get(entry.month).push(entry);
  }
  const months=[];
  for(const [month,values] of [...byMonth.entries()].sort(([a],[b])=>a.localeCompare(b))){
    const ordered=values.sort((left,right)=>scoreOf(right)-scoreOf(left)||(left.tie<right.tie?-1:left.tie>right.tie?1:0));
    if(ordered.length<10)continue;
    let remaining=ordered.length*.1,selectedWeight=0,positiveWeight=0,utilityTotal=0,utilityComplete=true;
    for(const item of ordered){
      if(remaining<=0)break;
      const weight=Math.min(1,remaining);selectedWeight+=weight;positiveWeight+=item.outcome.label*weight;
      if(finite(item.outcome.netUtility))utilityTotal+=item.outcome.netUtility*weight;else utilityComplete=false;
      remaining-=weight;
    }
    const baseRate=mean(values.map(item=>item.outcome.label));
    months.push({month,rows:values.length,baseRate,topDecileLift:baseRate>0?(positiveWeight/selectedWeight)/baseRate:null,topDecileNetUtility:utilityComplete&&selectedWeight?utilityTotal/selectedWeight:null});
  }
  const liftMonths=months.filter(month=>month.baseRate>0&&finite(month.topDecileLift));
  const utilityMonths=months.filter(month=>finite(month.topDecileNetUtility));
  return {rows:usable.length,coverage:totalRows?usable.length/totalRows:0,auc:auc(usable,scoreOf),crossSections:months.length,
    topDecileLift:liftMonths.length?mean(liftMonths.map(month=>month.topDecileLift)):null,
    topDecileNetUtility:utilityMonths.length===months.length&&months.length?mean(utilityMonths.map(month=>month.topDecileNetUtility)):null,
    utilityCoverage:months.length?utilityMonths.length/months.length:0};
}

function rankCorrelation(entries){
  const usable=entries.filter(entry=>finite(entry.outcome.netUtility));
  if(usable.length<3)return null;
  const rank=values=>{
    const ordered=values.map((value,index)=>({value,index})).sort((a,b)=>a.value-b.value),result=Array(values.length);
    for(let start=0;start<ordered.length;){
      let end=start+1;while(end<ordered.length&&ordered[end].value===ordered[start].value)end++;
      const average=(start+end-1)/2;for(let index=start;index<end;index++)result[ordered[index].index]=average;start=end;
    }
    return result;
  };
  const x=rank(usable.map(entry=>entry.score)),y=rank(usable.map(entry=>entry.outcome.netUtility));
  const meanX=mean(x),meanY=mean(y);
  const numerator=x.reduce((sum,value,index)=>sum+(value-meanX)*(y[index]-meanY),0);
  const denominator=Math.sqrt(x.reduce((sum,value)=>sum+(value-meanX)**2,0)*y.reduce((sum,value)=>sum+(value-meanY)**2,0));
  return denominator?numerator/denominator:null;
}

/** Produce final-test diagnostics from compact records, retaining no source-row objects. */
export function compactFinalMetrics({rows,scoreForRow,threshold=.5}={}){
  if(!Array.isArray(rows)||typeof scoreForRow!=='function'||!finite(threshold))throw new TypeError('rows, scoreForRow, and a finite threshold are required');
  const entries=[];let positiveCount=0,truePositiveCount=0,brierTotal=0,logLossTotal=0;
  for(const row of rows){
    const score=scoreForRow(row),label=row.outcome.label,rawProbability=sigmoid(score),netUtility=row.outcome?.netUtility;
    const tie=tieKey(row),entry={
      asOf:row.asOf,month:monthKey(row),tie,score,rawProbability,
      outcome:{label,...(netUtility===undefined?{}:{netUtility})},
      benchmark:{...(row.benchmark?.score===undefined?{}:{score:row.benchmark.score}),...(row.benchmark?.netReturn===undefined?{}:{netReturn:row.benchmark.netReturn})},
      firmId:identity(row),securityMaster:{securityId:tie},
    };
    entries.push(entry);
    if(label===1){positiveCount++;if(rawProbability>=threshold)truePositiveCount++;}
    brierTotal+=(rawProbability-label)**2;
    const bounded=Math.max(1e-9,Math.min(1-1e-9,rawProbability));
    logLossTotal+=label*Math.log(bounded)+(1-label)*Math.log(1-bounded);
  }
  const positiveRate=mean(entries.map(entry=>entry.outcome.label));
  const predictedCount=entries.filter(entry=>entry.rawProbability>=threshold).length;
  const ap=averagePrecision(entries);
  const metrics={
    rows:entries.length,positiveRate,auc:auc(entries,entry=>entry.score),averagePrecision:ap,
    averagePrecisionBaseline:positiveRate,averagePrecisionLift:ap!==null&&positiveRate>0?ap/positiveRate:null,
    threshold,precision:predictedCount?truePositiveCount/predictedCount:0,recall:positiveCount?truePositiveCount/positiveCount:0,
    probability:null,calibrationStatus:'uncalibrated',
    uncalibratedSigmoidBrierDiagnostic:entries.length?brierTotal/entries.length:null,
    uncalibratedSigmoidLogLossDiagnostic:entries.length?-logLossTotal/entries.length:null,
    ...monthlyRanking(entries,entry=>entry.score,entries.length),
  };
  const pairedRows=entries.filter(entry=>finite(entry.score)&&finite(entry.benchmark.score));
  const pairedCandidateRanking=monthlyRanking(pairedRows,entry=>entry.score,pairedRows.length);
  const pairedBenchmarkRanking=monthlyRanking(pairedRows,entry=>entry.benchmark.score,pairedRows.length);
  const benchmarkByMonth=new Map();
  for(const entry of entries){
    if(!finite(entry.benchmark.netReturn)||entry.month===null)continue;
    if(!benchmarkByMonth.has(entry.month))benchmarkByMonth.set(entry.month,[]);
    benchmarkByMonth.get(entry.month).push(entry.benchmark.netReturn);
  }
  const monthlyReturns=[...benchmarkByMonth.values()].map(mean);
  return {metrics,rankCorrelation:rankCorrelation(entries),pairedRows,pairedCandidateRanking,pairedBenchmarkRanking,
    marketBenchmark:{crossSections:monthlyReturns.length,universeMeanMonthlyNetReturn:monthlyReturns.length?mean(monthlyReturns):null}};
}
/** Score a replayed test partition after ledger access while retaining only compact metric records. */
export async function compactFinalMetricsFromReplay({streamRows,expectedRowCount,expectedIndexSha256,scoreForRow,threshold=.5,maxRows=1_000_000}={}){
  if(typeof streamRows!=='function'||!Number.isSafeInteger(expectedRowCount)||expectedRowCount<0||expectedRowCount>maxRows
    ||!/^[a-f0-9]{64}$/i.test(expectedIndexSha256??'')||typeof scoreForRow!=='function'||!finite(threshold)){
    throw new TypeError('replay factory, bounded row count, partition digest, score function, and finite threshold are required');
  }
  const source=await streamRows();
  if(!source||typeof source[Symbol.asyncIterator]!=='function'&&typeof source[Symbol.iterator]!=='function')throw new TypeError('final-metrics replay must return an iterable');
  const digest=createHash('sha256'),rows=[];let count=0,previousIndex=-1;
  for await(const entry of source){
    if(count>=expectedRowCount)throw new Error('final-metrics replay returned extra rows');
    if(!entry||!Number.isSafeInteger(entry.index)||entry.index<=previousIndex||!entry.row||typeof entry.row!=='object'||Array.isArray(entry.row)){
      throw new Error(`final-metrics replay expected increasing ordered row indices at partition row ${count}`);
    }
    previousIndex=entry.index;digest.update(`${entry.index}\n`);
    const row=entry.row,score=scoreForRow(row),tie=tieKey(row),netUtility=row.outcome?.netUtility;
    rows.push({asOf:row.asOf,firmId:identity(row),securityMaster:{securityId:tie},score,
      outcome:{label:row.outcome?.label,...(netUtility===undefined?{}:{netUtility})},
      benchmark:{...(row.benchmark?.score===undefined?{}:{score:row.benchmark.score}),...(row.benchmark?.netReturn===undefined?{}:{netReturn:row.benchmark.netReturn})}});
    count+=1;
  }
  if(count!==expectedRowCount)throw new Error(`final-metrics replay returned ${count} rows; expected ${expectedRowCount}`);
  if(digest.digest('hex')!==expectedIndexSha256.toLowerCase())throw new Error('final-metrics replay partition membership digest differs from the pinned split');
  return compactFinalMetrics({rows,scoreForRow:row=>row.score,threshold});
}
