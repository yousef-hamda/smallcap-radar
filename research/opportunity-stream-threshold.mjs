import {createHash} from 'node:crypto';

const finite=value=>typeof value==='number'&&Number.isFinite(value);
const sigmoid=value=>1/(1+Math.exp(-Math.max(-30,Math.min(30,value))));
const MAX_SOURCE_ORDER_UTILITY_OPERATIONS=50_000_000;

/** Reproduce validation threshold selection from an ordered replay without retaining panel rows. */
export async function chooseOpportunityThresholdFromReplay({model,featureIds,streamRows,expectedRowCount,expectedIndexSha256}={}){
  if(!model||!Array.isArray(model.ids)||!Array.isArray(model.coefficients)||model.ids.length!==featureIds?.length||model.coefficients.length!==featureIds?.length||!model.medians||!finite(model.intercept))throw new TypeError('threshold model shape does not match the feature schema');
  if(!Array.isArray(featureIds)||featureIds.length<1||featureIds.some((id,index)=>model.ids[index]!==id))throw new TypeError('threshold feature order must match the fitted model');
  if(typeof streamRows!=='function')throw new TypeError('threshold streamRows must be a replayable iterator factory');
  if(!Number.isSafeInteger(expectedRowCount)||expectedRowCount<0)throw new TypeError('threshold expectedRowCount must be a non-negative safe integer');
  if(typeof expectedIndexSha256!=='string'||!/^[a-f0-9]{64}$/i.test(expectedIndexSha256))throw new TypeError('threshold expectedIndexSha256 must be a SHA-256 digest');
  for(let index=0;index<featureIds.length;index+=1){
    if(!finite(model.coefficients[index]))throw new TypeError(`threshold coefficient ${featureIds[index]} must be finite`);
    if(!finite(model.medians[featureIds[index]]))throw new TypeError(`threshold median ${featureIds[index]} must be finite`);
  }
  const iterable=streamRows();
  if(!iterable||typeof iterable[Symbol.asyncIterator]!=='function'&&typeof iterable[Symbol.iterator]!=='function')throw new TypeError('threshold streamRows must return a fresh iterable');
  const rows=[],digest=createHash('sha256');
  let count=0,previous=-1,positiveCount=0;
  for await(const entry of iterable){
    if(count>=expectedRowCount)throw new Error('threshold validation replay contains extra rows');
    if(!entry||!Number.isSafeInteger(entry.index)||entry.index<0||entry.index<=previous||!entry.row||typeof entry.row!=='object')throw new Error(`threshold validation replay expected strictly increasing source indices after ${previous}`);
    const row=entry.row,label=row.outcome?.label;
    if(label!==0&&label!==1)throw new Error(`threshold validation row ${entry.index} has a non-binary label`);
    let score=model.intercept;
    for(let featureIndex=0;featureIndex<featureIds.length;featureIndex+=1){
      const id=featureIds[featureIndex],value=row.features?.[id],input=finite(value)?value:model.medians[id];
      if(!finite(input))throw new Error(`threshold validation row ${entry.index} has an invalid ${id} feature`);
      score+=model.coefficients[featureIndex]*input;
    }
    const probability=sigmoid(score);
    if(!finite(probability))throw new Error(`threshold validation row ${entry.index} produced a non-finite score`);
    const utility=row.outcome?.netUtility;
    rows.push({probability,label,utility:finite(utility)?utility:null});
    if(label===1)positiveCount+=1;
    digest.update(`${entry.index}\n`);previous=entry.index;count+=1;
  }
  if(count!==expectedRowCount)throw new Error(`threshold validation replay returned ${count} rows; expected ${expectedRowCount}`);
  if(digest.digest('hex')!==expectedIndexSha256.toLowerCase())throw new Error('threshold validation partition membership digest differs from the verified split');
  if(!rows.length)return 0.5;
  rows.sort((left,right)=>left.probability-right.probability);
  const groups=[];
  for(const row of rows){
    let group=groups.at(-1);
    if(!group||group.probability!==row.probability){group={probability:row.probability,count:0,positives:0};groups.push(group);}
    group.count+=1;
    if(row.label===1)group.positives+=1;
  }
  const suffix=new Array(groups.length);
  let selected=0,truePositives=0;
  for(let groupIndex=groups.length-1;groupIndex>=0;groupIndex-=1){
    const group=groups[groupIndex];selected+=group.count;truePositives+=group.positives;
    suffix[groupIndex]={selected,truePositives};
  }
  const minimumSelected=Math.max(10,Math.ceil(rows.length*.05));
  let bestThreshold=.5,bestUtility=-1,utilityOperations=0;
  for(let groupIndex=0;groupIndex<groups.length;groupIndex+=1){
    const totals=suffix[groupIndex];
    if(totals.selected<minimumSelected)continue;
    const precision=totals.truePositives/totals.selected,recall=positiveCount?totals.truePositives/positiveCount:0;
    // Match chooseThreshold's source-order floating point reduction exactly.
    // Sum only compact utilities, and cap work so pathological score diversity
    // fails closed instead of turning validation into an unbounded quadratic job.
    if(utilityOperations+rows.length>MAX_SOURCE_ORDER_UTILITY_OPERATIONS)throw new Error('exact source-order validation utility threshold work exceeds its bounded operation budget');
    utilityOperations+=rows.length;
    let utilityCount=0,utilityTotal=0;
    for(const row of rows)if(row.probability>=groups[groupIndex].probability&&row.utility!==null){utilityCount+=1;utilityTotal+=row.utility;}
    const utility=utilityCount===totals.selected?utilityTotal/totals.selected:precision*.7+recall*.3;
    if(utility>bestUtility){bestThreshold=groups[groupIndex].probability;bestUtility=utility;}
  }
  return bestThreshold;
}
