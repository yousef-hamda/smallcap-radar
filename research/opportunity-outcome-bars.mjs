import crypto from 'node:crypto';
import {constants as fsConstants} from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {canonicalEvidenceJson,sourceEvidenceRecordSha256} from './source-evidence-bundle.mjs';

export const OPPORTUNITY_OUTCOME_BARS_SCHEMA = 'opportunity-outcome-bars-v1';
export const OPPORTUNITY_OUTCOME_BARS_ARTIFACT_ID = 'opportunity-outcome-bars';
export const OPPORTUNITY_OUTCOME_BARS_RELATIVE_SUFFIX = '.outcome-bars.jsonl';
export const OPPORTUNITY_OUTCOME_BARS_MAX_BYTES = 8 * 1024 * 1024 * 1024;
export const OPPORTUNITY_OUTCOME_BAR_MAX_RECORD_BYTES = 1024 * 1024;

const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');

export function opportunityOutcomeBarsRecordId(securityId, asOf) {
  if (typeof securityId !== 'string' || !securityId.trim() || typeof asOf !== 'string' || !asOf.trim()) {
    throw new TypeError('outcome-bar record identity requires a permanent security ID and asOf');
  }
  return `outcome-bars-${sha256(`${securityId}\0${asOf}`)}`;
}

export function createOpportunityOutcomeBarsRecord({securityId,issuerId,asOf,entryAt,exitAt,source,bars,benchmarkObservations=bars,benchmarkSource=source,benchmarkEntryAt=entryAt,benchmarkExitAt=exitAt,benchmarkCurrency='USD',benchmarkShareBasis='entry-share-equivalent'}) {
  if (!Array.isArray(bars) || !bars.length) throw new TypeError('outcome-bar record requires a non-empty ordered bar array');
  if (!Array.isArray(benchmarkObservations)||!benchmarkObservations.length||typeof benchmarkSource!=='string'||!benchmarkSource.trim()) throw new TypeError('outcome-bar record requires the exact benchmark observations and source');
  const recordId = opportunityOutcomeBarsRecordId(securityId,asOf);
  const barsSha256 = sha256(canonicalEvidenceJson(bars));
  const benchmarkObservationsSha256=sha256(canonicalEvidenceJson(benchmarkObservations));
  const normalizeDate=value=>Number.isFinite(Date.parse(value))?new Date(Date.parse(value)).toISOString():value;
  const benchmarkReference={artifactId:OPPORTUNITY_OUTCOME_BARS_ARTIFACT_ID,recordId,source:benchmarkSource,securityId,issuerId,asOf,entryAt:normalizeDate(benchmarkEntryAt),exitAt:normalizeDate(benchmarkExitAt),currency:benchmarkCurrency,shareBasis:benchmarkShareBasis,observationsSha256:benchmarkObservationsSha256};
  const reference = {artifactId:OPPORTUNITY_OUTCOME_BARS_ARTIFACT_ID,recordId,source,securityId,issuerId,asOf,entryAt,exitAt,barsSha256,benchmarkReference};
  const content = {
    recordId,
    role: 'outcome_price_bars',
    source,
    fields: {
      securityId, issuerId, asOf, entryAt, exitAt,
      reference,
      bars,
      barsSha256,
      benchmarkObservations,
      benchmarkObservationsSha256,
      benchmarkReference,
    },
  };
  const recordSha256 = sourceEvidenceRecordSha256(content);
  return {
    record: {...content,recordSha256},
    reference: {...reference,recordSha256},
  };
}

export function serializeOpportunityOutcomeBarsRecord(record) {
  return canonicalEvidenceJson(record);
}

const validSha256 = value => typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value);
const same = (left,right) => canonicalEvidenceJson(left) === canonicalEvidenceJson(right);
const rowOrderError = (previous,current,index) => {
  if (!previous) return null;
  const priorDate=Date.parse(previous.asOf),currentDate=Date.parse(current?.asOf);
  const priorId=String(previous.securityMaster?.securityId),currentId=String(current?.securityMaster?.securityId);
  let order=priorDate-currentDate;
  if(!Number.isFinite(priorDate)||!Number.isFinite(currentDate))order=1;
  else if(!order)order=priorId<currentId?-1:priorId>currentId?1:0;
  return order>=0?`compact panel rows are not in unique deterministic asOf/securityId order at row ${index}`:null;
};

async function validateStreamRows(streamRows,expectedRowCount) {
  if(typeof streamRows!=='function'||!Number.isSafeInteger(expectedRowCount)||expectedRowCount<0)
    throw new Error('replayable compact-row stream and non-negative expectedRowCount are required');
  let source=await streamRows();
  if(!source||typeof source[Symbol.asyncIterator]!=='function'&&typeof source[Symbol.iterator]!=='function')
    throw new Error('compact-row stream factory must return an iterable');
  let previous,count=0;
  for await(const row of source){
    if(count>=expectedRowCount)throw new Error(`compact-row stream contains extra rows beyond expectedRowCount ${expectedRowCount}`);
    const orderError=rowOrderError(previous,row,count);
    if(orderError)throw new Error(orderError);
    previous=row;count++;
  }
  if(count!==expectedRowCount)throw new Error(`compact-row stream produced ${count} rows; expected ${expectedRowCount}`);
}

async function safeOpenSidecar(rootPath, relativePath, expectedBytes) {
  if (typeof relativePath !== 'string' || !relativePath || relativePath.includes('\0') || relativePath.includes('\\')
    || relativePath.startsWith('/') || /^[a-z][a-z0-9+.-]*:/i.test(relativePath)
    || relativePath.split('/').some(part=>!part||part==='.'||part==='..')) throw new Error('outcome-bar sidecar path is unsafe');
  const absoluteRoot = path.resolve(rootPath);
  const rootStat = await fs.lstat(absoluteRoot);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error('outcome-bar sidecar root must be a real directory');
  const root = await fs.realpath(absoluteRoot);
  const filePath = path.resolve(root,...relativePath.split('/'));
  const rel = path.relative(root,filePath);
  if (!rel || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw new Error('outcome-bar sidecar escapes its root');
  let parent = root;
  for (const part of relativePath.split('/').slice(0,-1)) {
    parent = path.join(parent,part);
    const stat = await fs.lstat(parent);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('outcome-bar sidecar parent path is unsafe');
  }
  const before = await fs.lstat(filePath);
  if (before.isSymbolicLink() || !before.isFile()) throw new Error('outcome-bar sidecar must be a regular file');
  if ((before.mode & 0o077) !== 0) throw new Error('outcome-bar sidecar must be private (expected mode 0600)');
  if (before.size > OPPORTUNITY_OUTCOME_BARS_MAX_BYTES) throw new Error('outcome-bar sidecar exceeds the bounded 8-GiB artifact limit');
  if (before.size !== expectedBytes) throw new Error('outcome-bar sidecar byte size does not match its manifest');
  const handle = await fs.open(filePath,fsConstants.O_RDONLY|(fsConstants.O_NOFOLLOW??0));
  const opened = await handle.stat();
  if (!opened.isFile()||opened.size!==before.size||opened.dev!==before.dev||opened.ino!==before.ino||(opened.mode&0o077)!==0) {
    await handle.close();
    throw new Error('outcome-bar sidecar changed while opening');
  }
  await fs.realpath(filePath).then(resolved=>{
    if(resolved!==filePath)throw new Error('outcome-bar sidecar path changed while opening');
  }).catch(async error=>{await handle.close();throw error;});
  const pathStat=await fs.stat(filePath);
  if(pathStat.dev!==opened.dev||pathStat.ino!==opened.ino){await handle.close();throw new Error('outcome-bar sidecar inode changed while opening');}
  return {handle,filePath,root,opened};
}

/**
 * Stream and authenticate the sidecar while joining records to rows. Callers may pass the
 * legacy `rows` array, or a replayable `streamRows()` factory plus `expectedRowCount`.
 * Stream factories are traversed once for strict order/count validation and again in lockstep;
 * the factory must return a fresh deterministic iterable each time.
 */
export async function verifyOpportunityOutcomeBarsSidecar({rows,streamRows,expectedRowCount,rootPath,artifact,onRecord=()=>[]}={}) {
  const result = {status:'INVALID',integrity:'NOT_VERIFIED',verifiedRecords:0,errors:[],bytes:0,sha256:null};
  const fail = message => result.errors.push(message);
  const arrayMode=Array.isArray(rows);
  if(!arrayMode){
    if(!Number.isSafeInteger(expectedRowCount)||expectedRowCount<0||artifact?.recordCount!==expectedRowCount||expectedRowCount>artifact.bytes)
      return {...result,errors:['outcome-bar sidecar manifest metadata is missing, unsupported, or outside its locked limits']};
    try{await validateStreamRows(streamRows,expectedRowCount);}
    catch(error){return {...result,errors:[error instanceof Error?error.message:String(error)]};}
  }else expectedRowCount=rows.length;
  if (artifact?.schemaVersion!==OPPORTUNITY_OUTCOME_BARS_SCHEMA
    || artifact?.artifactId!==OPPORTUNITY_OUTCOME_BARS_ARTIFACT_ID
    || !Number.isSafeInteger(artifact?.bytes)||artifact.bytes<0||artifact.bytes>OPPORTUNITY_OUTCOME_BARS_MAX_BYTES
    || !Number.isSafeInteger(artifact?.recordCount)||artifact.recordCount!==expectedRowCount
    || !validSha256(artifact?.sha256)) {
    return {...result,errors:['outcome-bar sidecar manifest metadata is missing, unsupported, or outside its locked limits']};
  }
  if(arrayMode) for (let index=1;index<rows.length;index++) {
    const orderError=rowOrderError(rows[index-1],rows[index],index);
    if(orderError){fail(orderError);return result;}
  }
  let rowIterator=null;
  if(!arrayMode){
    try{
      const source=await streamRows();
      if(!source||typeof source[Symbol.asyncIterator]!=='function'&&typeof source[Symbol.iterator]!=='function')throw new Error('compact-row stream factory must return an iterable');
      rowIterator=source[Symbol.asyncIterator]?.()??source[Symbol.iterator]();
    }catch(error){return {...result,errors:[error instanceof Error?error.message:String(error)]};}
  }
  let opened;
  try { opened=await safeOpenSidecar(rootPath,artifact.path,artifact.bytes); }
  catch(error) { if(!arrayMode&&typeof rowIterator?.return==='function')await Promise.resolve(rowIterator.return()).catch(()=>{});return {...result,errors:[error instanceof Error?error.message:String(error)]}; }
  const digest=crypto.createHash('sha256');
  const decoder=new TextDecoder('utf-8',{fatal:true});
  let joinedPrevious=null;
  const getRow=async index=>{
    if(arrayMode)return rows[index];
    const next=await rowIterator.next();
    if(next.done)return undefined;
    const orderError=rowOrderError(joinedPrevious,next.value,index);
    if(orderError)throw new Error(orderError);
    joinedPrevious=next.value;
    return next.value;
  };
  let lineParts=[],lineBytes=0,recordIndex=0,failed=false;
  const consumeLine=async lineBuffer=>{
    let text,record;
    try { text=decoder.decode(lineBuffer); record=JSON.parse(text); }
    catch(error) { fail(`outcome-bar sidecar line ${recordIndex+1} is not valid UTF-8 JSON: ${error instanceof Error?error.message:String(error)}`); failed=true; return; }
    if (canonicalEvidenceJson(record)!==text) { fail(`outcome-bar sidecar line ${recordIndex+1} is not canonical JSON`);failed=true;return; }
    let row;
    try{row=await getRow(recordIndex);}catch(error){fail(error instanceof Error?error.message:String(error));failed=true;return;}
    if (!row) { fail('outcome-bar sidecar contains orphan records beyond the compact panel');failed=true;return; }
    const ref=row.outcome?.sourcePriceBarsRef;
    const {recordSha256:referenceRecordSha256,...referenceFields}=ref??{};
    const expectedId=opportunityOutcomeBarsRecordId(row.securityMaster?.securityId,row.asOf);
    if (!record||record.role!=='outcome_price_bars'||record.recordId!==expectedId
      ||record.recordId!==ref?.recordId||record.source!==row.outcome?.source
      ||record.recordSha256!==referenceRecordSha256||record.fields?.reference?.recordId!==record.recordId
      ||!same(record.fields.reference,referenceFields)
      ||record.fields.securityId!==row.securityMaster?.securityId
      ||record.fields.issuerId!==row.securityMaster?.issuerId||record.fields.issuerId!==row.firmId
      ||record.fields.asOf!==row.asOf||record.fields.entryAt!==row.outcome?.entryAt
      ||record.fields.exitAt!==row.outcome?.exitAt||!Array.isArray(record.fields.bars)
      ||record.fields.barsSha256!==ref?.barsSha256
      ||sha256(Buffer.from(canonicalEvidenceJson(record.fields.bars)))!==record.fields.barsSha256
      ||!Array.isArray(record.fields.benchmarkObservations)||!record.fields.benchmarkObservations.length
      ||!same(record.fields.benchmarkReference,ref?.benchmarkReference)
      ||record.fields.benchmarkObservationsSha256!==ref?.benchmarkReference?.observationsSha256
      ||sha256(Buffer.from(canonicalEvidenceJson(record.fields.benchmarkObservations)))!==record.fields.benchmarkObservationsSha256
      ||record.fields.benchmarkReference?.source!==row.benchmark?.source
      ||Date.parse(record.fields.benchmarkReference?.entryAt)!==Date.parse(row.benchmark?.entryAt)
      ||Date.parse(record.fields.benchmarkReference?.exitAt)!==Date.parse(row.benchmark?.exitAt)
      ||record.fields.benchmarkReference?.currency!==row.benchmark?.currency
      ||record.fields.benchmarkReference?.shareBasis!=='entry-share-equivalent'
      ||!same(record.fields.benchmarkReference,row.benchmark?.sourceValuesRef)) {
      fail(`outcome-bar sidecar record ${recordIndex+1} does not bind its exact panel security, issuer, signal, entry, exit, reference, and bars`);failed=true;return;
    }
    const recordDigest=sourceEvidenceRecordSha256(record);
    if (!validSha256(record.recordSha256)||recordDigest!==record.recordSha256||recordDigest!==ref.recordSha256) {
      fail(`outcome-bar sidecar record hash mismatch at row ${recordIndex}`);failed=true;return;
    }
    let replayErrors;
    try{replayErrors=await onRecord(row,record.fields.bars,recordIndex,record.fields.benchmarkObservations);}
    catch(error){fail(`row ${recordIndex}: ${error instanceof Error?error.message:String(error)}`);failed=true;return;}
    if (Array.isArray(replayErrors)&&replayErrors.length) {
      for (const error of replayErrors) fail(`row ${recordIndex}: ${error}`);
      failed=true;
    }
    result.verifiedRecords+=1;
    recordIndex+=1;
  };
  const processBytes=async chunk=>{
    digest.update(chunk);result.bytes+=chunk.length;
    let start=0;
    for (let index=0;index<chunk.length;index++) if(chunk[index]===0x0a) {
      const piece=chunk.subarray(start,index);
      lineBytes+=piece.length;
      if(lineBytes>OPPORTUNITY_OUTCOME_BAR_MAX_RECORD_BYTES){fail(`outcome-bar sidecar record exceeds ${OPPORTUNITY_OUTCOME_BAR_MAX_RECORD_BYTES} bytes`);failed=true;return;}
      lineParts.push(Buffer.from(piece));
      const line=lineParts.length===1?lineParts[0]:Buffer.concat(lineParts,lineBytes);
      await consumeLine(line);
      lineParts=[];lineBytes=0;start=index+1;
      if(failed)return;
    }
    if(start<chunk.length){
      const piece=chunk.subarray(start);
      lineBytes+=piece.length;
      if(lineBytes>OPPORTUNITY_OUTCOME_BAR_MAX_RECORD_BYTES){fail(`outcome-bar sidecar record exceeds ${OPPORTUNITY_OUTCOME_BAR_MAX_RECORD_BYTES} bytes`);failed=true;return;}
      lineParts.push(Buffer.from(piece));
    }
  };
  try {
    const buffer=Buffer.alloc(64*1024);
    for(;;){
      const {bytesRead}=await opened.handle.read(buffer,0,buffer.length,null);
      if(!bytesRead)break;
      await processBytes(buffer.subarray(0,bytesRead));
      if(failed)break;
    }
    if(!failed&&(lineBytes!==0||lineParts.length)) fail('outcome-bar sidecar must end with a newline');
    const after=await opened.handle.stat();
    if(after.size!==result.bytes||after.dev!==opened.opened.dev||after.ino!==opened.opened.ino) fail('outcome-bar sidecar changed while streaming');
    const pathStat=await fs.stat(opened.filePath),resolvedPath=await fs.realpath(opened.filePath);
    if(resolvedPath!==opened.filePath||pathStat.dev!==opened.opened.dev||pathStat.ino!==opened.opened.ino)fail('outcome-bar sidecar path changed while streaming');
    result.sha256=digest.digest('hex');
    if(result.bytes!==artifact.bytes||result.sha256!==artifact.sha256.toLowerCase()) fail('outcome-bar sidecar bytes or whole-file SHA-256 do not match its manifest');
    if(!arrayMode&&!failed){const extra=await rowIterator.next();if(!extra.done)fail('compact-row stream contains extra rows during lockstep join');}
    if(recordIndex!==artifact.recordCount) fail('outcome-bar sidecar record count does not match its manifest and compact panel');
    if(result.verifiedRecords!==expectedRowCount) fail('outcome-bar sidecar is missing one or more compact-panel records');
    if(!result.errors.length){result.status='VERIFIED_INTEGRITY_ONLY';result.integrity='VERIFIED';}
  } catch(error) { fail(error instanceof Error?error.message:String(error)); }
  finally {
    if(!arrayMode&&typeof rowIterator?.return==='function')await Promise.resolve(rowIterator.return()).catch(()=>{});
    await opened.handle.close();
  }
  return result;
}
