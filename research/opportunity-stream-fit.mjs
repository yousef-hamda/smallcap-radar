import {createHash} from 'node:crypto';

const DEFAULTS=Object.freeze({maximumIterations:1800,l2Lambda:.2,learningRate:.04,gradientTolerance:.0002});
const finite=value=>typeof value==='number'&&Number.isFinite(value);
const sigmoid=value=>1/(1+Math.exp(-Math.max(-30,Math.min(30,value))));

function validateFeatureIds(featureIds){
  if(!Array.isArray(featureIds)||featureIds.length<1||featureIds.length>64
    ||featureIds.some(id=>typeof id!=='string'||!id.trim())||new Set(featureIds).size!==featureIds.length){
    throw new TypeError('featureIds must contain 1 to 64 unique non-empty names');
  }
}

function validateSettings({maximumIterations,l2Lambda,learningRate,gradientTolerance}){
  if(!Number.isSafeInteger(maximumIterations)||maximumIterations<1||maximumIterations>100_000)throw new TypeError('maximumIterations must be from 1 to 100000');
  if(!finite(l2Lambda)||l2Lambda<0||l2Lambda>100)throw new TypeError('l2Lambda must be finite and from 0 to 100');
  if(!finite(learningRate)||learningRate<=0||learningRate>1)throw new TypeError('learningRate must be finite and from 0 to 1');
  if(!finite(gradientTolerance)||gradientTolerance<=0||gradientTolerance>1)throw new TypeError('gradientTolerance must be finite and from 0 to 1');
}

function validateEntry(entry,index,previousIndex,featureIds){
  if(!entry||typeof entry!=='object'||!Number.isSafeInteger(entry.index)||entry.index<0||entry.index<=previousIndex){
    throw new Error(`training replay row ${index} must have a strictly increasing non-negative safe integer index`);
  }
  const row=entry.row;
  if(!row||typeof row!=='object'||Array.isArray(row))throw new Error(`training replay row ${index} must contain a row object`);
  const label=row.outcome?.label;
  if(label!==0&&label!==1)throw new Error(`training replay row ${index} label must be binary`);
  if(!row.features||typeof row.features!=='object'||Array.isArray(row.features))throw new Error(`training replay row ${index} features must be an object`);
  for(const featureId of featureIds){
    const value=row.features[featureId];
    if(value!==null&&(!finite(value)||value<0||value>1))throw new Error(`training replay row ${index} feature ${featureId} must be null or finite within [0,1]`);
  }
  let serialized;
  try{serialized=JSON.stringify({index:entry.index,row});}
  catch(error){throw new Error(`training replay row ${index} cannot be fingerprinted: ${error instanceof Error?error.message:String(error)}`);}
  if(typeof serialized!=='string')throw new Error(`training replay row ${index} cannot be fingerprinted`);
  return {row,index:entry.index,serialized,label};
}

/**
 * Fit the Opportunity logistic model by replaying a permitted training
 * partition or cutoff-bounded historical rolling training fold. Row entries
 * must be {index,row}; indices must increase strictly
 * within each pass. A first pass pins count and ordered content fingerprint;
 * every gradient epoch and the final diagnostics pass must replay that same
 * input. This function never requests or accepts validation/test partitions.
 * Memory is O(feature count + one replay row); full-batch gradient math and
 * update order match weight-lab's in-memory fit implementation.
 */
export async function fitOpportunityStream({
  featureIds,
  partition,
  replayRows,
  featureMedian,
  maximumIterations=DEFAULTS.maximumIterations,
  l2Lambda=DEFAULTS.l2Lambda,
  learningRate=DEFAULTS.learningRate,
  gradientTolerance=DEFAULTS.gradientTolerance,
  expectedRowCount,
  expectedPartitionVersion,
  getPartitionVersion,
}={}){
  if(partition!=='train'&&partition!=='firmTrain'&&partition!=='rollingFold')throw new Error('stream fit is restricted to train, firmTrain, or historical rollingFold partitions');
  validateFeatureIds(featureIds);
  validateSettings({maximumIterations,l2Lambda,learningRate,gradientTolerance});
  if(typeof replayRows!=='function')throw new TypeError('replayRows must be a replayable iterator factory');
  if(typeof featureMedian!=='function')throw new TypeError('featureMedian must be an exact upper-median lookup callback');
  if(expectedRowCount!==undefined&&(!Number.isSafeInteger(expectedRowCount)||expectedRowCount<0||expectedRowCount>50_000))throw new TypeError('expectedRowCount must be from 0 to 50000');
  if((expectedPartitionVersion!==undefined||getPartitionVersion!==undefined)
    &&(!Number.isSafeInteger(expectedPartitionVersion)||expectedPartitionVersion<1||typeof getPartitionVersion!=='function')){
    throw new TypeError('partition snapshot pin requires a positive expectedPartitionVersion and getPartitionVersion callback');
  }
  const verifyPartitionSnapshot=async()=>{
    if(expectedPartitionVersion===undefined)return;
    const actual=await getPartitionVersion();
    if(actual!==expectedPartitionVersion)throw new Error(`training partition snapshot changed during fit; expected version ${expectedPartitionVersion}, found ${String(actual)}`);
  };

  await verifyPartitionSnapshot();
  const medians=Object.fromEntries(await Promise.all(featureIds.map(async id=>{
    const lookup=await featureMedian(partition,id);
    const value=lookup===null?0.5:lookup;
    if(!finite(value)||value<0||value>1)throw new Error(`feature median for ${id} must be null or finite within [0,1]`);
    return [id,value];
  })));
  await verifyPartitionSnapshot();
  const fingerprint=createHash('sha256');
  let rowCount=0,priorIndex=-1;
  await verifyPartitionSnapshot();
  for await(const entry of replayRows(partition)){
    const checked=validateEntry(entry,rowCount,priorIndex,featureIds);
    fingerprint.update(checked.serialized).update('\n');
    priorIndex=checked.index;rowCount++;
    if(rowCount>50_000)throw new Error('stream fit exceeds the bounded 50000-row training limit');
  }
  await verifyPartitionSnapshot();
  if(expectedRowCount!==undefined&&rowCount!==expectedRowCount)throw new Error(`training replay yielded ${rowCount} rows; expected ${expectedRowCount}`);
  const expectedFingerprint=fingerprint.digest('hex');
  const coefficients=featureIds.map(()=>0);
  let intercept=0;
  if(!rowCount)return {ids:[...featureIds],coefficients,intercept,medians,converged:false,iterations:0,gradientNorm:null,objective:null,count:0,partition};

  let iterations=0;
  const evaluate=async()=>{
    await verifyPartitionSnapshot();
    const gradient=featureIds.map(()=>0);
    let biasGradient=0,logLoss=0,count=0,prior=-1;
    const digest=createHash('sha256');
    for await(const entry of replayRows(partition)){
      const checked=validateEntry(entry,count,prior,featureIds);
      digest.update(checked.serialized).update('\n');
      prior=checked.index;
      const {row,label}=checked;
      const vector=featureIds.map(id=>finite(row.features[id])?row.features[id]:medians[id]);
      const linear=intercept+coefficients.reduce((sum,coefficient,index)=>sum+coefficient*vector[index],0);
      const probability=sigmoid(linear),error=probability-label;
      const boundedProbability=Math.max(1e-12,Math.min(1-1e-12,probability));
      logLoss-=label*Math.log(boundedProbability)+(1-label)*Math.log(1-boundedProbability);
      biasGradient+=error;
      for(let index=0;index<coefficients.length;index++)gradient[index]+=error*vector[index];
      count++;
    }
    await verifyPartitionSnapshot();
    if(count!==rowCount)throw new Error(`training replay yielded ${count} rows during fit; expected stable count ${rowCount}`);
    if(digest.digest('hex')!==expectedFingerprint)throw new Error('training replay row order or content changed between fit passes');
    const normalizedGradient=gradient.map((value,index)=>value/count+l2Lambda*coefficients[index]);
    const normalizedBiasGradient=biasGradient/count;
    const gradientNorm=Math.sqrt(normalizedBiasGradient**2+normalizedGradient.reduce((sum,value)=>sum+value**2,0));
    const objective=logLoss/count+l2Lambda*coefficients.reduce((sum,value)=>sum+value**2,0)/2;
    return {gradient:normalizedGradient,biasGradient:normalizedBiasGradient,gradientNorm,objective};
  };

  for(let epoch=0;epoch<maximumIterations;epoch++){
    const state=await evaluate();
    if(!finite(state.gradientNorm)||!finite(state.objective))break;
    if(state.gradientNorm<=gradientTolerance)break;
    intercept-=learningRate*state.biasGradient;
    for(let index=0;index<coefficients.length;index++)coefficients[index]-=learningRate*state.gradient[index];
    iterations=epoch+1;
  }
  const finalState=await evaluate();
  await verifyPartitionSnapshot();
  return {
    ids:[...featureIds],coefficients,intercept,medians,
    converged:finite(finalState.gradientNorm)&&finalState.gradientNorm<=gradientTolerance,
    iterations,
    gradientNorm:finite(finalState.gradientNorm)?finalState.gradientNorm:null,
    objective:finite(finalState.objective)?finalState.objective:null,
    count:rowCount,
    partition,
  };
}
