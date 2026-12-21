import {createHash} from 'node:crypto';

const SAFETY_KEYS=Object.freeze(['tradable','conflict','criticalData']);

function strictTimestamp(value){
  if(typeof value!=='string'||!/^[0-9]{4}-[0-9]{2}-[0-9]{2}(?:T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?(?:Z|[+-][0-9]{2}:[0-9]{2}))?$/.test(value))return NaN;
  const date=Date.parse(`${value.slice(0,10)}T00:00:00Z`),instant=Date.parse(value);
  return Number.isFinite(date)&&new Date(date).toISOString().slice(0,10)===value.slice(0,10)?instant:NaN;
}

function validObservation(row,status){
  return status==='VALID'&&SAFETY_KEYS.every(key=>row?.safety?.[key]==='PASS');
}

function outcomeObservedAt(row){
  const outcomeAt=strictTimestamp(row?.outcome?.observedAt);
  const benchmarkAt=row?.benchmark?.availableAt==null?NaN:strictTimestamp(row.benchmark.availableAt);
  return Number.isFinite(benchmarkAt)?Math.max(outcomeAt,benchmarkAt):outcomeAt;
}

async function visit(streamRows,expectedRowCount,pass,visitor,digest){
  const iterable=streamRows();
  if(!iterable||typeof iterable[Symbol.asyncIterator]!=='function'&&typeof iterable[Symbol.iterator]!=='function'){
    throw new TypeError('rolling-fold streamRows must return a fresh iterable');
  }
  let index=0;
  for await(const entry of iterable){
    if(index>=expectedRowCount)throw new Error(`rolling-fold stream pass ${pass} returned extra rows`);
    if(!entry||entry.index!==index||!entry.row||typeof entry.row!=='object')throw new Error(`rolling-fold stream pass ${pass} expected ordered row index ${index}`);
    digest.update(JSON.stringify({index,status:entry.status,row:entry.row}));
    await visitor(entry,index);
    index+=1;
  }
  if(index!==expectedRowCount)throw new Error(`rolling-fold stream pass ${pass} returned ${index} rows; expected ${expectedRowCount}`);
}

/** Plan the three historical stability folds from a replayable, ordered panel stream. */
export async function planOpportunityRollingFolds({streamRows,expectedRowCount,maximumRows=1_000_000}={}){
  if(typeof streamRows!=='function')throw new TypeError('rolling-fold streamRows must be a replayable iterator factory');
  if(!Number.isSafeInteger(expectedRowCount)||expectedRowCount<0||expectedRowCount>maximumRows)throw new RangeError(`expectedRowCount must be from 0 to ${maximumRows}`);
  const dates=new Set(),firstDigest=createHash('sha256');
  await visit(streamRows,expectedRowCount,1,({row,status})=>{
    if(!validObservation(row,status))return;
    const date=strictTimestamp(row.asOf);
    if(Number.isFinite(date))dates.add(date);
  },firstDigest);
  const orderedDates=[...dates].sort((a,b)=>a-b),firstPassSha256=firstDigest.digest('hex');
  if(orderedDates.length<6)return [];
  const cutoffs=[0.5,0.65,0.8].map(fraction=>orderedDates[Math.floor(orderedDates.length*fraction)]);
  const plans=cutoffs.map(cutoff=>({cutoff,expectedRowCount:0,expectedIndexSha256:null,digest:createHash('sha256')}));
  const secondDigest=createHash('sha256');
  await visit(streamRows,expectedRowCount,2,({row,status},index)=>{
    if(!validObservation(row,status))return;
    const asOf=strictTimestamp(row.asOf),observedAt=outcomeObservedAt(row);
    for(const plan of plans)if(asOf<=plan.cutoff&&observedAt<=plan.cutoff){
      plan.digest.update(`${index}\n`);
      plan.expectedRowCount+=1;
    }
  },secondDigest);
  if(firstPassSha256!==secondDigest.digest('hex'))throw new Error('rolling-fold panel stream changed between planning passes');
  return plans.map(({cutoff,expectedRowCount, digest})=>({cutoff,expectedRowCount,expectedIndexSha256:digest.digest('hex')}));
}
