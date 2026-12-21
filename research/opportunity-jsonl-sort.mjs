import crypto from 'node:crypto';
import {constants as fsConstants} from 'node:fs';
import fs from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import path from 'node:path';
import {createInterface} from 'node:readline';

export const OPPORTUNITY_SORTED_INPUT_BUDGET=Object.freeze({
  version:'opportunity-streamed-input-v1',
  maxSignals:25_000,
  maxRecordBytes:64*1024,
  maxTotalBytes:25_000*64*1024,
  sortRunBytes:8*1024*1024,
  mergeFanIn:32,
  basis:'Derived from 25,000 rows × 64-KiB measured-shape ceiling (1,638,400,000 input bytes); ingestion keeps at most an 8-MiB sort run plus bounded merge heads in memory. A 10k sizing probe is 560,289,606 bytes, with 56,034-byte largest record. This caps streamed bytes, not resident input buffers.',
});

const compare=(left,right)=>{
  const timeOrder=left.asOfEpoch-right.asOfEpoch;
  if(timeOrder)return timeOrder;
  if(left.securityId<right.securityId)return -1;
  if(left.securityId>right.securityId)return 1;
  return left.ordinal-right.ordinal;
};

async function writeLines(filePath,lines){
  const handle=await fs.open(filePath,'wx');
  try{for(const line of lines)await handle.writeFile(`${line}\n`);}finally{await handle.close();}
}

async function readSortedRun(filePath){
  const stream=createReadStream(filePath,{encoding:'utf8',highWaterMark:64*1024});
  const lines=createInterface({input:stream,crlfDelay:Infinity});
  return lines[Symbol.asyncIterator]();
}

async function mergeRuns(runPaths,outputPath,rawOutput=false){
  const iterators=await Promise.all(runPaths.map(readSortedRun));
  const heads=[];
  try{
    for(let index=0;index<iterators.length;index++){
      const next=await iterators[index].next();
      if(!next.done){const entry=JSON.parse(next.value);heads.push({run:index,entry});}
    }
    const handle=await fs.open(outputPath,'wx');
    try{
      while(heads.length){
        let best=0;
        for(let index=1;index<heads.length;index++)if(compare(heads[index].entry,heads[best].entry)<0)best=index;
        const [{run,entry}]=heads.splice(best,1);
        await handle.writeFile(rawOutput?`${entry.line}\n`:`${JSON.stringify(entry)}\n`);
        const next=await iterators[run].next();
        if(!next.done)heads.push({run,entry:JSON.parse(next.value)});
      }
    }finally{await handle.close();}
  }finally{for(const iterator of iterators)await iterator.return?.().catch?.(()=>{});}
}

/** Bounded external merge sort for JSONL signals, preserving each original JSON line. */
export async function sortOpportunityJsonlInput(inputPath,tempDirectory,limits=OPPORTUNITY_SORTED_INPUT_BUDGET){
  const {maxSignals,maxRecordBytes,maxTotalBytes,sortRunBytes,mergeFanIn}=limits;
  if(![maxSignals,maxRecordBytes,maxTotalBytes,sortRunBytes,mergeFanIn].every(value=>Number.isSafeInteger(value)&&value>0))throw new TypeError('sorted-input limits must be positive safe integers');
  const before=await fs.lstat(inputPath);
  if(before.isSymbolicLink()||!before.isFile())throw new Error('raw Opportunity input must be a regular file');
  if(before.size>maxTotalBytes)throw new Error(`RESOURCE_BLOCKED: raw Opportunity input exceeds ${maxTotalBytes} streamed-byte budget`);
  await fs.mkdir(tempDirectory,{recursive:true});
  const handle=await fs.open(inputPath,fsConstants.O_RDONLY|(fsConstants.O_NOFOLLOW??0));
  let runs=[],chunk=[],chunkBytes=0,recordCount=0,totalBytes=0,ordinal=0;
  const inputDigest=crypto.createHash('sha256'),decoder=new TextDecoder('utf-8',{fatal:true});
  const flush=async()=>{
    if(!chunk.length)return;
    chunk.sort(compare);
    const runPath=path.join(tempDirectory,`run-${runs.length}.jsonl`);
    await writeLines(runPath,chunk.map(entry=>JSON.stringify(entry)));
    runs.push(runPath);chunk=[];chunkBytes=0;
  };
  const consume=async bytes=>{
    if(bytes.length>maxRecordBytes)throw new Error(`RESOURCE_BLOCKED: raw Opportunity record exceeds ${maxRecordBytes} bytes`);
    if(!bytes.length)return;
    const line=decoder.decode(bytes);
    if(!line.trim())return;
    let signal;
    try{signal=JSON.parse(line);}catch(error){throw new Error(`raw Opportunity JSONL record ${ordinal+1} is invalid: ${error instanceof Error?error.message:String(error)}`);}
    const asOf=signal?.asOf,securityId=signal?.securityMaster?.securityId;
    if(typeof asOf!=='string'||!asOf.trim()||typeof securityId!=='string'||!securityId.trim())throw new Error(`raw Opportunity record ${ordinal+1} lacks asOf or permanent security ID for external sort`);
    const asOfEpoch=Date.parse(asOf);
    if(!Number.isFinite(asOfEpoch))throw new Error(`raw Opportunity record ${ordinal+1} has an invalid asOf timestamp for external sort`);
    if(recordCount>=maxSignals)throw new Error(`RESOURCE_BLOCKED: raw Opportunity input exceeds ${maxSignals} signals`);
    const entry={asOf,asOfEpoch,securityId,ordinal:ordinal++,line};
    if(chunk.length&&chunkBytes+bytes.length>sortRunBytes)await flush();
    chunk.push(entry);chunkBytes+=bytes.length;recordCount+=1;
  };
  try{
    const opened=await handle.stat();
    if(!opened.isFile()||opened.dev!==before.dev||opened.ino!==before.ino||opened.size!==before.size)throw new Error('raw Opportunity input changed while opening');
    const stream=handle.createReadStream({autoClose:false,highWaterMark:64*1024});
    let lineParts=[],lineBytes=0;
    for await(const chunkBytesBuffer of stream){
      totalBytes+=chunkBytesBuffer.length;
      if(totalBytes>maxTotalBytes)throw new Error(`RESOURCE_BLOCKED: raw Opportunity input grew beyond ${maxTotalBytes} streamed bytes`);
      inputDigest.update(chunkBytesBuffer);
      let start=0;
      for(let offset=0;offset<chunkBytesBuffer.length;offset++)if(chunkBytesBuffer[offset]===0x0a){
        const part=chunkBytesBuffer.subarray(start,offset);lineBytes+=part.length;
        if(lineBytes>maxRecordBytes)throw new Error(`RESOURCE_BLOCKED: raw Opportunity record exceeds ${maxRecordBytes} bytes`);
        lineParts.push(part);await consume(lineParts.length===1?lineParts[0]:Buffer.concat(lineParts,lineBytes));lineParts=[];lineBytes=0;start=offset+1;
      }
      const remainder=chunkBytesBuffer.subarray(start);
      lineBytes+=remainder.length;
      if(lineBytes>maxRecordBytes)throw new Error(`RESOURCE_BLOCKED: raw Opportunity record exceeds ${maxRecordBytes} bytes`);
      if(remainder.length)lineParts.push(remainder);
    }
    if(lineBytes)await consume(lineParts.length===1?lineParts[0]:Buffer.concat(lineParts,lineBytes));
    await flush();
    const after=await handle.stat();
    if(totalBytes!==before.size||after.size!==before.size||after.dev!==opened.dev||after.ino!==opened.ino)throw new Error('raw Opportunity input changed while streaming');
  }catch(error){await handle.close().catch(()=>{});throw error;}
  await handle.close();
  if(!runs.length){const empty=path.join(tempDirectory,'sorted-empty.jsonl');await fs.writeFile(empty,'',{flag:'wx'});return {path:empty,bytes:totalBytes,sha256:inputDigest.digest('hex'),recordCount:0,runCount:0};}
  let pass=0;
  while(runs.length>mergeFanIn){
    const nextRuns=[];
    for(let start=0;start<runs.length;start+=mergeFanIn){
      const group=runs.slice(start,start+mergeFanIn),output=path.join(tempDirectory,`merge-${pass}-${nextRuns.length}.jsonl`);
      await mergeRuns(group,output,false);nextRuns.push(output);
    }
    for(const old of runs)await fs.unlink(old).catch(()=>{});
    runs=nextRuns;pass+=1;
  }
  const sortedPath=path.join(tempDirectory,'sorted-input.jsonl');
  await mergeRuns(runs,sortedPath,true);
  for(const old of runs)await fs.unlink(old).catch(()=>{});
  return {path:sortedPath,bytes:totalBytes,sha256:inputDigest.digest('hex'),recordCount,runCount:Math.ceil(totalBytes/sortRunBytes)};
}
