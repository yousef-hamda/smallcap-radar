import {constants as fsConstants} from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {createInterface} from 'node:readline';

const DEFAULT_MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_ARTIFACT_BYTES = 256 * 1024 * 1024;
const DEFAULT_MAX_STREAMED_ARTIFACT_BYTES = 8 * 1024 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_ARTIFACT_BYTES = 12 * 1024 * 1024 * 1024;
const DEFAULT_MAX_INDEXED_RECORDS = 500_000;
const MAX_EVIDENCE_RECORD_BYTES = 1024 * 1024;
const MAX_EXTERNAL_JOIN_RECORD_BYTES=2*MAX_EVIDENCE_RECORD_BYTES;
const DEFAULT_EXTERNAL_JOIN_LIMITS=Object.freeze({
  maxRows:1_000_000,
  maxRecords:2_000_000,
  maxRecordBytes:MAX_EXTERNAL_JOIN_RECORD_BYTES,
  maxTempBytes:64*1024*1024*1024,
  sortRunBytes:8*1024*1024,
  mergeFanIn:32,
  maxErrors:1000,
});
const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const validSha256 = value => typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value);

/** Stable JSON representation for hashing JSON records; object key order is ignored. */
export function canonicalEvidenceJson(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('canonical evidence JSON cannot contain a non-finite number');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalEvidenceJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalEvidenceJson(value[key])}`).join(',')}}`;
  }
  throw new TypeError('canonical evidence JSON contains an unsupported value');
}

/** Hash a source record excluding its own recordSha256 field. */
export function sourceEvidenceRecordSha256(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) throw new TypeError('source record must be an object');
  const content = Object.fromEntries(Object.entries(record).filter(([key]) => key !== 'recordSha256'));
  return sha256(Buffer.from(canonicalEvidenceJson(content), 'utf8'));
}

function safeRelativePath(value) {
  if (!nonempty(value) || value.includes('\0') || value.includes('\\') || value.startsWith('/') || /^[a-z][a-z0-9+.-]*:/i.test(value)) return false;
  return value.split('/').every(part => part && part !== '.' && part !== '..');
}

async function establishRoot(rootPath) {
  const absolute = path.resolve(rootPath);
  const stat = await fs.lstat(absolute);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('evidence root must be a real directory, not a symlink');
  return fs.realpath(absolute);
}

async function assertSafeParents(root, relative) {
  let cursor = root;
  const segments = relative.split('/');
  for (const segment of segments.slice(0, -1)) {
    cursor = path.join(cursor, segment);
    const stat = await fs.lstat(cursor);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`evidence path has a symlink or non-directory parent: ${relative}`);
  }
}

async function readRootedFile(root, relative, maxBytes) {
  if (!safeRelativePath(relative)) throw new Error(`unsafe evidence path: ${String(relative)}`);
  const filePath = path.resolve(root, ...relative.split('/'));
  const rel = path.relative(root, filePath);
  if (!rel || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw new Error(`evidence path escapes its root: ${relative}`);
  await assertSafeParents(root, relative);
  const before = await fs.lstat(filePath);
  if (before.isSymbolicLink() || !before.isFile()) throw new Error(`evidence path is not a regular file: ${relative}`);
  if (before.size > maxBytes) throw new Error(`evidence file exceeds ${maxBytes} bytes: ${relative}`);
  const handle = await fs.open(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.size > maxBytes || opened.dev !== before.dev || opened.ino !== before.ino) throw new Error(`evidence file changed while opening: ${relative}`);
    await assertSafeParents(root, relative);
    const resolved = await fs.realpath(filePath);
    const pathStat = await fs.stat(filePath);
    if (resolved !== filePath || pathStat.dev !== opened.dev || pathStat.ino !== opened.ino) throw new Error(`evidence path changed during verification: ${relative}`);
    const chunks = [];
    const buffer = Buffer.alloc(64 * 1024);
    let total = 0;
    for (;;) {
      const {bytesRead} = await handle.read(buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      total += bytesRead;
      if (total > maxBytes) throw new Error(`evidence file grew beyond ${maxBytes} bytes: ${relative}`);
      chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
    }
    const bytes = Buffer.concat(chunks, total);
    const after = await handle.stat();
    if (after.size !== total || after.dev !== opened.dev || after.ino !== opened.ino) throw new Error(`evidence file changed while reading: ${relative}`);
    return bytes;
  } finally {
    await handle.close();
  }
}

/** Hash and validate a canonical JSONL artifact one bounded record at a time. */
async function streamRootedJsonl(root,relative,maxBytes,onRecord) {
  if (!safeRelativePath(relative)) throw new Error(`unsafe evidence path: ${String(relative)}`);
  const filePath=path.resolve(root,...relative.split('/'));
  const rel=path.relative(root,filePath);
  if(!rel||rel.startsWith(`..${path.sep}`)||path.isAbsolute(rel))throw new Error(`evidence path escapes its root: ${relative}`);
  await assertSafeParents(root,relative);
  const before=await fs.lstat(filePath);
  if(before.isSymbolicLink()||!before.isFile())throw new Error(`evidence path is not a regular file: ${relative}`);
  if(before.size>maxBytes)throw new Error(`evidence file exceeds ${maxBytes} bytes: ${relative}`);
  const handle=await fs.open(filePath,fsConstants.O_RDONLY|(fsConstants.O_NOFOLLOW??0));
  try {
    const opened=await handle.stat();
    if(!opened.isFile()||opened.size>maxBytes||opened.dev!==before.dev||opened.ino!==before.ino)throw new Error(`evidence file changed while opening: ${relative}`);
    await assertSafeParents(root,relative);
    const resolved=await fs.realpath(filePath),pathStat=await fs.stat(filePath);
    if(resolved!==filePath||pathStat.dev!==opened.dev||pathStat.ino!==opened.ino)throw new Error(`evidence path changed during verification: ${relative}`);
    const digest=createHash('sha256'),decoder=new TextDecoder('utf-8',{fatal:true});
    let pending=[],pendingBytes=0,total=0,recordCount=0;
    const consume=async lineBytes=>{
      let line,record;
      try{line=decoder.decode(lineBytes);record=JSON.parse(line);}catch(error){throw new Error(`source artifact line ${recordCount+1} is invalid UTF-8 JSON: ${error instanceof Error?error.message:String(error)}`);}
      if(canonicalEvidenceJson(record)!==line)throw new Error(`source artifact line ${recordCount+1} must use canonical JSON encoding`);
      await onRecord(record,recordCount);
      recordCount+=1;
    };
    const buffer=Buffer.alloc(64*1024);
    for(;;){
      const {bytesRead}=await handle.read(buffer,0,buffer.length,null);
      if(!bytesRead)break;
      const chunk=buffer.subarray(0,bytesRead);
      digest.update(chunk);total+=bytesRead;
      if(total>maxBytes)throw new Error(`evidence file grew beyond ${maxBytes} bytes: ${relative}`);
      let start=0;
      for(let index=0;index<chunk.length;index++)if(chunk[index]===0x0a){
        const piece=chunk.subarray(start,index);
        pendingBytes+=piece.length;
        if(pendingBytes>MAX_EVIDENCE_RECORD_BYTES)throw new Error(`source artifact record exceeds ${MAX_EVIDENCE_RECORD_BYTES} bytes`);
        if(piece.length)pending.push(piece);
        await consume(pending.length===1?pending[0]:Buffer.concat(pending,pendingBytes));
        pending=[];pendingBytes=0;start=index+1;
      }
      if(start<chunk.length){
        const piece=chunk.subarray(start);pendingBytes+=piece.length;
        if(pendingBytes>MAX_EVIDENCE_RECORD_BYTES)throw new Error(`source artifact record exceeds ${MAX_EVIDENCE_RECORD_BYTES} bytes`);
        // This fragment survives the next read(), which reuses `buffer`.
        pending.push(Buffer.from(piece));
      }
    }
    if(pendingBytes||pending.length)throw new Error(`source artifact JSONL must end with a newline: ${relative}`);
    const after=await handle.stat();
    if(after.size!==total||after.dev!==opened.dev||after.ino!==opened.ino)throw new Error(`evidence file changed while reading: ${relative}`);
    return {bytes:total,sha256:digest.digest('hex'),recordCount};
  } finally { await handle.close(); }
}

async function writeExternalRun(filePath,entries,budget){
  const handle=await fs.open(filePath,'wx');
  try{for(const entry of entries){const line=`${JSON.stringify(entry)}\n`;budget.consume(Buffer.byteLength(line));await handle.writeFile(line);}}
  finally{await handle.close();}
}

async function readExternalIterator(filePath){
  const stream=createReadStream(filePath,{encoding:'utf8',highWaterMark:64*1024});
  const lines=createInterface({input:stream,crlfDelay:Infinity});
  const iterator=lines[Symbol.asyncIterator]();
  const close=async()=>{await iterator.return?.();stream.destroy();};
  return {next:async()=>iterator.next(),close};
}

async function mergeExternalRuns(runPaths,outputPath,budget){
  const iterators=await Promise.all(runPaths.map(readExternalIterator));
  const heads=[];
  try{
    for(let run=0;run<iterators.length;run++){
      const next=await iterators[run].next();
      if(!next.done)heads.push({run,entry:JSON.parse(next.value)});
    }
    const handle=await fs.open(outputPath,'wx');
    try{
      while(heads.length){
        let best=0;
        for(let index=1;index<heads.length;index++){
          const left=heads[index].entry,right=heads[best].entry;
          if(left.key<right.key||(left.key===right.key&&left.ordinal<right.ordinal))best=index;
        }
        const [{run,entry}]=heads.splice(best,1);
        const line=`${JSON.stringify(entry)}\n`;
        budget.consume(Buffer.byteLength(line));
        await handle.writeFile(line);
        const next=await iterators[run].next();
        if(!next.done)heads.push({run,entry:JSON.parse(next.value)});
      }
    }finally{await handle.close();}
  }finally{await Promise.all(iterators.map(iterator=>iterator.close().catch(()=>{})));}
}

/** Bounded stable external sort for private JSONL join records. */
async function sortExternalJsonl(inputPath,tempDirectory,prefix,keyOf,limits,budget){
  const runBytes=limits.sortRunBytes,fanIn=limits.mergeFanIn,maxRecordBytes=limits.maxRecordBytes,maxRecords=limits.maxRecords;
  const stream=createReadStream(inputPath,{encoding:'utf8',highWaterMark:64*1024});
  const lines=createInterface({input:stream,crlfDelay:Infinity});
  let runs=[],chunk=[],chunkBytes=0,ordinal=0;
  const flush=async()=>{
    if(!chunk.length)return;
    chunk.sort((left,right)=>left.key<right.key?-1:left.key>right.key?1:left.ordinal-right.ordinal);
    const target=path.join(tempDirectory,`${prefix}-run-${runs.length}.jsonl`);
    await writeExternalRun(target,chunk,budget);runs.push(target);chunk=[];chunkBytes=0;
  };
  try{
    for await(const line of lines){
      const bytes=Buffer.byteLength(line);
      if(bytes>maxRecordBytes)throw new Error(`RESOURCE_LIMIT: external evidence join record exceeds ${maxRecordBytes} bytes`);
      if(ordinal>=maxRecords)throw new Error(`RESOURCE_LIMIT: external evidence join exceeds ${maxRecords} records`);
      let value;
      try{value=JSON.parse(line);}catch(error){throw new Error(`external evidence join spool has invalid JSON: ${error instanceof Error?error.message:String(error)}`);}
      const key=keyOf(value);
      if(!nonempty(key))throw new Error('external evidence join key must be a non-empty string');
      const entry={key,ordinal:ordinal++,value};
      const entryBytes=Buffer.byteLength(JSON.stringify(entry))+1;
      if(chunk.length&&chunkBytes+entryBytes>runBytes)await flush();
      chunk.push(entry);chunkBytes+=entryBytes;
    }
    await flush();
  }finally{stream.destroy();}
  if(!runs.length){const empty=path.join(tempDirectory,`${prefix}-sorted-empty.jsonl`);await fs.writeFile(empty,'',{flag:'wx'});return {path:empty,count:0};}
  let pass=0;
  while(runs.length>fanIn){
    const nextRuns=[];
    for(let start=0;start<runs.length;start+=fanIn){
      const output=path.join(tempDirectory,`${prefix}-merge-${pass}-${nextRuns.length}.jsonl`);
      await mergeExternalRuns(runs.slice(start,start+fanIn),output,budget);nextRuns.push(output);
    }
    await Promise.all(runs.map(file=>fs.unlink(file).catch(()=>{})));
    runs=nextRuns;pass+=1;
  }
  const sorted=path.join(tempDirectory,`${prefix}-sorted.jsonl`);
  await mergeExternalRuns(runs,sorted,budget);
  await Promise.all(runs.map(file=>fs.unlink(file).catch(()=>{})));
  return {path:sorted,count:ordinal};
}

function createTempBudget(limit){
  let bytes=0;
  return {consume(amount){bytes+=amount;if(!Number.isSafeInteger(bytes)||bytes>limit)throw new Error(`RESOURCE_LIMIT: external evidence join temporary writes exceed ${limit} bytes`);},get bytes(){return bytes;}};
}

async function writeJoinValue(handle,value,budget,maxRecordBytes){
  const line=`${JSON.stringify(value)}\n`,bytes=Buffer.byteLength(line);
  if(bytes>maxRecordBytes)throw new Error(`RESOURCE_LIMIT: external evidence join record exceeds ${maxRecordBytes} bytes`);
  budget.consume(bytes);await handle.writeFile(line);
}

function externalJoinLimits(overrides={}){
  const limits={...DEFAULT_EXTERNAL_JOIN_LIMITS,...overrides};
  if(!Number.isSafeInteger(limits.maxRows)||limits.maxRows<1||limits.maxRows>10_000_000
    ||!Number.isSafeInteger(limits.maxRecords)||limits.maxRecords<1||limits.maxRecords>50_000_000
    ||!Number.isSafeInteger(limits.maxRecordBytes)||limits.maxRecordBytes<1024||limits.maxRecordBytes>MAX_EXTERNAL_JOIN_RECORD_BYTES
    ||!Number.isSafeInteger(limits.maxTempBytes)||limits.maxTempBytes<1024*1024||limits.maxTempBytes>256*1024*1024*1024
    ||!Number.isSafeInteger(limits.sortRunBytes)||limits.sortRunBytes<256||limits.sortRunBytes>64*1024*1024
    ||!Number.isSafeInteger(limits.mergeFanIn)||limits.mergeFanIn<2||limits.mergeFanIn>64
    ||!Number.isSafeInteger(limits.maxErrors)||limits.maxErrors<1||limits.maxErrors>10_000)throw new TypeError('external evidence join limits are invalid or exceed hard safety ceilings');
  return limits;
}

async function validateExternalObservation(observation,index,{requiredRoles,requiredFieldBindingsByRole,externallyVerifiedRoles,artifactIds,multiArtifact,queryHandle,budget,limits,markInvalid}){
  const bindings=observation?.sourceEvidenceBindings;
  if(!Array.isArray(bindings)){markInvalid(index,'observation.sourceEvidenceBindings must be an array');return;}
  for(const role of requiredRoleCounts(bindings,requiredRoles))markInvalid(index,`required evidence role is missing: ${role}`);
  const bindingIds=new Set();
  for(const [bindingIndex,binding] of bindings.entries()){
    if(!nonempty(binding?.role)||!nonempty(binding?.recordId)||!nonempty(binding?.source)
      ||!Array.isArray(binding?.fieldBindings)||binding.fieldBindings.length===0){
      markInvalid(index,`observation evidence binding ${bindingIndex+1} has an invalid schema`);continue;
    }
    const artifactId=binding.artifactId??(multiArtifact?null:'default');
    const bindingKey=`${artifactId}\0${binding.role}\0${binding.recordId}`;
    if(bindingIds.has(bindingKey)){markInvalid(index,`duplicate observation evidence binding: ${binding.role}/${binding.recordId}`);continue;}
    bindingIds.add(bindingKey);
    if(externallyVerifiedRoles.includes(binding.role))continue;
    if(!artifactId||!artifactIds.has(artifactId)){markInvalid(index,`unknown or missing source artifact ID for record ${binding.recordId}`);continue;}
    const requiredFields=requiredFieldBindingsByRole[binding.role]??[];
    const declaredPairs=new Set(binding.fieldBindings.map(field=>`${field?.observationPath}\0${field?.recordPath}`));
    let fieldMismatch=false;
    for(const field of requiredFields)if(!declaredPairs.has(`${field.observationPath}\0${field.recordPath}`)){
      markInvalid(index,`required observation-to-record field binding is missing for ${binding.role}: ${field.observationPath}`);fieldMismatch=true;
    }
    const seenPairs=new Set(),observedFields=[];
    for(const field of binding.fieldBindings){
      const observationPath=field?.observationPath,recordPath=field?.recordPath,pair=`${observationPath}\0${recordPath}`;
      if(seenPairs.has(pair)){markInvalid(index,`duplicate field binding for ${binding.recordId}`);fieldMismatch=true;continue;}
      seenPairs.add(pair);
      try{observedFields.push({observationPath,recordPath,value:readPointer(observation,observationPath)});}
      catch(error){markInvalid(index,`invalid field binding for ${binding.recordId}: ${error instanceof Error?error.message:String(error)}`);fieldMismatch=true;}
    }
    if(fieldMismatch)continue;
    budget.count+=1;
    if(budget.count>limits.maxRecords)throw new Error(`RESOURCE_LIMIT: external evidence join exceeds ${limits.maxRecords} binding records`);
    await writeJoinValue(queryHandle,{recordId:binding.recordId,artifactId,observationIndex:index,bindingIndex,binding,observedFields},budget.tempBudget,limits.maxRecordBytes);
  }
}

function compareExternalBinding(query,record){
  const binding=query.binding;
  if(binding.role!==record.role||binding.source!==record.source)return `source role or source name does not match record ${binding.recordId}`;
  if(!validSha256(binding.recordSha256)||binding.recordSha256.toLowerCase()!==record.recordSha256.toLowerCase())return `observation record hash does not match source record ${binding.recordId}`;
  for(const field of query.observedFields){
    try{
      const recordedValue=readPointer(record,field.recordPath);
      if(!sameJsonValue(field.value,recordedValue))return `observation value does not match source record ${binding.recordId} (${field.observationPath})`;
    }catch(error){return `invalid field binding for ${binding.recordId}: ${error instanceof Error?error.message:String(error)}`;}
  }
  return null;
}

async function verifyExternalJoin({root,artifacts,artifactIds,multiArtifact,result,streamObservations,requiredRoles,requiredFieldBindingsByRole,externallyVerifiedRoles,streamedArtifactIds,maxArtifactBytes,maxStreamedArtifactBytes,limits,tempRoot}){
  let tempDirectory;
  try{
    const tempParent=await establishRoot(tempRoot??os.tmpdir());
    tempDirectory=await fs.mkdtemp(path.join(tempParent,'source-evidence-join-'));
  }catch(error){result.status='INVALID';result.errors.push(`external evidence join temporary directory is unavailable or unsafe: ${error instanceof Error?error.message:String(error)}`);return result;}
  const tempBudget=createTempBudget(limits.maxTempBytes);
  const errors=[];let omittedErrors=0;
  const fail=message=>{if(errors.length<limits.maxErrors)errors.push(message);else omittedErrors+=1;};
  const markInvalid=(index,message)=>{validRows[index]=0;fail(`observation ${index}: ${message}`);};
  const expectedRows=result.observationCount;
  const validRows=new Uint8Array(expectedRows);validRows.fill(1);
  const queryPath=path.join(tempDirectory,'queries.jsonl');
  const sourcePath=path.join(tempDirectory,'source-records.jsonl');
  let queryHandle,sourceHandle;
  const bindingBudget={count:0,maxRecords:limits.maxRecords,tempBudget};
  try{
    queryHandle=await fs.open(queryPath,'wx');
    sourceHandle=await fs.open(sourcePath,'wx');
    let rowIndex=0;
    try{
      await streamObservations(async observation=>{
        if(rowIndex>=expectedRows)throw new Error('replayable observation stream exceeded its declared row count');
        await validateExternalObservation(observation,rowIndex,{requiredRoles,requiredFieldBindingsByRole,externallyVerifiedRoles,artifactIds,multiArtifact,queryHandle,budget:bindingBudget,limits,markInvalid});
        rowIndex+=1;
      });
    }catch(error){fail(`could not write external source-evidence queries: ${error instanceof Error?error.message:String(error)}`);}
    if(rowIndex!==expectedRows)fail(`observation stream produced ${rowIndex} rows while creating external evidence queries; expected ${expectedRows}`);
    await queryHandle.close();

    let sourceRecordCount=0;
    for(const artifact of artifacts){
      const artifactId=artifact.artifactId??'default';
      const artifactLimit=streamedArtifactIds.includes(artifactId)?maxStreamedArtifactBytes:maxArtifactBytes;
      try{
        const streamed=await streamRootedJsonl(root,artifact.path,artifactLimit,async(record,index)=>{
          if(!record||typeof record!=='object'||Array.isArray(record)||!nonempty(record.recordId)||!nonempty(record.role)||!nonempty(record.source)
            ||!record.fields||typeof record.fields!=='object'||Array.isArray(record.fields))throw new Error(`source artifact line ${index+1} has an invalid record schema (${artifactId})`);
          const recordDigest=sourceEvidenceRecordSha256(record);
          if(!validSha256(record.recordSha256)||recordDigest!==record.recordSha256.toLowerCase())throw new Error(`source record hash mismatch: ${record.recordId}`);
          sourceRecordCount+=1;
          if(sourceRecordCount>limits.maxRecords)throw new Error(`RESOURCE_LIMIT: external evidence join exceeds ${limits.maxRecords} source records`);
          await writeJoinValue(sourceHandle,{recordId:record.recordId,artifactId,record},tempBudget,limits.maxRecordBytes);
        });
        result.artifacts.push({artifactId,path:artifact.path,bytes:streamed.bytes,sha256:streamed.sha256,recordCount:streamed.recordCount});
        if(streamed.bytes!==artifact.bytes||streamed.sha256!==artifact.sha256.toLowerCase())fail(`source artifact bytes or SHA-256 do not match the trusted manifest: ${artifactId}`);
        if(streamed.recordCount!==artifact.recordCount)fail(`source artifact record count does not match its manifest: ${artifactId}`);
      }catch(error){fail(error instanceof Error?error.message:String(error));}
    }
    await sourceHandle.close();
    result.verifiedRecords=sourceRecordCount;
    if(result.artifacts.length===1)result.artifactSha256=result.artifacts[0].sha256;
    if(errors.length)throw new Error('trusted source artifacts failed streamed integrity checks');

    const sortLimits={...limits,maxRecords:limits.maxRecords,maxRecordBytes:limits.maxRecordBytes};
    const queries=await sortExternalJsonl(queryPath,tempDirectory,'query',value=>value.recordId,sortLimits,tempBudget);
    const sources=await sortExternalJsonl(sourcePath,tempDirectory,'source',value=>value.recordId,sortLimits,tempBudget);
    const queryIterator=await readExternalIterator(queries.path),sourceIterator=await readExternalIterator(sources.path);
    let queryNext=await queryIterator.next(),sourceNext=await sourceIterator.next(),previousSourceId=null;
    const advanceQuery=async()=>{queryNext=await queryIterator.next();};
    const advanceSource=async()=>{sourceNext=await sourceIterator.next();};
    try{
      while(!queryNext.done){
        const queryEntry=JSON.parse(queryNext.value),query=queryEntry.value;
        while(!sourceNext.done){
          const sourceEntry=JSON.parse(sourceNext.value),source=sourceEntry.value;
          if(previousSourceId===source.recordId){fail(`duplicate source record ID across evidence bundle: ${source.recordId}`);throw new Error('duplicate source record IDs invalidate external evidence join');}
          if(source.recordId>=query.recordId)break;
          previousSourceId=source.recordId;await advanceSource();
        }
        if(sourceNext.done){markInvalid(query.observationIndex,`source record is not present in the verified artifact bundle: ${query.recordId}`);await advanceQuery();continue;}
        let sourceEntry=JSON.parse(sourceNext.value),source=sourceEntry.value;
        if(source.recordId!==query.recordId){markInvalid(query.observationIndex,`source record is not present in the verified artifact bundle: ${query.recordId}`);await advanceQuery();continue;}
        if(previousSourceId===source.recordId){fail(`duplicate source record ID across evidence bundle: ${source.recordId}`);throw new Error('duplicate source record IDs invalidate external evidence join');}
        do{
          const currentEntry=JSON.parse(queryNext.value),current=currentEntry.value;
          if(current.artifactId!==source.artifactId){markInvalid(current.observationIndex,`source record ${current.recordId} is assigned to the wrong artifact`);}
          else{
            const mismatch=compareExternalBinding(current,source.record);
            if(mismatch)markInvalid(current.observationIndex,mismatch);
            else result.verifiedBindings+=1;
          }
          await advanceQuery();
          if(queryNext.done)break;
        }while(JSON.parse(queryNext.value).key===source.recordId);
        previousSourceId=source.recordId;
        await advanceSource();
      }
      while(!sourceNext.done){
        const sourceEntry=JSON.parse(sourceNext.value),source=sourceEntry.value;
        if(previousSourceId===source.recordId){fail(`duplicate source record ID across evidence bundle: ${source.recordId}`);throw new Error('duplicate source record IDs invalidate external evidence join');}
        previousSourceId=source.recordId;await advanceSource();
      }
    }finally{await Promise.all([queryIterator.close(),sourceIterator.close()]);}
    result.verifiedObservations=0;
    for(const isValid of validRows)if(isValid)result.verifiedObservations+=1;
    result.errors.push(...errors);
    if(omittedErrors)result.errors.push(`${omittedErrors} additional external evidence errors omitted after the ${limits.maxErrors}-error cap`);
    if(result.errors.length===0&&result.verifiedObservations===expectedRows){result.status='VERIFIED_INTEGRITY_ONLY';result.integrity='VERIFIED';}
    else result.status='INVALID';
    return result;
  }catch(error){
    try{await queryHandle?.close();}catch{}
    try{await sourceHandle?.close();}catch{}
    fail(error instanceof Error?error.message:String(error));
    result.errors.push(...errors);
    if(omittedErrors)result.errors.push(`${omittedErrors} additional external evidence errors omitted after the ${limits.maxErrors}-error cap`);
    if(String(error?.message??'').startsWith('RESOURCE_LIMIT:'))result.status='RESOURCE_LIMIT';
    else result.status='INVALID';
    return result;
  }finally{await fs.rm(tempDirectory,{recursive:true,force:true}).catch(error=>{result.status='INVALID';result.integrity='NOT_VERIFIED';result.errors.push(`could not remove external evidence join files: ${error instanceof Error?error.message:String(error)}`);});}
}

function parseJson(bytes, label) {
  try { return JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(bytes)); }
  catch (error) { throw new Error(`${label} is not valid UTF-8 JSON: ${error instanceof Error ? error.message : String(error)}`); }
}

function parseCanonicalJson(bytes, label) {
  const text = new TextDecoder('utf-8', {fatal:true}).decode(bytes);
  if (!text.endsWith('\n')) throw new Error(`${label} must end with a newline`);
  const value = parseJson(bytes.subarray(0, bytes.length - 1), label);
  if (canonicalEvidenceJson(value) !== text.slice(0, -1)) throw new Error(`${label} must use canonical JSON encoding`);
  return value;
}

function readPointer(value, pointer) {
  if (pointer === '') return value;
  if (typeof pointer !== 'string' || !pointer.startsWith('/')) throw new Error(`invalid JSON pointer: ${String(pointer)}`);
  const parts = pointer.slice(1).split('/').map(part => {
    if (/~(?![01])/.test(part)) throw new Error(`invalid JSON pointer escape: ${pointer}`);
    return part.replace(/~1/g, '/').replace(/~0/g, '~');
  });
  let current = value;
  for (const part of parts) {
    if (part === '__proto__' || part === 'prototype' || part === 'constructor') throw new Error(`unsafe JSON pointer: ${pointer}`);
    if (!current || typeof current !== 'object' || !Object.hasOwn(current, part)) throw new Error(`JSON pointer does not resolve: ${pointer}`);
    current = current[part];
  }
  return current;
}

function sameJsonValue(left, right) {
  try { return canonicalEvidenceJson(left) === canonicalEvidenceJson(right); }
  catch { return false; }
}

function requiredRoleCounts(bindings, requiredRoles) {
  const missing = [];
  for (const role of requiredRoles) if (!bindings.some(binding => binding?.role === role)) missing.push(role);
  return missing;
}

/**
 * Verify an observation's declared field bindings against a retained JSONL
 * source artifact and a separately anchored manifest digest.
 *
 * This proves byte/record integrity and value consistency only. It does not
 * establish who created the artifact, that a source is accurate, or that its
 * license permits any use. `trustedManifestSha256` must come from an
 * independently controlled review/ledger/commit; a digest stored beside the
 * manifest is not an independent trust anchor.
 *
 * Expected manifest schema:
 * { schemaVersion:'source-evidence-bundle-v1', artifacts:[{artifactId,path,bytes,sha256,recordCount}] }
 * A legacy one-artifact `artifact` property is also supported and receives
 * the stable ID `default` unless its metadata contains `artifactId`.
 * Each artifact has a stable `artifactId`; each JSONL record has
 * {recordId,role,source,fields,recordSha256}, with record IDs unique across
 * the whole bundle. The record hash covers the object without `recordSha256`.
 *
 * Observation bindings are `observation.sourceEvidenceBindings` entries:
 * {role,recordId,source,recordSha256,fieldBindings:[{observationPath,recordPath}]}
 * Paths use JSON Pointer. Values are read from the observation and retained
 * record at verification time; callers do not copy expected values into the
 * binding itself. `requiredFieldBindingsByRole` is caller-owned schema that
 * prevents a row from omitting a critical mapping and merely claiming a role.
 */
function validateVerifierOptions({trustedManifestSha256,requiredRoles,requiredFieldBindingsByRole,maxManifestBytes,maxArtifactBytes,maxStreamedArtifactBytes,maxTotalArtifactBytes,maxIndexedRecords,streamedArtifactIds,externallyVerifiedRoles}) {
  const errors = [];
  if (!validSha256(trustedManifestSha256)) errors.push('an independently supplied trusted manifest SHA-256 is required');
  if (!Array.isArray(requiredRoles) || requiredRoles.some(role => !nonempty(role))) errors.push('requiredRoles must be an array of non-empty role names');
  if (!Number.isSafeInteger(maxManifestBytes) || maxManifestBytes < 1 || !Number.isSafeInteger(maxArtifactBytes) || maxArtifactBytes < 1
    || !Number.isSafeInteger(maxStreamedArtifactBytes) || maxStreamedArtifactBytes < 1
    || !Number.isSafeInteger(maxTotalArtifactBytes) || maxTotalArtifactBytes < 1
    || !Number.isSafeInteger(maxIndexedRecords) || maxIndexedRecords < 1) errors.push('evidence byte and index limits must be positive safe integers');
  if (!Array.isArray(streamedArtifactIds) || streamedArtifactIds.some(id=>!nonempty(id))
    || !Array.isArray(externallyVerifiedRoles) || externallyVerifiedRoles.some(role=>!nonempty(role))) errors.push('streamed artifact IDs and externally verified roles must be arrays of non-empty names');
  if (!Array.isArray(requiredRoles) || requiredRoles.length === 0 || !requiredFieldBindingsByRole || typeof requiredFieldBindingsByRole !== 'object' || Array.isArray(requiredFieldBindingsByRole)) {
    errors.push('non-empty requiredRoles and requiredFieldBindingsByRole are required');
    return errors;
  }
  for (const role of requiredRoles) {
    const required = requiredFieldBindingsByRole[role];
    if (!Array.isArray(required) || required.length === 0 || required.some(field => !nonempty(field?.observationPath) || !nonempty(field?.recordPath))) {
      errors.push(`each required role needs explicit observation-to-record field bindings: ${role}`);
    }
  }
  return errors;
}

function manifestArtifacts(manifest) {
  if (Array.isArray(manifest?.artifacts) && !Object.hasOwn(manifest, 'artifact')) return manifest.artifacts;
  if (manifest?.artifact && !Object.hasOwn(manifest, 'artifacts')) return [{artifactId: manifest.artifact.artifactId ?? 'default', ...manifest.artifact}];
  return null;
}

function verifyObservationBindings(observation, {records, artifactIds, multiArtifact, requiredRoles, requiredFieldBindingsByRole, externallyVerifiedRoles}) {
  const errors = [];
  let verifiedBindings = 0;
  const bindings = observation?.sourceEvidenceBindings;
  if (!Array.isArray(bindings)) return {status:'INVALID', verifiedBindings, errors:['observation.sourceEvidenceBindings must be an array']};
  for (const role of requiredRoleCounts(bindings, requiredRoles)) errors.push(`required evidence role is missing: ${role}`);
  const bindingIds = new Set();
  for (const [index, binding] of bindings.entries()) {
    if (!nonempty(binding?.role) || !nonempty(binding?.recordId) || !nonempty(binding?.source)
      || !Array.isArray(binding?.fieldBindings) || binding.fieldBindings.length === 0) {
      errors.push(`observation evidence binding ${index + 1} has an invalid schema`);
      continue;
    }
    const artifactId = binding.artifactId ?? (multiArtifact ? null : 'default');
    const bindingKey = `${artifactId}\0${binding.role}\0${binding.recordId}`;
    if (bindingIds.has(bindingKey)) { errors.push(`duplicate observation evidence binding: ${binding.role}/${binding.recordId}`); continue; }
    bindingIds.add(bindingKey);
    if (externallyVerifiedRoles.includes(binding.role)) continue;
    if (!artifactId || !artifactIds.has(artifactId)) { errors.push(`unknown or missing source artifact ID for record ${binding.recordId}`); continue; }
    const indexed = records.get(binding.recordId);
    if (!indexed) { errors.push(`source record is not present in the verified artifact bundle: ${binding.recordId}`); continue; }
    if (indexed.artifactId !== artifactId) { errors.push(`source record ${binding.recordId} is assigned to the wrong artifact`); continue; }
    const record = indexed.record;
    if (binding.role !== record.role || binding.source !== record.source) {
      errors.push(`source role or source name does not match record ${binding.recordId}`);
      continue;
    }
    if (!validSha256(binding.recordSha256) || binding.recordSha256.toLowerCase() !== record.recordSha256.toLowerCase()) {
      errors.push(`observation record hash does not match source record ${binding.recordId}`);
      continue;
    }
    let fieldMismatch = false;
    const requiredFields = requiredFieldBindingsByRole[binding.role] ?? [];
    const declaredPairs = new Set(binding.fieldBindings.map(field => `${field?.observationPath}\0${field?.recordPath}`));
    for (const field of requiredFields) {
      if (!declaredPairs.has(`${field.observationPath}\0${field.recordPath}`)) {
        errors.push(`required observation-to-record field binding is missing for ${binding.role}: ${field.observationPath}`);
        fieldMismatch = true;
      }
    }
    const seenFieldPairs = new Set();
    for (const field of binding.fieldBindings) {
      const observationPath = field?.observationPath;
      const recordPath = field?.recordPath;
      const pair = `${observationPath}\0${recordPath}`;
      if (seenFieldPairs.has(pair)) { errors.push(`duplicate field binding for ${binding.recordId}`); fieldMismatch = true; continue; }
      seenFieldPairs.add(pair);
      try {
        const observedValue = readPointer(observation, observationPath);
        const recordedValue = readPointer(record, recordPath);
        if (!sameJsonValue(observedValue, recordedValue)) {
          errors.push(`observation value does not match source record ${binding.recordId} (${observationPath})`);
          fieldMismatch = true;
        }
      } catch (error) {
        errors.push(`invalid field binding for ${binding.recordId}: ${error instanceof Error ? error.message : String(error)}`);
        fieldMismatch = true;
      }
    }
    if (!fieldMismatch) verifiedBindings += 1;
  }
  return {status:errors.length ? 'INVALID' : 'VERIFIED_INTEGRITY_ONLY', verifiedBindings, errors};
}

/** Verify an evidence bundle once, then verify many observation bindings against it.
 * `externalJoin:true` opts replayable streams into a bounded on-disk sort/merge
 * path; it never changes the legacy array or default streaming behavior.
 */
export async function verifySourceEvidenceBundleBatch(observations, {
  evidenceRoot,
  manifestPath = 'manifest.json',
  trustedManifestSha256,
  requiredRoles = [],
  requiredFieldBindingsByRole = {},
  maxManifestBytes = DEFAULT_MAX_MANIFEST_BYTES,
  maxArtifactBytes = DEFAULT_MAX_ARTIFACT_BYTES,
  maxStreamedArtifactBytes = DEFAULT_MAX_STREAMED_ARTIFACT_BYTES,
  maxTotalArtifactBytes = DEFAULT_MAX_TOTAL_ARTIFACT_BYTES,
  maxIndexedRecords = DEFAULT_MAX_INDEXED_RECORDS,
  streamedArtifactIds = [],
  externallyVerifiedRoles = [],
  streamObservations,
  expectedObservationCount,
  externalJoin = false,
  externalJoinLimits: externalJoinLimitOverrides = {},
  externalJoinTempRoot,
} = {}) {
  const hasArray=Array.isArray(observations);
  const hasReplayableStream=typeof streamObservations==='function'&&Number.isSafeInteger(expectedObservationCount)&&expectedObservationCount>=0;
  const forEachObservation=async visitor=>{
    let count=0;
    if(hasArray){for(let index=0;index<observations.length;index++){await visitor(observations[index],index);count+=1;}}
    else if(hasReplayableStream){await streamObservations(async observation=>{await visitor(observation,count);count+=1;});}
    return count;
  };
  const result = {
    status: 'INVALID',
    integrity: 'NOT_VERIFIED',
    authenticity: 'NOT_ESTABLISHED',
    rights: 'NOT_ASSESSED',
    verifiedRecords: 0,
    verifiedBindings: 0,
    observationCount: hasArray ? observations.length : hasReplayableStream ? expectedObservationCount : 0,
    verifiedObservations: 0,
    manifestSha256: null,
    trustedManifest: 'NOT_VERIFIED',
    artifactSha256: null,
    artifacts: [],
    observationResults: [],
    errors: [],
  };
  // Array callers retain the legacy per-row detail. Replayable streams keep
  // aggregate counts/errors only so diagnostics cannot grow with panel size.
  const retainObservationResults=hasArray;
  const fail = message => result.errors.push(message);
  if (!hasArray&&!hasReplayableStream) fail('observations must be an array or a replayable observation stream with an expected count');
  let normalizedExternalLimits=null;
  if(typeof externalJoin!=='boolean')fail('externalJoin must be a boolean');
  else if(externalJoin){
    if(hasArray||!hasReplayableStream)fail('externalJoin requires a replayable observation stream and no in-memory observation array');
    try{normalizedExternalLimits=externalJoinLimits(externalJoinLimitOverrides);}
    catch(error){fail(error instanceof Error?error.message:String(error));}
    if(hasReplayableStream&&normalizedExternalLimits&&expectedObservationCount>normalizedExternalLimits.maxRows){
      result.status='RESOURCE_LIMIT';fail(`external evidence join row count ${expectedObservationCount} exceeds ${normalizedExternalLimits.maxRows}`);
    }
  }
  result.errors.push(...validateVerifierOptions({trustedManifestSha256,requiredRoles,requiredFieldBindingsByRole,maxManifestBytes,maxArtifactBytes,maxStreamedArtifactBytes,maxTotalArtifactBytes,maxIndexedRecords,streamedArtifactIds,externallyVerifiedRoles}));
  if (result.errors.length) return result;
  let root;
  try { root = await establishRoot(evidenceRoot); }
  catch (error) { fail(`evidence root is unavailable or unsafe: ${error instanceof Error ? error.message : String(error)}`); return result; }

  let manifestBytes, manifest;
  try {
    manifestBytes = await readRootedFile(root, manifestPath, maxManifestBytes);
    result.manifestSha256 = sha256(manifestBytes);
    if (result.manifestSha256 !== trustedManifestSha256.toLowerCase()) {
      fail('evidence manifest does not match the independently trusted SHA-256');
      return result;
    }
    result.trustedManifest = 'MATCHED';
    manifest = parseCanonicalJson(manifestBytes, 'evidence manifest');
  } catch (error) { fail(error instanceof Error ? error.message : String(error)); return result; }
  if (manifest?.schemaVersion !== 'source-evidence-bundle-v1') fail('unsupported source evidence manifest schema');
  const artifacts = manifestArtifacts(manifest);
  if (!Array.isArray(artifacts) || artifacts.length === 0) {
    fail('evidence manifest must declare one or more source artifacts');
    return result;
  }
  const multiArtifact = artifacts.length > 1 || Array.isArray(manifest.artifacts);
  const artifactIds = new Set(), artifactPaths = new Set();
  let totalArtifactBytes = 0;
  for (const [index, artifact] of artifacts.entries()) {
    const artifactId = artifact?.artifactId ?? (multiArtifact ? null : 'default');
    if (!nonempty(artifactId) || artifactIds.has(artifactId) || !safeRelativePath(artifact.path)
      || artifactPaths.has(artifact.path) || !Number.isSafeInteger(artifact.bytes) || artifact.bytes < 0
      || !validSha256(artifact.sha256) || !Number.isSafeInteger(artifact.recordCount) || artifact.recordCount < 0) {
      fail(`evidence manifest artifact metadata is invalid or duplicated at index ${index}`);
      continue;
    }
    artifactIds.add(artifactId);
    artifactPaths.add(artifact.path);
    totalArtifactBytes += artifact.bytes;
    if (!Number.isSafeInteger(totalArtifactBytes) || totalArtifactBytes > maxTotalArtifactBytes) fail(`source artifacts exceed total byte limit ${maxTotalArtifactBytes}`);
    if (!externalJoin&&artifact.recordCount > maxIndexedRecords) {
      result.status = 'RESOURCE_LIMIT';
      fail(`source artifact record count ${artifact.recordCount} exceeds bounded ${maxIndexedRecords}-record verification limit`);
    }else if(externalJoin&&normalizedExternalLimits&&artifact.recordCount>normalizedExternalLimits.maxRecords){
      result.status='RESOURCE_LIMIT';
      fail(`source artifact record count ${artifact.recordCount} exceeds external join limit ${normalizedExternalLimits.maxRecords}`);
    }
  }
  if (result.errors.length || artifactIds.size !== artifacts.length) return result;

  if(externalJoin)return verifyExternalJoin({root,artifacts,artifactIds,multiArtifact,result,streamObservations,requiredRoles,requiredFieldBindingsByRole,externallyVerifiedRoles,streamedArtifactIds,maxArtifactBytes,maxStreamedArtifactBytes,limits:normalizedExternalLimits,tempRoot:externalJoinTempRoot});

  const requestedRecordIds = new Set();
  let requestCount=0;
  try{requestCount=await forEachObservation(observation=>{
    for(const binding of observation?.sourceEvidenceBindings??[])if(!externallyVerifiedRoles.includes(binding?.role)&&nonempty(binding?.recordId))requestedRecordIds.add(binding.recordId);
  });}catch(error){fail(`could not read first observation stream pass: ${error instanceof Error?error.message:String(error)}`);return result;}
  if(requestCount!==result.observationCount){fail(`observation stream produced ${requestCount} rows; expected ${result.observationCount}`);return result;}
  if(requestedRecordIds.size>maxIndexedRecords){
    result.status='RESOURCE_LIMIT';
    fail(`source evidence record index requires ${requestedRecordIds.size} records, above the bounded ${maxIndexedRecords}-record limit; compact external sorted joins are required`);
    return result;
  }
  const records = new Map();
  const seenRecordIds = new Set();
  for (const artifact of artifacts) {
    const artifactId = artifact.artifactId ?? 'default';
    if (streamedArtifactIds.includes(artifactId)) {
      try {
        const streamed=await streamRootedJsonl(root,artifact.path,maxStreamedArtifactBytes,(record,index)=>{
          if (!record || typeof record!=='object' || Array.isArray(record) || !nonempty(record.recordId)
            || !nonempty(record.role) || !nonempty(record.source) || !record.fields || typeof record.fields!=='object' || Array.isArray(record.fields)) {
            throw new Error(`streamed evidence record ${index+1} has an invalid schema (${artifactId})`);
          }
          if(seenRecordIds.has(record.recordId))throw new Error(`duplicate source record ID across evidence bundle: ${record.recordId}`);
          seenRecordIds.add(record.recordId);
          const recordDigest=sourceEvidenceRecordSha256(record);
          if(!validSha256(record.recordSha256)||recordDigest!==record.recordSha256.toLowerCase())throw new Error(`source record hash mismatch: ${record.recordId}`);
          result.verifiedRecords+=1;
        });
        result.artifacts.push({artifactId,path:artifact.path,bytes:streamed.bytes,sha256:streamed.sha256,recordCount:streamed.recordCount});
        if(streamed.bytes!==artifact.bytes||streamed.sha256!==artifact.sha256.toLowerCase())fail(`source artifact bytes or SHA-256 do not match the trusted manifest: ${artifactId}`);
        if(streamed.recordCount!==artifact.recordCount)fail(`source artifact record count does not match its manifest: ${artifactId}`);
      } catch(error) { fail(error instanceof Error?error.message:String(error)); }
      continue;
    }
    let artifactBytes;
    try { artifactBytes = await readRootedFile(root, artifact.path, maxArtifactBytes); }
    catch (error) { fail(error instanceof Error ? error.message : String(error)); continue; }
    const digest = sha256(artifactBytes);
    result.artifacts.push({artifactId,path:artifact.path,bytes:artifactBytes.length,sha256:digest,recordCount:artifact.recordCount});
    if (artifactBytes.length !== artifact.bytes || digest !== artifact.sha256.toLowerCase()) {
      fail(`source artifact bytes or SHA-256 do not match the trusted manifest: ${artifactId}`);
      continue;
    }
    let artifactText;
    try { artifactText = new TextDecoder('utf-8', {fatal:true}).decode(artifactBytes); }
    catch (error) { fail(`source artifact is not valid UTF-8 (${artifactId}): ${error instanceof Error ? error.message : String(error)}`); continue; }
    if (artifactText && !artifactText.endsWith('\n')) {
      fail(`source artifact JSONL must end with a newline: ${artifactId}`);
      continue;
    }
    const lines = artifactText ? artifactText.slice(0, -1).split('\n') : [];
    if (lines.length !== artifact.recordCount) fail(`source artifact record count does not match its manifest: ${artifactId}`);
    for (const [index, line] of lines.entries()) {
      let record;
      try { record = JSON.parse(line); }
      catch (error) { fail(`source artifact line ${index + 1} is invalid JSON (${artifactId}): ${error instanceof Error ? error.message : String(error)}`); continue; }
      if (canonicalEvidenceJson(record) !== line) {
        fail(`source artifact line ${index + 1} must use canonical JSON encoding (${artifactId})`);
        continue;
      }
      if (!record || typeof record !== 'object' || Array.isArray(record) || !nonempty(record.recordId)
        || !nonempty(record.role) || !nonempty(record.source) || !record.fields || typeof record.fields !== 'object' || Array.isArray(record.fields)) {
        fail(`source artifact line ${index + 1} has an invalid record schema (${artifactId})`);
        continue;
      }
      if (seenRecordIds.has(record.recordId)) { fail(`duplicate source record ID across evidence bundle: ${record.recordId}`); continue; }
      seenRecordIds.add(record.recordId);
      let recordDigest;
      try { recordDigest = sourceEvidenceRecordSha256(record); }
      catch (error) { fail(`source record cannot be canonicalized (${record.recordId}): ${error instanceof Error ? error.message : String(error)}`); continue; }
      if (!validSha256(record.recordSha256) || recordDigest !== record.recordSha256.toLowerCase()) {
        fail(`source record hash mismatch: ${record.recordId}`);
        continue;
      }
      if (requestedRecordIds.has(record.recordId)) records.set(record.recordId, {artifactId,record});
      result.verifiedRecords += 1;
    }
  }
  if (result.artifacts.length === 1) result.artifactSha256 = result.artifacts[0].sha256;
  const bundleReady = result.errors.length === 0 && result.artifacts.length === artifacts.length && result.verifiedRecords >= 0;
  let checkedCount=0;
  try{checkedCount=await forEachObservation((observation,index)=>{
    const checked=verifyObservationBindings(observation,{records,artifactIds,multiArtifact,requiredRoles,requiredFieldBindingsByRole,externallyVerifiedRoles});
    if(retainObservationResults)result.observationResults.push({index,status:checked.status,verifiedBindings:checked.verifiedBindings,errors:checked.errors});
    result.verifiedBindings+=checked.verifiedBindings;
    if(checked.status==='VERIFIED_INTEGRITY_ONLY')result.verifiedObservations+=1;
    else result.errors.push(...checked.errors.map(error=>`observation ${index}: ${error}`));
  });}catch(error){fail(`could not read final observation stream pass: ${error instanceof Error?error.message:String(error)}`);return result;}
  if(checkedCount!==result.observationCount)fail(`observation stream produced ${checkedCount} rows on final pass; expected ${result.observationCount}`);
  if (bundleReady && result.errors.length === 0 && result.verifiedObservations === result.observationCount) {
    result.status = 'VERIFIED_INTEGRITY_ONLY';
    result.integrity = 'VERIFIED';
  }
  return result;
}

/** Single-observation compatibility wrapper; batch callers should use the batch API. */
export async function verifySourceEvidenceBundle(observation, options = {}) {
  const batch = await verifySourceEvidenceBundleBatch([observation], options);
  const checked = batch.observationResults[0];
  return {
    ...batch,
    status: batch.status,
    verifiedBindings: checked?.verifiedBindings ?? 0,
    errors: [...batch.errors],
    observationResults: undefined,
  };
}
