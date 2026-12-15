/**
 * Manual synthetic memory probe for the local builder representation.
 * Run with: node --expose-gc research/benchmark-opportunity-builder-memory.mjs [rows]
 * This is a diagnostic workload, not an acceptance test or training fixture.
 */
import os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {createOpportunityOutcomeBarsRecord,serializeOpportunityOutcomeBarsRecord,OPPORTUNITY_OUTCOME_BARS_MAX_BYTES,OPPORTUNITY_OUTCOME_BAR_MAX_RECORD_BYTES} from './opportunity-outcome-bars.mjs';
import {OPPORTUNITY_BUILDER_OUTPUT_BUDGET,writeJsonlArtifactWithinBudget} from './build-opportunity-training.mjs';

const rowCount=Number(process.argv[2]??1000);
if(!Number.isSafeInteger(rowCount)||rowCount<1||rowCount>OPPORTUNITY_BUILDER_OUTPUT_BUDGET.maxRows)throw new Error(`row count must be 1..${OPPORTUNITY_BUILDER_OUTPUT_BUDGET.maxRows}`);
const factors=['valuation','catalysts','financialStrength','earningsQuality','competitivePosition','downsideRisk','management','technicalTiming'];
const bars=Array.from({length:183},(_,index)=>({at:new Date(Date.UTC(2020,0,1+index)).toISOString().slice(0,10),close:10+index/100,dividend:0}));
const sessionBars=bars.filter(bar=>![0,6].includes(new Date(`${bar.at}T00:00:00Z`).getUTCDay()));
function rawSignal(index){
  const asOf=new Date(Date.UTC(2000+Math.floor(index/120),index%12,1)).toISOString().slice(0,10);
  const securityId=`SEC-${String(index%1000).padStart(4,'0')}-${Math.floor(index/1000)}`,issuerId=`CIK-${Math.floor(index/1.2)}`;
  const sources=Array.from({length:34},(_,source)=>({source:`synthetic-source-${source}`,license:'CC0-1.0',evidence:'Synthetic 10k sizing fixture',licenseEvidence:{url:'https://example.test/license',snapshotRef:`terms/${source}.txt`,snapshotSha256:'d'.repeat(64),capturedAt:'2019-01-01'},researchUse:true,machineLearningTraining:true,review:{status:'approved',reviewer:'fixture reviewer',reviewedAt:'2019-01-01',scope:'synthetic size measurement',evidence:'synthetic fixture'}}));
  const factors=Object.fromEntries(factorsList.map((factor,position)=>[factor,{score:position===1?0:5,sources:[{id:`${factor}-${index}`,availableAt:asOf,periodEnd:asOf}],proxy:true,calculation:{rubricId:`${factor}-v1`,inputs:Array.from({length:10},(_,input)=>({name:`input-${input}`,value:input,availableAt:asOf}))}}]));
  return {symbol:`S${index}`,issuerId,asOf,dataRights:{researchUse:true,license:'CC0-1.0',evidence:'synthetic',review:{status:'approved',reviewer:'fixture reviewer',reviewedAt:'2019-01-01',scope:'synthetic size measurement',evidence:'synthetic fixture'},sourceReviews:sources},
    securityMaster:{securityId,issuerId,listedAtAsOf:true,securityType:'us-common-equity',issuerMappingEvidence:{source:'synthetic identity',availableAt:asOf,recordSha256:'e'.repeat(64)},membershipEvidence:{recordSha256:'f'.repeat(64)}},factors,
    prices:{source:'synthetic market',entry:{at:sessionBars[0].at,price:10},bars:sessionBars,observedUntil:sessionBars.at(-1).at},
    benchmark:{source:'synthetic benchmark',availableAt:sessionBars.at(-1).at,sourceValues:{entryPrice:100,observations:sessionBars.map((bar,i)=>({at:bar.at,close:100+i/100,dividend:0})),costPolicy:{components:sources.slice(0,3)}}},
    sourceEvidenceBindings:sources.map((source,i)=>({role:`source-${i}`,artifactId:`artifact-${i}`,recordId:`record-${i}-${index}`,source:source.source,recordSha256:'a'.repeat(64),fieldBindings:Array.from({length:6},(_,field)=>({observationPath:`/path/${field}`,recordPath:`/fields/${field}`}))})),
  };
}
const factorsList=['valuation','catalysts','financialStrength','earningsQuality','competitivePosition','downsideRisk','management','technicalTiming'];
const samples=[];
function sample(stage,collect=true){
  if(collect&&global.gc)global.gc();
  const memory=process.memoryUsage();
  const row={stage,rssMiB:+(memory.rss/1048576).toFixed(1),heapUsedMiB:+(memory.heapUsed/1048576).toFixed(1)};
  samples.push(row);
  return row;
}
const rows=[],barRecords=[];
let peakStreamRss=0,serializedRecords=0;
for(let index=0;index<rowCount;index++){
  const asOf=new Date(Date.UTC(2000+Math.floor(index/120),index%12,1)).toISOString().slice(0,10);
  const securityId=`SEC-${String(index%1000).padStart(4,'0')}-${Math.floor(index/1000)}`;
  const issuerId=`CIK-${Math.floor(index/1.2)}`;
  const barsRecord=createOpportunityOutcomeBarsRecord({securityId,issuerId,asOf,entryAt:bars[0].at,exitAt:bars.at(-1).at,source:'synthetic:market',bars,benchmarkObservations:bars,benchmarkSource:'synthetic:benchmark',benchmarkEntryAt:bars[0].at,benchmarkExitAt:bars.at(-1).at,benchmarkCurrency:'USD',benchmarkShareBasis:'entry-share-equivalent'});
  rows.push({symbol:`S${index}`,firmId:issuerId,asOf,
    securityMaster:{securityId,issuerId,listedAtAsOf:true,membershipEvidence:{recordSha256:'a'.repeat(64)}},
    features:Object.fromEntries(factors.map(factor=>[factor,.5])),
    factorAudit:Object.fromEntries(factors.map(factor=>[factor,{score:5,inputs:Array.from({length:10},(_,input)=>({name:`input-${input}`,value:input,availableAt:asOf,recordSha256:'b'.repeat(64)}))}])),
    outcome:{entryAt:bars[0].at,exitAt:bars.at(-1).at,observedAt:bars.at(-1).at,source:'synthetic:market',sourcePriceBarsRef:barsRecord.reference},
    sourceEvidenceBindings:Array.from({length:34},(_,binding)=>({role:`role-${binding}`,artifactId:`artifact-${binding}`,recordId:`record-${binding}-${index}`,source:'synthetic',recordSha256:'c'.repeat(64),fieldBindings:Array.from({length:6},(_,field)=>({observationPath:`/path/${field}`,recordPath:`/fields/${field}`}))})),
  });
  barRecords.push(barsRecord.record);
}
sample('retained compact rows + 183-bar sidecar objects');
let panelText=rows.map(JSON.stringify).join('\n')+'\n';
sample('plus full panel JSONL string');
let sidecarText=barRecords.map(serializeOpportunityOutcomeBarsRecord).join('\n')+'\n';
const bufferedPanelBytes=Buffer.byteLength(panelText),bufferedSidecarBytes=Buffer.byteLength(sidecarText);
sample('plus full sidecar JSONL string');
panelText=null;sidecarText=null;
if(global.gc)global.gc();
sample('after dropping full JSONL strings');
const root=await fs.mkdtemp(path.join(tmpdir(),'opportunity-builder-memory-'));
try{
  const rawPath=path.join(root,'raw-10k-equivalent.jsonl'),rawHandle=await fs.open(rawPath,'wx');
  let rawBytes=0,maxRawRecordBytes=0;
  try{for(let index=0;index<10_000;index++){const line=Buffer.from(`${JSON.stringify(rawSignal(index))}\n`);rawBytes+=line.length;maxRawRecordBytes=Math.max(maxRawRecordBytes,line.length);await rawHandle.writeFile(line);}}finally{await rawHandle.close();}
  const panelPath=path.join(root,'panel.jsonl'),sidecarPath=path.join(root,'bars.jsonl');
  const panel=await writeJsonlArtifactWithinBudget(panelPath,rows,row=>{
    if(++serializedRecords%100===0)sample('streaming serialization peak sample',false);
    return JSON.stringify(row);
  });
  const sidecar=await writeJsonlArtifactWithinBudget(sidecarPath,barRecords,record=>{
    if(++serializedRecords%100===0)sample('streaming serialization peak sample',false);
    return serializeOpportunityOutcomeBarsRecord(record);
  },{
    maxBytes:OPPORTUNITY_OUTCOME_BARS_MAX_BYTES,maxRecords:OPPORTUNITY_BUILDER_OUTPUT_BUDGET.maxRows,maxRecordBytes:OPPORTUNITY_OUTCOME_BAR_MAX_RECORD_BYTES,
  });
  sample('after streamed panel + sidecar serialization');
  peakStreamRss=Math.max(...samples.filter(item=>item.stage==='streaming serialization peak sample').map(item=>item.rssMiB));
  serializedRecords=panel.recordCount+sidecar.recordCount;
  console.log(JSON.stringify({
    purpose:'synthetic representation probe only; no authenticity, rights, or training claims',
    runtime:{node:process.version,platform:process.platform,arch:process.arch,cpu:os.cpus()[0]?.model??'unknown',totalMemoryMiB:Math.round(os.totalmem()/1048576)},
    rowCount,rowsPerSignal:1,sourceBindingsPerRow:34,fieldRefsPerBinding:6,dailyBarsPerRow:183,
    raw10kEquivalent:{signals:10_000,bytes:rawBytes,averageBytesPerSignal:Math.round(rawBytes/10_000),largestRecordBytes:maxRawRecordBytes,buildsFromCurrentTestShape:false,note:'sizing template includes two market-bar arrays, 34 retained rights/source-like records, eight factor traces, and 34 bindings; not an eligibility or validity fixture'},
    lockedLimits:OPPORTUNITY_BUILDER_OUTPUT_BUDGET,
    buffered:{panelBytes:bufferedPanelBytes,sidecarBytes:bufferedSidecarBytes,totalBytes:bufferedPanelBytes+bufferedSidecarBytes},
    streamed:{panelBytes:panel.bytes,sidecarBytes:sidecar.bytes,totalBytes:panel.bytes+sidecar.bytes,records:serializedRecords,peakObservedRssMiB:peakStreamRss},
    samples,
  },null,2));
}finally{await fs.rm(root,{recursive:true,force:true});}
