import {createHash} from 'node:crypto';

const SAFETY_KEYS=Object.freeze(['tradable','conflict','criticalData']);
const ROW_STATUSES=new Set(['PENDING','VALID','INVALID','EXCLUDED','CENSORED']);
const DEFAULT_LIMITS=Object.freeze({maxObservations:1_000_000,maxUniqueSignalDates:5_000});

function strictTimestamp(value){
  if(typeof value!=='string'||!/^[0-9]{4}-[0-9]{2}-[0-9]{2}(?:T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?(?:Z|[+-][0-9]{2}:[0-9]{2}))?$/.test(value))return NaN;
  const date=Date.parse(`${value.slice(0,10)}T00:00:00Z`),instant=Date.parse(value);
  return Number.isFinite(date)&&new Date(date).toISOString().slice(0,10)===value.slice(0,10)?instant:NaN;
}

function firmIdentity(row){
  const value=row?.firmId??row?.firm??row?.cik??row?.companyId??row?.symbol;
  return value==null?'':String(value).trim();
}

function firmBucket(firmId){
  let value=2166136261;
  for(const character of `fixed-research-salt:${firmId}`){value^=character.charCodeAt(0);value=Math.imul(value,16777619);}
  return (value>>>0)%100;
}

function monthOrdinal(timestamp){
  const date=new Date(timestamp);
  return date.getUTCFullYear()*12+date.getUTCMonth();
}

function monthLabel(ordinal){
  const year=Math.floor(ordinal/12),month=ordinal%12+1;
  return `${year}-${String(month).padStart(2,'0')}`;
}

function orderedEntry(entry,expectedIndex,pass){
  if(!entry||typeof entry!=='object'||!Number.isSafeInteger(entry.index)||entry.index!==expectedIndex){
    throw new Error(`Opportunity split stream pass ${pass} expected ordered row index ${expectedIndex}`);
  }
  if(!entry.row||typeof entry.row!=='object'||Array.isArray(entry.row))throw new Error(`Opportunity split stream pass ${pass} row ${expectedIndex} must be an object`);
  if(!ROW_STATUSES.has(entry.status))throw new Error(`Opportunity split stream pass ${pass} row ${expectedIndex} has an unknown status`);
  if(entry.status==='PENDING')throw new Error(`Opportunity split stream pass ${pass} row ${expectedIndex} has no completed validation status`);
  return entry;
}

function verifyValidRow(row,index,featureIds){
  if(row.safety===null||typeof row.safety!=='object'||SAFETY_KEYS.some(key=>row.safety[key]!=='PASS'))throw new Error(`VALID row ${index} has a non-PASS or missing safety state`);
  const asOf=strictTimestamp(row.asOf);
  if(!Number.isFinite(asOf))throw new Error(`VALID row ${index} has an invalid asOf timestamp`);
  const firm=firmIdentity(row);
  if(!firm)throw new Error(`VALID row ${index} has no firm identity`);
  const label=row.outcome?.label;
  if(label!==0&&label!==1)throw new Error(`VALID row ${index} has a non-binary outcome label`);
  const outcomeAt=strictTimestamp(row.outcome?.observedAt);
  if(!Number.isFinite(outcomeAt)||outcomeAt<=asOf)throw new Error(`VALID row ${index} has an invalid outcome observedAt timestamp`);
  let observedAt=outcomeAt;
  if(row.benchmark?.availableAt!=null){
    const benchmarkAt=strictTimestamp(row.benchmark.availableAt);
    if(!Number.isFinite(benchmarkAt))throw new Error(`VALID row ${index} has an invalid benchmark availableAt timestamp`);
    observedAt=Math.max(observedAt,benchmarkAt);
  }
  for(const id of featureIds){
    const value=row.features?.[id];
    if(value!=null&&(typeof value!=='number'||!Number.isFinite(value)))throw new Error(`VALID row ${index} has a non-finite ${id} feature`);
  }
  return {asOf,observedAt,firm,label};
}

/** Classify one validated panel row with the planner's exact cutoff/purge/hash rules. */
export function classifyOpportunityPanelRow({row,status,index},featureIds,cutoffs){
  if(!row||typeof row!=='object'||Array.isArray(row))throw new TypeError('split assignment requires a row object');
  if(!Number.isSafeInteger(index)||index<0)throw new TypeError('split assignment index must be a non-negative safe integer');
  if(!Array.isArray(featureIds)||featureIds.length<1)throw new TypeError('split assignment featureIds are required');
  if(!cutoffs||typeof cutoffs!=='object')throw new TypeError('split assignment cutoffs are required');
  const firm=firmIdentity(row),isIssuerHoldout=Boolean(firm)&&firmBucket(firm)>=80;
  if(status!=='VALID')return {chronology:'INELIGIBLE',isIssuerHoldout};
  const projected=verifyValidRow(row,index,featureIds);
  const trainEnd=strictTimestamp(cutoffs.trainEnd),validationStart=cutoffs.validationStart==null?Infinity:strictTimestamp(cutoffs.validationStart);
  const validationEnd=strictTimestamp(cutoffs.validationEnd),testStart=cutoffs.testStart==null?Infinity:strictTimestamp(cutoffs.testStart);
  if(!Number.isFinite(trainEnd)||!Number.isFinite(validationEnd)
    ||!Number.isFinite(validationStart)&&validationStart!==Infinity
    ||!Number.isFinite(testStart)&&testStart!==Infinity)throw new TypeError('split assignment cutoffs are invalid');
  const chronology=projected.asOf<=trainEnd&&projected.observedAt<validationStart?'TRAIN'
    :projected.asOf>=validationStart&&projected.asOf<=validationEnd&&projected.observedAt<testStart?'VALIDATION'
      :projected.asOf>validationEnd?'TEST':'PURGED';
  return {chronology,isIssuerHoldout};
}

/** Build reference partition membership digests without retaining a row-to-index Map. */
export function digestOpportunityPanelPartitionRows({rows,rowErrors,statusAtIndex,featureIds,cutoffs,safetyKeys=['tradable','conflict','criticalData']}={}){
  if(!Array.isArray(rows)||!(typeof statusAtIndex==='function'||Array.isArray(rowErrors)&&rows.length===rowErrors.length))throw new TypeError('rows require an equal-length rowErrors array or statusAtIndex callback');
  if(!Array.isArray(safetyKeys)||safetyKeys.length<1||safetyKeys.some(key=>typeof key!=='string'||!key))throw new TypeError('safetyKeys must be a non-empty list of names');
  const names=['train','validation','test','firmTrain','firmValidation','firmTest'];
  const hashes=Object.fromEntries(names.map(name=>[name,createHash('sha256')]));
  for(let index=0;index<rows.length;index+=1){
    const row=rows[index];
    const status=statusAtIndex?statusAtIndex(index):rowErrors[index]?.length?'INVALID':safetyKeys.every(key=>row?.safety?.[key]==='PASS')?'VALID':'EXCLUDED';
    const assignment=classifyOpportunityPanelRow({row,status,index},featureIds,cutoffs);
    const membership=[];
    if(assignment.chronology==='TRAIN')membership.push('train');
    if(assignment.chronology==='VALIDATION')membership.push('validation');
    if(assignment.chronology==='TEST')membership.push('test');
    if(assignment.chronology==='TRAIN'&&!assignment.isIssuerHoldout)membership.push('firmTrain');
    if(assignment.chronology==='VALIDATION'&&!assignment.isIssuerHoldout)membership.push('firmValidation');
    if(assignment.chronology==='TEST'&&assignment.isIssuerHoldout)membership.push('firmTest');
    for(const name of membership)hashes[name].update(`${index}\n`);
  }
  return Object.fromEntries(names.map(name=>[name,hashes[name].digest('hex')]));
}

function emptyPartition(featureIds){
  return {
    rows:0,firms:new Set(),positive:0,negative:0,
    positiveFirms:new Set(),negativeFirms:new Set(),
    observedFeatures:Object.fromEntries(featureIds.map(id=>[id,0])),
  };
}

function coverageForMonths(months,{blockLengthMonths,minimumIndependentBlocks}){
  const ordered=[...months].sort((a,b)=>a-b),runs=[];
  for(const month of ordered){
    const run=runs.at(-1);
    if(!run||month!==run.at(-1)+1)runs.push([month]);else run.push(month);
  }
  const details=runs.map(run=>({startMonth:monthLabel(run[0]),endMonth:monthLabel(run.at(-1)),monthCount:run.length,completeBlocks:Math.floor(run.length/blockLengthMonths)}));
  const independentBlocks=details.reduce((sum,run)=>sum+run.completeBlocks,0);
  return {monthCount:ordered.length,runs:details,independentBlocks,blockLengthMonths,minimumIndependentBlocks,ready:independentBlocks>=minimumIndependentBlocks};
}

function updatePartition(partition,row,projected,featureIds){
  partition.rows+=1;
  partition.firms.add(projected.firm);
  if(projected.label===1){partition.positive+=1;partition.positiveFirms.add(projected.firm);}
  else{partition.negative+=1;partition.negativeFirms.add(projected.firm);}
  for(const id of featureIds)if(typeof row.features?.[id]==='number'&&Number.isFinite(row.features[id]))partition.observedFeatures[id]+=1;
}

async function visitStream(streamRows,expectedRowCount,pass,visitor,hash){
  const iterable=streamRows();
  if(!iterable||typeof iterable[Symbol.asyncIterator]!=='function'&&typeof iterable[Symbol.iterator]!=='function'){
    throw new TypeError('streamRows must return a fresh sync or async iterable');
  }
  let index=0;
  for await(const candidate of iterable){
    if(index>=expectedRowCount)throw new Error(`Opportunity split stream pass ${pass} contains extra rows`);
    const entry=orderedEntry(candidate,index,pass);
    hash.update(JSON.stringify({index:entry.index,status:entry.status,row:entry.row}));
    await visitor(entry,index);
    index+=1;
  }
  if(index!==expectedRowCount)throw new Error(`Opportunity split stream pass ${pass} returned ${index} rows; expected ${expectedRowCount}`);
}

/**
 * Compute the Opportunity learner's split and pre-fit diagnostics from a
 * replayable ordered row stream. Only distinct valid signal dates, unique
 * issuer keys, and distinct test months are retained; panel rows and split
 * arrays are never materialized.
 */
export async function planOpportunityPanelSplits({
  streamRows,
  expectedRowCount,
  featureIds,
  maxObservations=DEFAULT_LIMITS.maxObservations,
  maxUniqueSignalDates=DEFAULT_LIMITS.maxUniqueSignalDates,
  minimumLabelsPerSplit=20,
  minimumIssuersPerClassPerSplit=20,
  minimumFeatureCoveragePerPartition=.8,
  blockLengthMonths=6,
  minimumIndependentTestBlocks=8,
}={}){
  if(typeof streamRows!=='function')throw new TypeError('streamRows must be a replayable iterator factory');
  if(!Number.isSafeInteger(expectedRowCount)||expectedRowCount<0||expectedRowCount>maxObservations)throw new RangeError(`expectedRowCount must be from 0 to ${maxObservations}`);
  if(!Array.isArray(featureIds)||featureIds.length<1||featureIds.length>64||featureIds.some(id=>typeof id!=='string'||!id.trim())||new Set(featureIds).size!==featureIds.length)throw new TypeError('featureIds must be a non-empty list of unique feature names');
  if(!Number.isSafeInteger(maxObservations)||maxObservations<1||!Number.isSafeInteger(maxUniqueSignalDates)||maxUniqueSignalDates<1)throw new TypeError('stream limits must be positive safe integers');
  if(!Number.isSafeInteger(minimumLabelsPerSplit)||minimumLabelsPerSplit<1||!Number.isSafeInteger(minimumIssuersPerClassPerSplit)||minimumIssuersPerClassPerSplit<1)throw new TypeError('split minimums must be positive safe integers');
  if(!Number.isFinite(minimumFeatureCoveragePerPartition)||minimumFeatureCoveragePerPartition<0||minimumFeatureCoveragePerPartition>1)throw new TypeError('minimum feature coverage must be from 0 through 1');
  if(!Number.isSafeInteger(blockLengthMonths)||blockLengthMonths<1||!Number.isSafeInteger(minimumIndependentTestBlocks)||minimumIndependentTestBlocks<2)throw new TypeError('test block settings are invalid');

  const dateDigest=createHash('sha256'),dates=new Set(),companies=new Set();
  let validRows=0;
  await visitStream(streamRows,expectedRowCount,1,(entry,index)=>{
    if(entry.status!=='VALID')return;
    const projected=verifyValidRow(entry.row,index,featureIds);
    validRows+=1;
    dates.add(projected.asOf);
    companies.add(entry.row.symbol);
    if(dates.size>maxUniqueSignalDates)throw new Error(`Opportunity split has more than ${maxUniqueSignalDates} distinct valid signal dates`);
  },dateDigest);
  const firstPassHash=dateDigest.digest('hex');
  const orderedDates=[...dates].sort((a,b)=>a-b);
  const firstDate=orderedDates[0]??null,lastDate=orderedDates.at(-1)??null;
  const trainEnd=orderedDates[Math.max(0,Math.floor(orderedDates.length*.6)-1)]??0;
  const validationEnd=orderedDates[Math.max(0,Math.floor(orderedDates.length*.8)-1)]??0;
  const validationStart=orderedDates.find(date=>date>trainEnd)??Infinity;
  const testStart=orderedDates.find(date=>date>validationEnd)??Infinity;
  const partitionNames=['train','validation','test','firmTrain','firmValidation','firmTest'];
  const partitions=Object.fromEntries(partitionNames.map(name=>[name,emptyPartition(featureIds)]));
  const partitionDigests=Object.fromEntries(partitionNames.map(name=>[name,createHash('sha256')]));
  const firms=new Set(),testMonths=new Set(),firmTestMonths=new Set();
  const secondPassHash=createHash('sha256');
  const recordPartition=(name,row,projected,index)=>{
    updatePartition(partitions[name],row,projected,featureIds);
    partitionDigests[name].update(`${index}\n`);
  };
  await visitStream(streamRows,expectedRowCount,2,(entry,index)=>{
    if(entry.status!=='VALID')return;
    const row=entry.row,projected=verifyValidRow(row,index,featureIds);
    firms.add(projected.firm);
    const assignment=classifyOpportunityPanelRow(entry,featureIds,{
      trainEnd:orderedDates.length?new Date(trainEnd).toISOString():null,
      validationStart:Number.isFinite(validationStart)?new Date(validationStart).toISOString():null,
      validationEnd:orderedDates.length?new Date(validationEnd).toISOString():null,
      testStart:Number.isFinite(testStart)?new Date(testStart).toISOString():null,
    });
    const date=projected.asOf,isHoldout=assignment.isIssuerHoldout;
    const inTrain=assignment.chronology==='TRAIN';
    const inValidation=assignment.chronology==='VALIDATION';
    const inTest=assignment.chronology==='TEST';
    if(inTrain){recordPartition('train',row,projected,index);if(!isHoldout)recordPartition('firmTrain',row,projected,index);}
    if(inValidation){recordPartition('validation',row,projected,index);if(!isHoldout)recordPartition('firmValidation',row,projected,index);}
    if(inTest){
      recordPartition('test',row,projected,index);
      if(Number.isFinite(row.benchmark?.score))testMonths.add(monthOrdinal(date));
      if(isHoldout){
        recordPartition('firmTest',row,projected,index);
        if(Number.isFinite(row.benchmark?.score))firmTestMonths.add(monthOrdinal(date));
      }
    }
  },secondPassHash);
  const secondPassDigest=secondPassHash.digest('hex');
  if(firstPassHash!==secondPassDigest)throw new Error('Opportunity split row stream changed between validation and aggregation passes');
  const chronologicallyAssignedRows=partitions.train.rows+partitions.validation.rows+partitions.test.rows;
  const purgedRows=validRows-chronologicallyAssignedRows;

  const splitReadiness=Object.fromEntries(partitionNames.map(name=>{
    const part=partitions[name];
    return [name,{rows:part.rows,firms:part.firms.size,positive:part.positive,negative:part.negative,positiveFirms:part.positiveFirms.size,negativeFirms:part.negativeFirms.size}];
  }));
  const featureCoverageByPartition=Object.fromEntries(partitionNames.map(name=>{
    const part=partitions[name];
    return [name,Object.fromEntries(featureIds.map(id=>{
      const observedRows=part.observedFeatures[id];
      return [id,{rows:part.rows,observedRows,missingRows:part.rows-observedRows,coverage:part.rows?observedRows/part.rows:0}];
    }))];
  }));
  const featureCoverageBlockers=Object.entries(featureCoverageByPartition).flatMap(([name,features])=>{
    const insufficient=Object.entries(features).filter(([,counts])=>counts.coverage<minimumFeatureCoveragePerPartition);
    return insufficient.length?[`${name} partition feature coverage below ${(minimumFeatureCoveragePerPartition*100).toFixed(0)}%: ${insufficient.map(([id,counts])=>`${id} ${(counts.coverage*100).toFixed(1)}%`).join(', ')}`]:[];
  });
  const splitBlockers=[];
  for(const [name,counts] of Object.entries(splitReadiness)){
    if(counts.rows<minimumLabelsPerSplit*2)splitBlockers.push(`${name} partition has fewer than ${minimumLabelsPerSplit*2} rows`);
    if(counts.positive<minimumLabelsPerSplit||counts.negative<minimumLabelsPerSplit)splitBlockers.push(`${name} partition requires at least ${minimumLabelsPerSplit} positive and ${minimumLabelsPerSplit} negative outcomes`);
    if(counts.positiveFirms<minimumIssuersPerClassPerSplit||counts.negativeFirms<minimumIssuersPerClassPerSplit)splitBlockers.push(`${name} partition requires at least ${minimumIssuersPerClassPerSplit} distinct issuers in each outcome class`);
  }
  const testUncertainty={
    chronological:coverageForMonths(testMonths,{blockLengthMonths,minimumIndependentBlocks:minimumIndependentTestBlocks}),
    issuerHoldout:coverageForMonths(firmTestMonths,{blockLengthMonths,minimumIndependentBlocks:minimumIndependentTestBlocks}),
  };
  for(const [name,coverage] of Object.entries(testUncertainty))if(!coverage.ready){
    splitBlockers.push(`${name==='chronological'?'chronological test':'issuer-holdout test'} has ${coverage.independentBlocks} independent contiguous ${coverage.blockLengthMonths}-month blocks; ${coverage.minimumIndependentBlocks} are required before fitting or final-test access`);
  }
  const monthSpan=firstDate===null?0:(new Date(lastDate).getUTCFullYear()-new Date(firstDate).getUTCFullYear())*12+new Date(lastDate).getUTCMonth()-new Date(firstDate).getUTCMonth();
  const activeMonths=new Set(orderedDates.map(monthOrdinal)).size;
  const expectedMonths=orderedDates.length?Math.max(1,monthSpan+1):0;
  return {
    rowCount:expectedRowCount,
    validRows,
    purgedRows,
    distinctFirms:firms.size,
    distinctCompanies:companies.size,
    distinctSignalDates:orderedDates.length,
    activeMonths,
    expectedMonths,
    monthCoverage:expectedMonths?activeMonths/expectedMonths:0,
    firstSignalAt:firstDate===null?null:new Date(firstDate).toISOString(),
    lastSignalAt:lastDate===null?null:new Date(lastDate).toISOString(),
    monthSpan,
    cutoffs:{trainEnd:orderedDates.length?new Date(trainEnd).toISOString():null,validationStart:Number.isFinite(validationStart)?new Date(validationStart).toISOString():null,validationEnd:orderedDates.length?new Date(validationEnd).toISOString():null,testStart:Number.isFinite(testStart)?new Date(testStart).toISOString():null},
    splitReadiness,
    partitionIndexDigests:Object.fromEntries(partitionNames.map(name=>[name,partitionDigests[name].digest('hex')])),
    featureCoverageByPartition,
    featureCoverageBlockers,
    testUncertainty,
    splitBlockers,
    replayDigest:firstPassHash,
  };
}
