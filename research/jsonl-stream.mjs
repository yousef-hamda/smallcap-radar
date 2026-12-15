import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {TextDecoder} from 'node:util';

function validateLimits({maxBytes,maxObservations}){
  if(!Number.isSafeInteger(maxBytes)||maxBytes<1||!Number.isSafeInteger(maxObservations)||maxObservations<1){
    throw new TypeError('JSONL stream limits must be positive safe integers');
  }
}

/** Scan exact file bytes and row count without retaining the input file. */
export async function preflightJsonlFile(inputPath,{maxBytes,maxObservations}={}){
  if(typeof inputPath!=='string'||!inputPath.trim())throw new TypeError('JSONL input path must be a non-empty string');
  validateLimits({maxBytes,maxObservations});
  const digest=createHash('sha256');
  let observedBytes=0,observedObservations=0,lineBytes=0,lastByte=-1;
  for await(const chunk of createReadStream(inputPath,{highWaterMark:64*1024})){
    const remaining=maxBytes-observedBytes;
    const accepted=chunk.subarray(0,Math.max(0,remaining));
    if(accepted.length){
      digest.update(accepted);observedBytes+=accepted.length;
      for(const byte of accepted){
        if(byte===0x0a){
          if(lineBytes-(lastByte===0x0d?1:0)>0&&observedObservations<=maxObservations)observedObservations++;
          lineBytes=0;lastByte=-1;
        }else{lineBytes++;lastByte=byte;}
      }
    }
    if(accepted.length!==chunk.length)return {status:'BLOCKED_BYTE_LIMIT',observedBytes:maxBytes+1,observedObservations:null,sha256:null};
  }
  if(lineBytes>0&&observedObservations<=maxObservations)observedObservations++;
  if(observedObservations>maxObservations)return {status:'BLOCKED_OBSERVATION_LIMIT',observedBytes,observedObservations,sha256:null};
  return {status:'ACCEPTED',observedBytes,observedObservations,sha256:digest.digest('hex')};
}

/** Parse a second streaming pass only after an accepted preflight. The second
 * pass must match the first pass exactly, preventing a mutable input file from
 * changing the rows after resource admission. */
export async function parseJsonlFileVerified(inputPath,preflight){
  if(typeof inputPath!=='string'||!inputPath.trim())throw new TypeError('JSONL input path must be a non-empty string');
  if(!preflight||preflight.status!=='ACCEPTED'||!Number.isSafeInteger(preflight.observedBytes)
    ||!Number.isSafeInteger(preflight.observedObservations)||typeof preflight.sha256!=='string'||!/^[a-f0-9]{64}$/i.test(preflight.sha256)){
    throw new TypeError('JSONL parser requires an accepted byte/count/hash preflight');
  }
  const decoder=new TextDecoder('utf-8',{fatal:true});
  const digest=createHash('sha256');
  const rows=[];
  let observedBytes=0,pending='';
  const parseLine=line=>{
    if(line.endsWith('\r'))line=line.slice(0,-1);
    if(line.length===0)return;
    rows.push(JSON.parse(line));
  };
  for await(const chunk of createReadStream(inputPath,{highWaterMark:64*1024})){
    observedBytes+=chunk.length;digest.update(chunk);
    pending+=decoder.decode(chunk,{stream:true});
    let newline;
    while((newline=pending.indexOf('\n'))!==-1){
      parseLine(pending.slice(0,newline));pending=pending.slice(newline+1);
    }
    if(observedBytes>preflight.observedBytes)throw new Error('JSONL input changed between preflight and parse; byte count increased');
  }
  pending+=decoder.decode();
  if(pending.length)parseLine(pending);
  const actualSha256=digest.digest('hex');
  if(observedBytes!==preflight.observedBytes||actualSha256!==preflight.sha256||rows.length!==preflight.observedObservations){
    throw new Error('JSONL input changed between preflight and parse; exact byte, row, or digest parity failed');
  }
  return rows;
}
