import crypto from 'node:crypto';
import {constants as fsConstants} from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {canonicalEvidenceJson,sourceEvidenceRecordSha256} from './source-evidence-bundle.mjs';

export const OPPORTUNITY_ROW_TRACE_SCHEMA='opportunity-row-trace-v1';
export const OPPORTUNITY_ROW_TRACE_ARTIFACT_ID='opportunity-row-trace';
export const OPPORTUNITY_ROW_TRACE_SUFFIX='.row-trace.jsonl';
export const OPPORTUNITY_ROW_TRACE_MAX_BYTES=8*1024*1024*1024;
export const OPPORTUNITY_ROW_TRACE_MAX_RECORD_BYTES=4*1024*1024;
export const OPPORTUNITY_ROW_TRACE_MAX_RECORDS=25_000;

const sha256=value=>crypto.createHash('sha256').update(value).digest('hex');
const validHash=value=>typeof value==='string'&&/^[a-f0-9]{64}$/i.test(value);
const rowOrderError=(previous,current,index)=>{
  if(!previous)return null;
  const previousAt=Date.parse(previous.asOf),currentAt=Date.parse(current?.asOf),previousId=String(previous.securityMaster?.securityId),currentId=String(current?.securityMaster?.securityId);
  let order=previousAt-currentAt;
  if(!Number.isFinite(previousAt)||!Number.isFinite(currentAt))order=1;
  else if(!order)order=previousId<currentId?-1:previousId>currentId?1:0;
  return order>=0?`compact panel rows are not in unique deterministic asOf/securityId order at row ${index}`:null;
};
async function validateStreamRows(streamRows,expectedRowCount){
  if(typeof streamRows!=='function'||!Number.isSafeInteger(expectedRowCount)||expectedRowCount<0)throw new Error('replayable compact-row stream and non-negative expectedRowCount are required');
  const source=await streamRows();
  if(!source||typeof source[Symbol.asyncIterator]!=='function'&&typeof source[Symbol.iterator]!=='function')throw new Error('compact-row stream factory must return an iterable');
  let previous,count=0;
  for await(const row of source){
    if(count>=expectedRowCount)throw new Error(`compact-row stream contains extra rows beyond expectedRowCount ${expectedRowCount}`);
    const orderError=rowOrderError(previous,row,count);if(orderError)throw new Error(orderError);
    previous=row;count++;
  }
  if(count!==expectedRowCount)throw new Error(`compact-row stream produced ${count} rows; expected ${expectedRowCount}`);
}

export function opportunityRowTraceRecordId(securityId,asOf){
  if(typeof securityId!=='string'||!securityId.trim()||typeof asOf!=='string'||!asOf.trim())throw new TypeError('row-trace identity requires permanent security ID and asOf');
  return `row-trace-${sha256(`${securityId}\0${asOf}`)}`;
}

export function createOpportunityRowTraceRecord({securityId,issuerId,asOf,dataRights,factorAudit,sourceEvidenceBindings}){
  const recordId=opportunityRowTraceRecordId(securityId,asOf);
  const source='opportunity:row-trace-v1';
  const reference={artifactId:OPPORTUNITY_ROW_TRACE_ARTIFACT_ID,recordId,source,securityId,issuerId,asOf};
  const fields={securityId,issuerId,asOf,dataRights,factorAudit,sourceEvidenceBindings};
  const content={recordId,role:'opportunity_row_trace',source,fields};
  const recordSha256=sourceEvidenceRecordSha256(content);
  return {record:{...content,recordSha256},reference:{...reference,recordSha256}};
}

export function serializeOpportunityRowTraceRecord(record){return canonicalEvidenceJson(record);}

async function openRootedTrace(rootPath,relativePath,expectedBytes){
  if(typeof relativePath!=='string'||!relativePath||relativePath.includes('\0')||relativePath.includes('\\')||relativePath.startsWith('/')||/^[a-z][a-z0-9+.-]*:/i.test(relativePath)||relativePath.split('/').some(part=>!part||part==='.'||part==='..'))throw new Error('row-trace artifact path is unsafe');
  const absoluteRoot=path.resolve(rootPath),rootStat=await fs.lstat(absoluteRoot);
  if(rootStat.isSymbolicLink()||!rootStat.isDirectory())throw new Error('row-trace root must be a real directory');
  const root=await fs.realpath(absoluteRoot),filePath=path.resolve(root,...relativePath.split('/')),rel=path.relative(root,filePath);
  if(!rel||rel.startsWith(`..${path.sep}`)||path.isAbsolute(rel))throw new Error('row-trace artifact escapes its root');
  let parent=root;
  for(const part of relativePath.split('/').slice(0,-1)){
    parent=path.join(parent,part);const stat=await fs.lstat(parent);
    if(stat.isSymbolicLink()||!stat.isDirectory())throw new Error('row-trace artifact parent is unsafe');
  }
  const before=await fs.lstat(filePath);
  if(before.isSymbolicLink()||!before.isFile())throw new Error('row-trace artifact must be a regular file');
  if((before.mode&0o077)!==0)throw new Error('row-trace artifact must be private (expected mode 0600)');
  if(before.size!==expectedBytes||before.size>OPPORTUNITY_ROW_TRACE_MAX_BYTES)throw new Error('row-trace artifact byte size is mismatched or over budget');
  const handle=await fs.open(filePath,fsConstants.O_RDONLY|(fsConstants.O_NOFOLLOW??0));
  const opened=await handle.stat();
  if(!opened.isFile()||opened.dev!==before.dev||opened.ino!==before.ino||opened.size!==before.size||(opened.mode&0o077)!==0){await handle.close();throw new Error('row-trace artifact changed while opening');}
  return {handle,opened,filePath};
}

/**
 * Verify ordered trace records against legacy `rows` arrays or a replayable `streamRows()`
 * factory plus `expectedRowCount`. The factory must return a fresh deterministic iterable;
 * validation and lockstep joining use separate passes without retaining the row collection.
 */
export async function verifyOpportunityRowTraceSidecar({rows,streamRows,expectedRowCount,rootPath,artifact,onRecord=()=>[]}={}){
  const result={status:'INVALID',integrity:'NOT_VERIFIED',verifiedRecords:0,bytes:0,sha256:null,errors:[]};
  const fail=message=>result.errors.push(message);
  const arrayMode=Array.isArray(rows);
  if(!arrayMode){
    if(!Number.isSafeInteger(expectedRowCount)||expectedRowCount<0||artifact?.recordCount!==expectedRowCount||expectedRowCount>OPPORTUNITY_ROW_TRACE_MAX_RECORDS)
      return {...result,errors:['row-trace manifest metadata is missing, unsupported, mismatched, or outside locked limits']};
    try{await validateStreamRows(streamRows,expectedRowCount);}catch(error){return {...result,errors:[error instanceof Error?error.message:String(error)]};}
  }
  else expectedRowCount=rows.length;
  if(artifact?.schemaVersion!==OPPORTUNITY_ROW_TRACE_SCHEMA||artifact?.artifactId!==OPPORTUNITY_ROW_TRACE_ARTIFACT_ID
    ||!Number.isSafeInteger(artifact.bytes)||artifact.bytes<0||artifact.bytes>OPPORTUNITY_ROW_TRACE_MAX_BYTES
    ||!Number.isSafeInteger(artifact.recordCount)||artifact.recordCount!==expectedRowCount||artifact.recordCount>OPPORTUNITY_ROW_TRACE_MAX_RECORDS
    ||!validHash(artifact.sha256))return {...result,errors:['row-trace manifest metadata is missing, unsupported, mismatched, or outside locked limits']};
  if(arrayMode)for(let index=1;index<rows.length;index++){const orderError=rowOrderError(rows[index-1],rows[index],index);if(orderError)return {...result,errors:[orderError]};}
  let rowIterator=null;
  if(!arrayMode){try{const source=await streamRows();if(!source||typeof source[Symbol.asyncIterator]!=='function'&&typeof source[Symbol.iterator]!=='function')throw new Error('compact-row stream factory must return an iterable');rowIterator=source[Symbol.asyncIterator]?.()??source[Symbol.iterator]();}catch(error){return {...result,errors:[error instanceof Error?error.message:String(error)]};}}
  let opened;
  try{opened=await openRootedTrace(rootPath,artifact.path,artifact.bytes);}catch(error){if(!arrayMode&&typeof rowIterator?.return==='function')await Promise.resolve(rowIterator.return()).catch(()=>{});return {...result,errors:[error instanceof Error?error.message:String(error)]};}
  const digest=crypto.createHash('sha256'),decoder=new TextDecoder('utf-8',{fatal:true});
  let joinedPrevious=null;
  const getRow=async rowIndex=>{
    if(arrayMode)return rows[rowIndex];
    const next=await rowIterator.next();if(next.done)return undefined;
    const orderError=rowOrderError(joinedPrevious,next.value,rowIndex);if(orderError)throw new Error(orderError);
    joinedPrevious=next.value;return next.value;
  };
  let lineParts=[],lineBytes=0,index=0,failed=false;
  const consume=async lineBuffer=>{
    let text,record;
    try{text=decoder.decode(lineBuffer);record=JSON.parse(text);}catch(error){fail(`row-trace record ${index+1} is not valid UTF-8 JSON: ${error instanceof Error?error.message:String(error)}`);failed=true;return;}
    if(canonicalEvidenceJson(record)!==text){fail(`row-trace record ${index+1} is not canonical JSON`);failed=true;return;}
    let row;try{row=await getRow(index);}catch(error){fail(error instanceof Error?error.message:String(error));failed=true;return;}
    const ref=row?.traceRef,fields=record?.fields;
    const expectedId=opportunityRowTraceRecordId(row?.securityMaster?.securityId,row?.asOf);
    if(!row||!ref||record.role!=='opportunity_row_trace'||record.recordId!==expectedId||record.recordId!==ref.recordId
      ||record.source!==ref.source||record.recordSha256!==ref.recordSha256
      ||ref.artifactId!==OPPORTUNITY_ROW_TRACE_ARTIFACT_ID||ref.securityId!==row.securityMaster?.securityId
      ||ref.issuerId!==row.securityMaster?.issuerId||ref.asOf!==row.asOf
      ||fields?.securityId!==row.securityMaster?.securityId||fields?.issuerId!==row.securityMaster?.issuerId||fields?.issuerId!==row.firmId||fields?.asOf!==row.asOf
      ||!fields.dataRights||typeof fields.dataRights!=='object'||!fields.factorAudit||typeof fields.factorAudit!=='object'
      ||!Array.isArray(fields.sourceEvidenceBindings)){
      fail(`row-trace record ${index+1} does not bind its exact compact-panel identity and required trace fields`);failed=true;return;
    }
    const digestOfRecord=sourceEvidenceRecordSha256(record);
    if(!validHash(record.recordSha256)||digestOfRecord!==record.recordSha256||digestOfRecord!==ref.recordSha256){fail(`row-trace canonical record hash mismatch at row ${index}`);failed=true;return;}
    const replayErrors=await onRecord(row,fields,index);
    if(Array.isArray(replayErrors)&&replayErrors.length){for(const error of replayErrors)fail(`row ${index}: ${error}`);failed=true;return;}
    result.verifiedRecords+=1;index+=1;
  };
  try{
    const buffer=Buffer.allocUnsafe(64*1024);
    while(true){
      const {bytesRead}=await opened.handle.read(buffer,0,buffer.length,result.bytes);
      if(!bytesRead)break;
      result.bytes+=bytesRead;digest.update(buffer.subarray(0,bytesRead));
      let start=0;
      for(let offset=0;offset<bytesRead;offset++)if(buffer[offset]===0x0a){
        const piece=buffer.subarray(start,offset);lineBytes+=piece.length;
        if(lineBytes>OPPORTUNITY_ROW_TRACE_MAX_RECORD_BYTES){fail(`row-trace record exceeds ${OPPORTUNITY_ROW_TRACE_MAX_RECORD_BYTES} bytes`);failed=true;break;}
        lineParts.push(Buffer.from(piece));await consume(lineParts.length===1?lineParts[0]:Buffer.concat(lineParts,lineBytes));lineParts=[];lineBytes=0;start=offset+1;
        if(failed)break;
      }
      if(failed)break;
      const remainder=buffer.subarray(start,bytesRead);
      lineBytes+=remainder.length;
      if(lineBytes>OPPORTUNITY_ROW_TRACE_MAX_RECORD_BYTES){fail(`row-trace record exceeds ${OPPORTUNITY_ROW_TRACE_MAX_RECORD_BYTES} bytes`);failed=true;break;}
      if(remainder.length)lineParts.push(Buffer.from(remainder));
    }
    if(!failed&&lineBytes){fail('row-trace JSONL is truncated without a final newline');failed=true;}
    const after=await opened.handle.stat();
    if(after.size!==opened.opened.size||after.dev!==opened.opened.dev||after.ino!==opened.opened.ino||result.bytes!==artifact.bytes){fail('row-trace artifact changed or its byte count mismatches its manifest');failed=true;}
    result.sha256=digest.digest('hex');
    if(result.sha256!==artifact.sha256.toLowerCase()){fail('row-trace artifact bytes or SHA-256 do not match its manifest');failed=true;}
    if(!arrayMode&&!failed){const extra=await rowIterator.next();if(!extra.done){fail('compact-row stream contains extra rows during lockstep join');failed=true;}}
    if(index!==expectedRowCount||result.verifiedRecords!==artifact.recordCount){fail('row-trace record count does not exactly match compact panel rows');failed=true;}
    if(!failed){result.status='VERIFIED_INTEGRITY_ONLY';result.integrity='VERIFIED';}
  }catch(error){fail(error instanceof Error?error.message:String(error));}
  finally{
    if(!arrayMode&&typeof rowIterator?.return==='function')await Promise.resolve(rowIterator.return()).catch(()=>{});
    await opened.handle.close().catch(()=>{});
  }
  return result;
}
