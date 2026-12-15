import {createHash} from 'node:crypto';

function strictTimestamp(value){
  if(typeof value!=='string'||!/^[0-9]{4}-[0-9]{2}-[0-9]{2}(?:T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?(?:Z|[+-][0-9]{2}:[0-9]{2}))?$/.test(value))return NaN;
  const day=Date.parse(`${value.slice(0,10)}T00:00:00Z`),instant=Date.parse(value);
  return Number.isFinite(day)&&new Date(day).toISOString().slice(0,10)===value.slice(0,10)?instant:NaN;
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

function monthKey(value){return new Date(value).toISOString().slice(0,7);}

/** Aggregate report scalars from an admitted replayable panel without retaining source rows. */
export async function summarizeOpportunityPanelReplay({store,expectedRowCount,splitPlan,batchRows=256}={}){
  if(!store||typeof store.replayRows!=='function'||typeof store.aggregateCounts!=='function')throw new TypeError('an admitted replayable panel store is required');
  if(!Number.isSafeInteger(expectedRowCount)||expectedRowCount<0)throw new TypeError('expectedRowCount must be a non-negative safe integer');
  if(!splitPlan||!splitPlan.splitReadiness||!splitPlan.cutoffs)throw new TypeError('a verified Opportunity split plan is required');
  const firms=new Set(),companies=new Set(),heldoutFirms=new Set(),dates=new Set();
  let index=0,validRows=0,utilityRows=0,costRows=0,securityMasterRows=0,delistedOutcomes=0;
  let testStartMonth=null,testSignalEndMonth=null,testEndMonth=null;
  const aggregate=store.aggregateCounts();
  if(aggregate.rows!==expectedRowCount)throw new Error(`report summary store has ${aggregate.rows} rows; expected ${expectedRowCount}`);
  for await(const entry of store.replayRows({batchRows})){
    if(entry.index!==index)throw new Error(`report summary replay expected row index ${index}; received ${entry.index}`);
    const row=entry.row;
    if(entry.status==='VALID'&&row?.safety?.tradable==='PASS'&&row?.safety?.conflict==='PASS'&&row?.safety?.criticalData==='PASS'){
      validRows+=1;
      companies.add(row.symbol);
      const firm=firmIdentity(row);firms.add(firm);
      if(firmBucket(firm)>=80)heldoutFirms.add(firm);
      const asOf=strictTimestamp(row.asOf);if(Number.isFinite(asOf))dates.add(asOf);
      if(Number.isFinite(row.outcome?.netUtility))utilityRows+=1;
      if(Number.isFinite(row.outcome?.costBps)&&row.outcome.costBps>=0&&Number.isFinite(row.outcome?.grossReturn))costRows+=1;
      if(row.securityMaster?.listedAtAsOf===true&&['listed','delisted','acquired','bankrupt'].includes(row.securityMaster?.statusAtOutcome))securityMasterRows+=1;
      if(row.securityMaster?.statusAtOutcome==='delisted'||row.securityMaster?.statusAtOutcome==='bankrupt')delistedOutcomes+=1;
    }
    index+=1;
  }
  if(index!==expectedRowCount)throw new Error(`report summary replay returned ${index} rows; expected ${expectedRowCount}`);
  const orderedDates=[...dates].sort((a,b)=>a-b),first=orderedDates[0],last=orderedDates.at(-1);
  const spanMonths=orderedDates.length?(new Date(last).getUTCFullYear()-new Date(first).getUTCFullYear())*12+new Date(last).getUTCMonth()-new Date(first).getUTCMonth():0;
  const activeMonths=new Set(orderedDates.map(monthKey)).size;
  const expectedMonths=orderedDates.length?Math.max(1,(new Date(last).getUTCFullYear()-new Date(first).getUTCFullYear())*12+new Date(last).getUTCMonth()-new Date(first).getUTCMonth()+1):0;
  const expectedTestRows=splitPlan.splitReadiness.test?.rows;
  const expectedTestDigest=splitPlan.partitionIndexDigests?.test;
  if(!Number.isSafeInteger(expectedTestRows)||expectedTestRows<0||typeof expectedTestDigest!=='string'||!/^[a-f\d]{64}$/i.test(expectedTestDigest)){
    throw new TypeError('verified test-partition count and membership digest are required for report summary replay');
  }
  const testDigest=createHash('sha256');
  let testIndexCount=0,lastTestIndex=-1;
  for await(const entry of store.replayRows({partition:'test',batchRows})){
    if(!Number.isSafeInteger(entry?.index)||entry.index<=lastTestIndex)throw new Error(`test report-summary replay returned a missing, duplicate, or unordered row index at ${entry?.index}`);
    if(entry.status!=='VALID')throw new Error(`test report-summary replay row ${entry.index} is not VALID`);
    lastTestIndex=entry.index;
    testDigest.update(`${entry.index}\n`);
    testIndexCount+=1;
    const row=entry.row,signalAt=strictTimestamp(row.asOf),outcomeAt=strictTimestamp(row.outcome?.observedAt);
    const benchmarkAt=row.benchmark?.availableAt==null?NaN:strictTimestamp(row.benchmark.availableAt);
    const observedAt=Number.isFinite(benchmarkAt)?Math.max(outcomeAt,benchmarkAt):outcomeAt;
    if(Number.isFinite(signalAt)){
      const signalMonth=monthKey(signalAt);
      if(testStartMonth===null||signalMonth<testStartMonth)testStartMonth=signalMonth;
      if(testSignalEndMonth===null||signalMonth>testSignalEndMonth)testSignalEndMonth=signalMonth;
    }
    const outcomeMonthAt=Number.isFinite(observedAt)?observedAt:outcomeAt;
    if(Number.isFinite(outcomeMonthAt)){
      const outcomeMonth=monthKey(outcomeMonthAt);
      if(testEndMonth===null||outcomeMonth>testEndMonth)testEndMonth=outcomeMonth;
    }
  }
  if(testIndexCount!==expectedTestRows)throw new Error(`test report-summary replay returned ${testIndexCount} rows; expected ${expectedTestRows}`);
  if(testDigest.digest('hex')!==expectedTestDigest)throw new Error('test report-summary replay membership differs from the verified split-plan digest');
  return {
    rawRows:aggregate.rows,validRows,companies:companies.size,firms:firms.size,holdoutFirms:heldoutFirms.size,
    train:splitPlan.splitReadiness.train.rows,validation:splitPlan.splitReadiness.validation.rows,
    test:splitPlan.splitReadiness.test.rows,firmTrain:splitPlan.splitReadiness.firmTrain.rows,
    firmValidation:splitPlan.splitReadiness.firmValidation.rows,firmHoldout:splitPlan.splitReadiness.firmTest.rows,
    activeMonths,expectedMonths,spanMonths,monthCoverage:expectedMonths?activeMonths/expectedMonths:0,
    utilityCoverage:validRows?utilityRows/validRows:0,executionCostCoverage:validRows?costRows/validRows:0,
    securityMasterCoverage:validRows?securityMasterRows/validRows:0,delistedOutcomes,
    testStartMonth,testSignalEndMonth,testEndMonth:testEndMonth??testSignalEndMonth,
  };
}
