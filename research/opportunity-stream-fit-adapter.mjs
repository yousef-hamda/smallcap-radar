import {createHash} from 'node:crypto';
import {fitOpportunityStream} from './opportunity-stream-fit.mjs';

const FIT_PARTITIONS=new Set(['train','firmTrain']);
const finite=value=>typeof value==='number'&&Number.isFinite(value);

/**
 * Adapt a verified projected panel store to the bounded stream fitter. The
 * adapter independently pins ordered membership for every replay pass and
 * checks the store snapshot version, so a fit cannot silently switch rows.
 */
export async function fitOpportunityPanelPartition({
  store,
  featureIds,
  partition,
  expectedRowCount,
  expectedIndexSha256,
  expectedPartitionVersion,
  maximumIterations,
  l2Lambda,
  learningRate,
  gradientTolerance,
  batchRows=256,
}={}){
  if(!FIT_PARTITIONS.has(partition))throw new Error('panel fit adapter is restricted to train or firmTrain');
  if(!store||typeof store.replayProjectedRows!=='function'||typeof store.projectedUpperMedians!=='function')throw new TypeError('a projected Opportunity panel store is required');
  if(!Array.isArray(featureIds)||featureIds.length<1)throw new TypeError('featureIds are required');
  if(!Number.isSafeInteger(expectedRowCount)||expectedRowCount<0)throw new TypeError('expectedRowCount must be a non-negative safe integer');
  if(typeof expectedIndexSha256!=='string'||!/^[a-f0-9]{64}$/i.test(expectedIndexSha256))throw new TypeError('expectedIndexSha256 must be a SHA-256 digest');
  const snapshot=store.partitionMetadata;
  if(!snapshot||!Number.isSafeInteger(snapshot.version)||snapshot.version<1)throw new Error('panel partition snapshot is not published');
  const pinnedVersion=expectedPartitionVersion??snapshot.version;
  if(snapshot.version!==pinnedVersion)throw new Error('panel partition snapshot changed before fit');
  let cachedMedians=null;

  const fit=await fitOpportunityStream({
    featureIds,
    partition,
    expectedRowCount,
    expectedPartitionVersion:pinnedVersion,
    getPartitionVersion:()=>store.partitionMetadata?.version,
    maximumIterations,
    l2Lambda,
    learningRate,
    gradientTolerance,
    featureMedian:async(name,id)=>{
      if(name!==partition)throw new Error('panel fit adapter received an unexpected partition median request');
      cachedMedians??=store.projectedUpperMedians({partition:name});
      const value=cachedMedians[id];
      if(value!==null&&!finite(value))throw new Error(`stored upper median for ${id} is invalid`);
      return value;
    },
    replayRows:async function*(name){
      if(name!==partition)throw new Error('panel fit adapter received an unexpected partition replay request');
      let count=0,previous=-1;
      const digest=createHash('sha256');
      for await(const entry of store.replayProjectedRows({partition:name,batchRows})){
        if(!Number.isSafeInteger(entry.index)||entry.index<=previous)throw new Error(`${partition} partition replay indices are not strictly increasing`);
        previous=entry.index;count++;digest.update(`${entry.index}\n`);
        const features=Object.fromEntries(featureIds.map((id,index)=>[id,entry.features[index]??null]));
        yield {index:entry.index,row:{features,outcome:{label:entry.label}}};
      }
      if(count!==expectedRowCount)throw new Error(`${partition} partition replay yielded ${count} rows; expected ${expectedRowCount}`);
      if(digest.digest('hex')!==expectedIndexSha256.toLowerCase())throw new Error(`${partition} partition replay membership digest differs from the verified in-memory partition`);
    },
  });
  const model={...fit};
  delete model.partition;
  return model;
}

/** Fit one historical stability fold using inclusive signal/label cutoffs. */
export async function fitOpportunityPanelRollingFold({
  store,
  featureIds,
  asOfCutoffMs,
  observedAtCutoffMs,
  expectedRowCount,
  expectedIndexSha256,
  expectedPartitionVersion,
  maximumIterations,
  l2Lambda,
  learningRate,
  gradientTolerance,
  batchRows=256,
}={}){
  if(!store||typeof store.replayProjectedRows!=='function'||typeof store.projectedUpperMedians!=='function')throw new TypeError('a projected Opportunity panel store is required');
  if(!Number.isSafeInteger(asOfCutoffMs)||!Number.isSafeInteger(observedAtCutoffMs))throw new TypeError('rolling-fold cutoffs must be safe integer timestamps');
  if(!Number.isSafeInteger(expectedRowCount)||expectedRowCount<0||expectedRowCount>50_000)throw new TypeError('rolling-fold expectedRowCount must be from 0 to 50000');
  if(typeof expectedIndexSha256!=='string'||!/^[a-f0-9]{64}$/i.test(expectedIndexSha256))throw new TypeError('rolling-fold expectedIndexSha256 must be a SHA-256 digest');
  if(!Number.isSafeInteger(expectedPartitionVersion)||expectedPartitionVersion<1)throw new TypeError('rolling-fold partition snapshot version must be positive');
  if(store.partitionMetadata?.version!==expectedPartitionVersion)throw new Error('rolling-fold panel partition snapshot changed before fit');
  const fit=await fitOpportunityStream({
    featureIds,partition:'rollingFold',expectedRowCount,expectedPartitionVersion,
    getPartitionVersion:()=>store.partitionMetadata?.version,
    maximumIterations,l2Lambda,learningRate,gradientTolerance,
    featureMedian:async(name,id)=>{
      if(name!=='rollingFold')throw new Error('panel rolling-fold adapter received an unexpected median request');
      const medians=store.projectedUpperMedians({asOfCutoffMs,observedAtCutoffMs});
      const value=medians[id];
      if(value!==null&&!finite(value))throw new Error(`stored rolling-fold upper median for ${id} is invalid`);
      return value;
    },
    replayRows:async function*(name){
      if(name!=='rollingFold')throw new Error('panel rolling-fold adapter received an unexpected replay request');
      let count=0,previous=-1;const digest=createHash('sha256');
      for await(const entry of store.replayProjectedRows({asOfCutoffMs,observedAtCutoffMs,batchRows})){
        if(!Number.isSafeInteger(entry.index)||entry.index<=previous)throw new Error('rolling-fold replay indices are not strictly increasing');
        previous=entry.index;count++;digest.update(`${entry.index}\n`);
        const features=Object.fromEntries(featureIds.map((id,index)=>[id,entry.features[index]??null]));
        yield {index:entry.index,row:{features,outcome:{label:entry.label}}};
      }
      if(count!==expectedRowCount)throw new Error(`rolling-fold replay yielded ${count} rows; expected ${expectedRowCount}`);
      if(digest.digest('hex')!==expectedIndexSha256.toLowerCase())throw new Error('rolling-fold replay membership digest differs from the verified reference');
    },
  });
  const model={...fit};delete model.partition;delete model.count;
  return model;
}
