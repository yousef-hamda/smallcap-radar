import {constants as fsConstants} from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';

export const OPPORTUNITY_PANEL_STORE_LIMITS=Object.freeze({
  maxBytes:256*1024*1024,
  maxRows:50_000,
  maxRecordBytes:4*1024*1024,
  maxTempBytes:1024*1024*1024,
  batchRows:256,
  maxErrorsPerRow:64,
  maxDiagnosticBytesPerRow:64*1024,
});

const ROW_STATUSES=new Set(['PENDING','VALID','INVALID','EXCLUDED','CENSORED']);
const CHRONOLOGY_PARTITIONS=new Set(['TRAIN','VALIDATION','TEST','PURGED','INELIGIBLE']);
const PROJECTION_FIELDS=Object.freeze(['securityId','firmId','asOfMs','asOfMonth','observedAtMs','label','benchmarkScore','safetyPass','features']);
const fail=(code,message)=>Object.assign(new Error(`${code}: ${message}`),{code});
const isSqliteFull=error=>error?.errcode===13||/SQLITE_FULL|database or disk is full/i.test(String(error?.message));

function normalizePartitionAssignment(value,expectedIndex){
  if(!value||typeof value!=='object'||Array.isArray(value))throw new TypeError(`partition assignment ${expectedIndex} must be an object`);
  const keys=Object.keys(value).sort();
  if(keys.length!==3||keys[0]!=='chronology'||keys[1]!=='index'||keys[2]!=='isIssuerHoldout')throw new TypeError(`partition assignment ${expectedIndex} has an unexpected field set`);
  if(!Number.isSafeInteger(value.index)||value.index!==expectedIndex)throw new Error(`partition assignment index ${value.index} is out of ordered sequence; expected ${expectedIndex}`);
  if(!CHRONOLOGY_PARTITIONS.has(value.chronology))throw new TypeError(`partition assignment ${expectedIndex} has an invalid chronology`);
  if(typeof value.isIssuerHoldout!=='boolean')throw new TypeError(`partition assignment ${expectedIndex} issuer-holdout flag must be boolean`);
  return {index:value.index,chronology:value.chronology,isIssuerHoldout:value.isIssuerHoldout};
}

export function createOpportunityPartitionAssignmentHasher(){
  let digest=createHash('sha256'),rows=0,finished=false,result=null;
  return {
    update(value){
      if(finished)throw new Error('partition assignment hasher is finished');
      const assignment=normalizePartitionAssignment(value,rows);
      digest.update(JSON.stringify(assignment)).update('\n');rows+=1;return rows;
    },
    finish(){
      if(!finished){result={rows,sha256:digest.digest('hex')};finished=true;}
      return {...result};
    },
    checkpoint(){
      if(finished)throw new Error('partition assignment hasher is finished');
      const digestCopy=digest.copy(),rowCount=rows;
      return {restore(){if(finished)throw new Error('partition assignment hasher is finished');digest=digestCopy.copy();rows=rowCount;}};
    },
    get rows(){return rows;},
  };
}

export function hashOpportunityPartitionAssignments(assignments){
  if(!assignments||typeof assignments[Symbol.iterator]!=='function')throw new TypeError('partition assignments must be iterable');
  const hasher=createOpportunityPartitionAssignmentHasher();
  for(const assignment of assignments)hasher.update(assignment);
  return hasher.finish();
}

function normalizeLimits(overrides={}){
  const limits={...OPPORTUNITY_PANEL_STORE_LIMITS,...overrides};
  if(!Number.isSafeInteger(limits.maxBytes)||limits.maxBytes<1
    ||!Number.isSafeInteger(limits.maxRows)||limits.maxRows<1
    ||!Number.isSafeInteger(limits.maxRecordBytes)||limits.maxRecordBytes<1
    ||limits.maxRecordBytes>limits.maxBytes
    ||!Number.isSafeInteger(limits.maxTempBytes)||limits.maxTempBytes<4096
    ||!Number.isSafeInteger(limits.batchRows)||limits.batchRows<1||limits.batchRows>4096
    ||!Number.isSafeInteger(limits.maxErrorsPerRow)||limits.maxErrorsPerRow<1||limits.maxErrorsPerRow>1024
    ||!Number.isSafeInteger(limits.maxDiagnosticBytesPerRow)||limits.maxDiagnosticBytesPerRow<1||limits.maxDiagnosticBytesPerRow>1024*1024){
    throw new TypeError('Opportunity panel-store limits are invalid');
  }
  return Object.freeze(limits);
}

async function establishTempRoot(rootPath){
  const absolute=path.resolve(rootPath);
  const stat=await fs.lstat(absolute);
  if(stat.isSymbolicLink()||!stat.isDirectory())throw new Error('temporary root must be an existing real directory');
  return fs.realpath(absolute);
}

async function assertInputFile(inputPath,maxBytes){
  const absolute=path.resolve(inputPath);
  const before=await fs.lstat(absolute,{bigint:true});
  if(before.isSymbolicLink()||!before.isFile())throw new Error('panel JSONL input must be a regular file, not a symlink');
  if(before.size>maxBytes)throw fail('RESOURCE_LIMIT',`panel JSONL input exceeds ${maxBytes} bytes`);
  const handle=await fs.open(absolute,fsConstants.O_RDONLY|(fsConstants.O_NOFOLLOW??0));
  try{
    const opened=await handle.stat({bigint:true});
    if(!opened.isFile()||opened.dev!==before.dev||opened.ino!==before.ino||opened.size>maxBytes)throw new Error('panel JSONL input changed while opening');
    return {absolute,before,handle,opened};
  }catch(error){await handle.close();throw error;}
}

async function directoryBytes(directory){
  let total=0;
  for(const entry of await fs.readdir(directory,{withFileTypes:true})){
    const absolute=path.join(directory,entry.name);
    const stat=await fs.lstat(absolute);
    if(stat.isSymbolicLink())throw new Error('panel-store temporary directory contains a symlink');
    if(stat.isFile())total+=stat.size;
    else if(stat.isDirectory())total+=await directoryBytes(absolute);
    else throw new Error('panel-store temporary directory contains a non-file entry');
  }
  return total;
}

function parseJsonLine(bytes,lineNumber){
  let line;
  try{line=new TextDecoder('utf-8',{fatal:true}).decode(bytes);}
  catch(error){throw new Error(`panel JSONL line ${lineNumber} is invalid UTF-8: ${error instanceof Error?error.message:String(error)}`);}
  if(line.endsWith('\r'))line=line.slice(0,-1);
  if(!line)return null;
  let value;
  try{value=JSON.parse(line);}
  catch(error){throw new Error(`panel JSONL line ${lineNumber} is invalid JSON: ${error instanceof Error?error.message:String(error)}`);}
  if(!value||typeof value!=='object'||Array.isArray(value))throw new Error(`panel JSONL line ${lineNumber} must contain a JSON object`);
  return {line,value};
}

function validateDiagnosticsBatch(entries,metadata,limits){
  if(!Array.isArray(entries))throw new TypeError('panel diagnostic batch must be an array');
  if(entries.length>limits.batchRows)throw fail('RESOURCE_LIMIT',`diagnostic batch exceeds ${limits.batchRows} rows`);
  const seen=new Set();
  return entries.map((entry,batchIndex)=>{
    if(!entry||typeof entry!=='object'||Array.isArray(entry))throw new TypeError(`panel diagnostic batch entry ${batchIndex} must be an object`);
    const {index,status='INVALID',errors=[]}=entry;
    if(!Number.isSafeInteger(index)||index<0||index>=metadata.rows)throw new RangeError(`panel row index ${index} is out of range`);
    if(seen.has(index))throw new TypeError(`panel diagnostic batch contains duplicate row index ${index}`);
    seen.add(index);
    if(!ROW_STATUSES.has(status))throw new TypeError(`panel row ${index} diagnostic status is invalid`);
    if(!Array.isArray(errors)||errors.length>limits.maxErrorsPerRow||errors.some(error=>typeof error!=='string'))throw fail('RESOURCE_LIMIT',`panel row ${index} diagnostic errors exceed their count or type limit`);
    const errorsJson=JSON.stringify(errors);
    if(Buffer.byteLength(errorsJson)>limits.maxDiagnosticBytesPerRow)throw fail('RESOURCE_LIMIT',`panel row ${index} diagnostic errors exceed their byte limit`);
    return {index,status,errorsJson};
  });
}

function validateSidecarArtifactId(artifactId){
  if(artifactId!=='outcome-bars'&&artifactId!=='row-trace')throw new TypeError('row sidecar artifactId must be outcome-bars or row-trace');
  return artifactId;
}

function serializeSidecarRecord(record,index,maxRecordBytes){
  if(!record||typeof record!=='object'||Array.isArray(record))throw new TypeError(`row sidecar record ${index} must be a JSON object`);
  const seen=new Set();
  const inspect=(value,where)=>{
    if(value===null||typeof value==='string'||typeof value==='boolean')return;
    if(typeof value==='number'){
      if(!Number.isFinite(value))throw new TypeError(`row sidecar record ${index} contains a non-finite number at ${where}`);
      return;
    }
    if(typeof value!=='object')throw new TypeError(`row sidecar record ${index} contains a non-JSON value at ${where}`);
    if(seen.has(value))throw new TypeError(`row sidecar record ${index} contains a cycle at ${where}`);
    seen.add(value);
    if(Array.isArray(value)){
      if(Object.getOwnPropertySymbols(value).length)throw new TypeError(`row sidecar record ${index} contains symbol keys at ${where}`);
      for(let itemIndex=0;itemIndex<value.length;itemIndex++){
        if(!Object.hasOwn(value,itemIndex))throw new TypeError(`row sidecar record ${index} contains a sparse array at ${where}`);
        const descriptor=Object.getOwnPropertyDescriptor(value,String(itemIndex));
        if(!descriptor||!Object.hasOwn(descriptor,'value'))throw new TypeError(`row sidecar record ${index} contains an accessor at ${where}[${itemIndex}]`);
        inspect(descriptor.value,`${where}[${itemIndex}]`);
      }
      if(Object.keys(value).some(key=>!/^\d+$/.test(key)||Number(key)>=value.length))throw new TypeError(`row sidecar record ${index} contains extra array properties at ${where}`);
      if(Object.getOwnPropertyNames(value).length!==value.length+1)throw new TypeError(`row sidecar record ${index} contains non-enumerable array properties at ${where}`);
    }else{
      const prototype=Object.getPrototypeOf(value);
      if(prototype!==Object.prototype&&prototype!==null)throw new TypeError(`row sidecar record ${index} contains a non-plain object at ${where}`);
      if(Object.getOwnPropertySymbols(value).length)throw new TypeError(`row sidecar record ${index} contains symbol keys at ${where}`);
      if(Object.getOwnPropertyNames(value).length!==Object.keys(value).length)throw new TypeError(`row sidecar record ${index} contains non-enumerable properties at ${where}`);
      for(const key of Object.keys(value)){
        const descriptor=Object.getOwnPropertyDescriptor(value,key);
        if(!descriptor||!Object.hasOwn(descriptor,'value'))throw new TypeError(`row sidecar record ${index} contains an accessor at ${where}.${key}`);
        inspect(descriptor.value,`${where}.${key}`);
      }
    }
    seen.delete(value);
  };
  inspect(record,'$');
  let serialized;
  try{serialized=JSON.stringify(record);}
  catch(error){throw new TypeError(`row sidecar record ${index} cannot be serialized: ${error instanceof Error?error.message:String(error)}`);}
  if(typeof serialized!=='string')throw new TypeError(`row sidecar record ${index} cannot be serialized`);
  const bytes=Buffer.byteLength(serialized);
  if(bytes>maxRecordBytes)throw fail('RESOURCE_LIMIT',`row sidecar record ${index} exceeds ${maxRecordBytes} bytes`);
  return serialized;
}

function validateFeatureNames(featureNames){
  if(!Array.isArray(featureNames)||featureNames.length<1||featureNames.length>128
    ||featureNames.some(name=>typeof name!=='string'||!/^[-A-Za-z0-9_]{1,64}$/.test(name))
    ||new Set(featureNames).size!==featureNames.length){
    throw new TypeError('projection feature names must be 1 to 128 unique safe names');
  }
  return Object.freeze([...featureNames]);
}

function validateProjection(value,index,featureNames){
  if(!value||typeof value!=='object'||Array.isArray(value))throw new TypeError(`projection for row ${index} must be an object`);
  const keys=Object.keys(value).sort(),expected=[...PROJECTION_FIELDS].sort();
  if(keys.length!==expected.length||keys.some((key,keyIndex)=>key!==expected[keyIndex]))throw new TypeError(`projection for row ${index} has an unexpected field set`);
  const idField=(field,label)=>{
    const item=value[field];
    if(item===null)return null;
    if(typeof item!=='string'||!item.trim()||item.length>256||item.includes('\0'))throw new TypeError(`projection ${label} for row ${index} must be null or a non-empty string up to 256 characters`);
    return item;
  };
  const timestampField=(field,label)=>{
    const item=value[field];
    if(item===null)return null;
    if(!Number.isSafeInteger(item))throw new TypeError(`projection ${label} for row ${index} must be null or a safe integer timestamp`);
    return item;
  };
  const securityId=idField('securityId','securityId');
  const firmId=idField('firmId','firmId');
  const asOfMs=timestampField('asOfMs','asOfMs');
  const observedAtMs=timestampField('observedAtMs','observedAtMs');
  const asOfMonth=value.asOfMonth;
  if(asOfMonth!==null&&(typeof asOfMonth!=='string'||!/^\d{4}-(0[1-9]|1[0-2])$/.test(asOfMonth)))throw new TypeError(`projection asOfMonth for row ${index} must be null or YYYY-MM`);
  if(asOfMs!==null&&asOfMonth!==null){
    const date=new Date(asOfMs);
    if(!Number.isFinite(date.getTime())||date.toISOString().slice(0,7)!==asOfMonth)throw new TypeError(`projection asOfMonth for row ${index} does not match asOfMs`);
  }
  const label=value.label;
  if(label!==null&&label!==0&&label!==1)throw new TypeError(`projection label for row ${index} must be null, 0, or 1`);
  const benchmarkScore=value.benchmarkScore;
  if(benchmarkScore!==null&&(typeof benchmarkScore!=='number'||!Number.isFinite(benchmarkScore)))throw new TypeError(`projection benchmarkScore for row ${index} must be null or finite`);
  const safetyPass=value.safetyPass;
  if(safetyPass!==null&&typeof safetyPass!=='boolean')throw new TypeError(`projection safetyPass for row ${index} must be null or boolean`);
  const features=value.features;
  if(!Array.isArray(features)||features.length!==featureNames.length)throw new TypeError(`projection features for row ${index} must have exactly ${featureNames.length} values`);
  const featureValues=features.map((feature,featureIndex)=>{
    if(feature===null)return null;
    if(typeof feature!=='number'||!Number.isFinite(feature))throw new TypeError(`projection feature ${featureNames[featureIndex]} for row ${index} must be null or finite`);
    return feature;
  });
  return {securityId,firmId,asOfMs,asOfMonth,observedAtMs,label,benchmarkScore,safetyPass:safetyPass===null?null:Number(safetyPass),features:featureValues};
}

/**
 * Create a private disk-backed panel store. Raw JSON is retained verbatim and
 * rows are replayed in ingestion order in bounded batches. This primitive
 * does not validate training eligibility or grant permission to fit a model.
 */
export async function createOpportunityPanelStore({tempRoot=os.tmpdir(),limits:limitOverrides={},projectRow,featureNames}={}){
  const limits=normalizeLimits(limitOverrides);
  if((projectRow===undefined)!==(featureNames===undefined))throw new TypeError('panel projection callback and feature names must be supplied together');
  if(projectRow!==undefined&&typeof projectRow!=='function')throw new TypeError('panel projection callback must be a function');
  const projectionFeatureNames=projectRow===undefined?null:validateFeatureNames(featureNames);
  const safeRoot=await establishTempRoot(tempRoot);
  const directory=await fs.mkdtemp(path.join(safeRoot,'opportunity-panel-store-'));
  await fs.chmod(directory,0o700);
  const databasePath=path.join(directory,'panel.sqlite');
  let database,closed=false,ingested=false,metadata=null;
  let activeDiagnosticSink=null,activeRowSidecarSink=null,activePartitionSink=null,partitionMetadata=null,partitionVersion=0;
  try{
    database=new DatabaseSync(databasePath);
    await fs.chmod(databasePath,0o600);
    database.exec('PRAGMA page_size=4096; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA temp_store=FILE; PRAGMA cache_size=-2048; PRAGMA mmap_size=0;');
    const featureColumns=(projectionFeatureNames??[]).map((_,index)=>`feature_${index} REAL`).join(',');
    const featureColumnSql=featureColumns?`,${featureColumns}`:'';
    database.exec(`CREATE TABLE panel_rows(
      row_index INTEGER PRIMARY KEY,
      raw_json TEXT NOT NULL,
      security_id TEXT,
      firm_id TEXT,
      as_of_ms INTEGER,
      as_of_month TEXT,
      observed_at_ms INTEGER,
      label INTEGER CHECK(label IS NULL OR label IN (0,1)),
      benchmark_score REAL,
      safety_pass INTEGER CHECK(safety_pass IS NULL OR safety_pass IN (0,1))${featureColumnSql},
      chronology_partition TEXT CHECK(chronology_partition IS NULL OR chronology_partition IN ('TRAIN','VALIDATION','TEST','PURGED','INELIGIBLE')),
      is_issuer_holdout INTEGER CHECK(is_issuer_holdout IS NULL OR is_issuer_holdout IN (0,1)),
      status TEXT NOT NULL DEFAULT 'PENDING',
      errors_json TEXT NOT NULL DEFAULT '[]'
    ) STRICT;
    CREATE INDEX panel_identity_date_idx ON panel_rows(security_id,as_of_ms);
    CREATE INDEX panel_firm_date_idx ON panel_rows(firm_id,as_of_ms);
    CREATE INDEX panel_as_of_month_idx ON panel_rows(as_of_month);
    CREATE INDEX panel_label_safety_idx ON panel_rows(label,safety_pass);
    CREATE INDEX panel_partition_holdout_row_idx ON panel_rows(chronology_partition,is_issuer_holdout,row_index);
    CREATE INDEX panel_fold_valid_time_idx ON panel_rows(status,safety_pass,as_of_ms,observed_at_ms,row_index);
    CREATE TABLE diagnostic_stage(
      row_index INTEGER PRIMARY KEY,
      status TEXT NOT NULL CHECK(status IN ('PENDING','VALID','INVALID','EXCLUDED','CENSORED')),
      errors_json TEXT NOT NULL,
      write_id INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE partition_stage(
      row_index INTEGER PRIMARY KEY,
      chronology TEXT NOT NULL CHECK(chronology IN ('TRAIN','VALIDATION','TEST','PURGED','INELIGIBLE')),
      is_issuer_holdout INTEGER NOT NULL CHECK(is_issuer_holdout IN (0,1)),
      write_id INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE row_sidecars(
      artifact_id TEXT NOT NULL CHECK(artifact_id IN ('outcome-bars','row-trace')),
      row_index INTEGER NOT NULL CHECK(row_index>=0),
      record_json TEXT NOT NULL,
      PRIMARY KEY(artifact_id,row_index)
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE row_sidecars_stage(
      artifact_id TEXT NOT NULL CHECK(artifact_id IN ('outcome-bars','row-trace')),
      row_index INTEGER NOT NULL CHECK(row_index>=0),
      record_json TEXT NOT NULL,
      PRIMARY KEY(artifact_id,row_index)
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE panel_metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL) STRICT;`);
    const pageSize=database.prepare('PRAGMA page_size').get().page_size;
    const initialPages=database.prepare('PRAGMA page_count').get().page_count;
    const maxDatabasePages=Math.floor(limits.maxTempBytes/(2*pageSize));
    if(initialPages>maxDatabasePages)throw fail('RESOURCE_LIMIT','panel-store schema exceeds the temporary disk budget');
    database.prepare(`PRAGMA max_page_count=${maxDatabasePages}`).get();
    if(await directoryBytes(directory)>limits.maxTempBytes)throw fail('RESOURCE_LIMIT','panel-store schema exceeds the temporary disk budget');
    const projectionColumns=['security_id','firm_id','as_of_ms','as_of_month','observed_at_ms','label','benchmark_score','safety_pass',...(projectionFeatureNames??[]).map((_,index)=>`feature_${index}`)];
    const insert=database.prepare(`INSERT INTO panel_rows(row_index,raw_json,${projectionColumns.join(',')}) VALUES(${Array.from({length:projectionColumns.length+2},()=>'?').join(',')})`);
    const insertMetadata=database.prepare('INSERT OR REPLACE INTO panel_metadata(key,value) VALUES(?,?)');
    const updateStatus=database.prepare('UPDATE panel_rows SET status=?,errors_json=? WHERE row_index=?');
    const getDiagnostics=database.prepare('SELECT status,errors_json FROM panel_rows WHERE row_index=?');
    const insertDiagnosticStage=database.prepare('INSERT INTO diagnostic_stage(row_index,status,errors_json,write_id) VALUES(?,?,?,?)');
    const deleteDiagnosticStageByWrite=database.prepare('DELETE FROM diagnostic_stage WHERE write_id=?');
    const deleteDiagnosticStage=database.prepare('DELETE FROM diagnostic_stage');
    const diagnosticStageCounts=database.prepare('SELECT COUNT(*) AS rows,MIN(row_index) AS firstIndex,MAX(row_index) AS lastIndex FROM diagnostic_stage');
    const insertPartitionStage=database.prepare('INSERT INTO partition_stage(row_index,chronology,is_issuer_holdout,write_id) VALUES(?,?,?,?)');
    const deletePartitionStage=database.prepare('DELETE FROM partition_stage');
    const deletePartitionStageByWrite=database.prepare('DELETE FROM partition_stage WHERE write_id=?');
    const partitionStageCounts=database.prepare('SELECT COUNT(*) AS rows,MIN(row_index) AS firstIndex,MAX(row_index) AS lastIndex FROM partition_stage');
    const partitionEligibleRows=database.prepare(`SELECT COUNT(*) AS count FROM partition_stage AS staged
      JOIN panel_rows AS panel ON panel.row_index=staged.row_index
      WHERE staged.chronology IN ('TRAIN','VALIDATION','TEST')
        AND (panel.status<>'VALID' OR panel.safety_pass IS NULL OR panel.safety_pass<>1)`);
    const statusCounts=database.prepare('SELECT status,COUNT(*) AS count FROM panel_rows GROUP BY status ORDER BY status');
    const getStatus=database.prepare('SELECT status,errors_json FROM panel_rows WHERE row_index=?');
    const insertSidecarStage=database.prepare('INSERT INTO row_sidecars_stage(artifact_id,row_index,record_json) VALUES(?,?,?)');
    const deleteSidecarStage=database.prepare('DELETE FROM row_sidecars_stage WHERE artifact_id=?');
    const countSidecarStage=database.prepare('SELECT COUNT(*) AS rows,MIN(row_index) AS firstIndex,MAX(row_index) AS lastIndex FROM row_sidecars_stage WHERE artifact_id=?');
    const countSidecar=database.prepare('SELECT COUNT(*) AS rows,MIN(row_index) AS firstIndex,MAX(row_index) AS lastIndex FROM row_sidecars WHERE artifact_id=?');
    const getSidecar=database.prepare('SELECT record_json FROM row_sidecars WHERE artifact_id=? AND row_index=?');
    const readSidecarBatch=database.prepare('SELECT row_index,record_json FROM row_sidecars WHERE artifact_id=? AND row_index>? ORDER BY row_index LIMIT ?');
    const deleteSidecarRows=database.prepare('DELETE FROM row_sidecars WHERE artifact_id=?');
    const readBatch=database.prepare('SELECT row_index,raw_json,status,errors_json FROM panel_rows WHERE row_index>? ORDER BY row_index LIMIT ?');
    const projectedSelect=projectionFeatureNames
      ?`SELECT row_index,security_id,firm_id,as_of_ms,as_of_month,observed_at_ms,label,benchmark_score,safety_pass,chronology_partition,is_issuer_holdout,${projectionFeatureNames.map((_,index)=>`feature_${index}`).join(',')} FROM panel_rows WHERE row_index>? ORDER BY row_index LIMIT ?`
      :null;
    const projectedReadBatch=projectedSelect?database.prepare(projectedSelect):null;
    const projectedFoldRead=projectionFeatureNames?database.prepare(`SELECT row_index,security_id,firm_id,as_of_ms,as_of_month,observed_at_ms,label,benchmark_score,safety_pass,chronology_partition,is_issuer_holdout,${projectionFeatureNames.map((_,index)=>`feature_${index}`).join(',')} FROM panel_rows WHERE row_index>? AND status='VALID' AND safety_pass=1 AND as_of_ms<=? AND observed_at_ms<=? ORDER BY row_index LIMIT ?`):null;
    const projectedPartitionWhere=Object.freeze({
      train:"chronology_partition='TRAIN' AND status='VALID' AND safety_pass=1",
      validation:"chronology_partition='VALIDATION' AND status='VALID' AND safety_pass=1",
      test:"chronology_partition='TEST' AND status='VALID' AND safety_pass=1",
      firmTrain:"chronology_partition='TRAIN' AND is_issuer_holdout=0 AND status='VALID' AND safety_pass=1",
      firmValidation:"chronology_partition='VALIDATION' AND is_issuer_holdout=0 AND status='VALID' AND safety_pass=1",
      firmTest:"chronology_partition='TEST' AND is_issuer_holdout=1 AND status='VALID' AND safety_pass=1",
    });
    const rowPartitionReads=new Map(Object.entries(projectedPartitionWhere).map(([name,where])=>[
      name,database.prepare(`SELECT row_index,raw_json,status,errors_json FROM panel_rows WHERE ${where} AND row_index>? ORDER BY row_index LIMIT ?`),
    ]));
    const projectedPartitionReads=projectionFeatureNames?new Map(Object.entries(projectedPartitionWhere).map(([name,where])=>[
      name,database.prepare(`SELECT row_index,security_id,firm_id,as_of_ms,as_of_month,observed_at_ms,label,benchmark_score,safety_pass,chronology_partition,is_issuer_holdout,${projectionFeatureNames.map((_,index)=>`feature_${index}`).join(',')} FROM panel_rows WHERE ${where} AND row_index>? ORDER BY row_index LIMIT ?`),
    ])):null;
    const medianQueries=projectionFeatureNames?new Map(['train','firmTrain'].map(partition=>[partition,projectionFeatureNames.map((_,index)=>({
      count:database.prepare(`SELECT COUNT(*) AS count FROM panel_rows WHERE ${projectedPartitionWhere[partition]} AND feature_${index} IS NOT NULL`),
      value:database.prepare(`SELECT feature_${index} AS value FROM panel_rows WHERE ${projectedPartitionWhere[partition]} AND feature_${index} IS NOT NULL ORDER BY feature_${index},row_index LIMIT 1 OFFSET ?`),
    }))])):null;
    const foldMedianQueries=projectionFeatureNames?projectionFeatureNames.map((_,index)=>({
      count:database.prepare(`SELECT COUNT(*) AS count FROM panel_rows WHERE status='VALID' AND safety_pass=1 AND as_of_ms<=? AND observed_at_ms<=? AND feature_${index} IS NOT NULL`),
      value:database.prepare(`SELECT feature_${index} AS value FROM panel_rows WHERE status='VALID' AND safety_pass=1 AND as_of_ms<=? AND observed_at_ms<=? AND feature_${index} IS NOT NULL ORDER BY feature_${index},row_index LIMIT 1 OFFSET ?`),
    })):null;
    const projectionCountsSql=projectionFeatureNames?`SELECT COUNT(*) AS rows,
      COUNT(security_id) AS securityIdRows,COUNT(firm_id) AS firmIdRows,
      COUNT(as_of_ms) AS asOfRows,COUNT(observed_at_ms) AS observedAtRows,
      COUNT(label) AS labeledRows,SUM(CASE WHEN label=1 THEN 1 ELSE 0 END) AS positiveRows,
      SUM(CASE WHEN label=0 THEN 1 ELSE 0 END) AS negativeRows,COUNT(benchmark_score) AS benchmarkRows,
      SUM(CASE WHEN safety_pass=1 THEN 1 ELSE 0 END) AS safetyPassRows,
      SUM(CASE WHEN safety_pass=0 THEN 1 ELSE 0 END) AS safetyFailRows,
      COUNT(DISTINCT as_of_month) AS distinctMonths,
      ${projectionFeatureNames.map((_,index)=>`COUNT(feature_${index}) AS feature_${index}`).join(',')}
      FROM panel_rows`:null;
    const projectionCounts=projectionCountsSql?database.prepare(projectionCountsSql):null;

    const ensureOpen=()=>{if(closed)throw new Error('Opportunity panel store is closed');};
    const bumpPartitionVersion=()=>{
      if(!partitionMetadata)return;
      partitionVersion++;
      partitionMetadata={...partitionMetadata,version:partitionVersion};
    };
    const store={
      directory,
      databasePath,
      limits,
      get ingested(){return ingested;},
      get metadata(){return metadata?{...metadata}:null;},
      get projectionFeatureNames(){return projectionFeatureNames?[...projectionFeatureNames]:null;},
      get partitionMetadata(){return partitionMetadata?{...partitionMetadata}:null;},
      async ingestJsonl(inputPath){
        ensureOpen();
        if(ingested)throw new Error('Opportunity panel store accepts one JSONL ingestion');
        const input=await assertInputFile(inputPath,limits.maxBytes);
        const digest=createHash('sha256'),buffer=Buffer.alloc(64*1024);
        let bytes=0,lineNumber=0,rowCount=0,pending=[],pendingBytes=0,batchCount=0;
        let transaction=false;
        const commitBatch=async()=>{
          if(!transaction)return;
          database.exec('COMMIT');transaction=false;batchCount=0;
          const used=await directoryBytes(directory);
          if(used>limits.maxTempBytes)throw fail('RESOURCE_LIMIT',`panel-store temporary files exceed ${limits.maxTempBytes} bytes`);
        };
        const startBatch=()=>{if(!transaction){database.exec('BEGIN IMMEDIATE');transaction=true;}};
        const insertLine=async(lineBytes)=>{
          lineNumber+=1;
          if(lineBytes.length>limits.maxRecordBytes)throw fail('RESOURCE_LIMIT',`panel JSONL line ${lineNumber} exceeds ${limits.maxRecordBytes} bytes`);
          const parsed=parseJsonLine(lineBytes,lineNumber);
          if(!parsed)return;
          if(rowCount>=limits.maxRows)throw fail('RESOURCE_LIMIT',`panel JSONL input exceeds ${limits.maxRows} rows`);
          const projected=projectionFeatureNames?validateProjection(await projectRow(parsed.value,rowCount),rowCount,projectionFeatureNames):null;
          startBatch();
          try{
            const values=projected
              ?[projected.securityId,projected.firmId,projected.asOfMs,projected.asOfMonth,projected.observedAtMs,projected.label,projected.benchmarkScore,projected.safetyPass,...projected.features]
              :projectionColumns.map(()=>null);
            insert.run(rowCount,parsed.line,...values);
          }
          catch(error){
            if(error?.errcode===13||/SQLITE_FULL|database or disk is full/i.test(String(error?.message)))throw fail('RESOURCE_LIMIT',`panel-store temporary files exceed ${limits.maxTempBytes} bytes`);
            throw error;
          }
          rowCount+=1;batchCount+=1;
          if(batchCount>=limits.batchRows)await commitBatch();
          if(transaction&&await directoryBytes(directory)>limits.maxTempBytes)throw fail('RESOURCE_LIMIT',`panel-store temporary files exceed ${limits.maxTempBytes} bytes`);
        };
        const persistTail=piece=>{if(piece.length){pending.push(Buffer.from(piece));pendingBytes+=piece.length;}};
        const consumePiece=async piece=>{
          if(pendingBytes+piece.length>limits.maxRecordBytes)throw fail('RESOURCE_LIMIT',`panel JSONL line ${lineNumber+1} exceeds ${limits.maxRecordBytes} bytes`);
          let lineBytes;
          if(pending.length){pendingBytes+=piece.length;pending.push(Buffer.from(piece));lineBytes=Buffer.concat(pending,pendingBytes);}
          else lineBytes=piece;
          await insertLine(lineBytes);
          pending=[];pendingBytes=0;
        };
        try{
          for(;;){
            const {bytesRead}=await input.handle.read(buffer,0,buffer.length,null);
            if(!bytesRead)break;
            const chunk=buffer.subarray(0,bytesRead);
            bytes+=bytesRead;
            if(bytes>limits.maxBytes)throw fail('RESOURCE_LIMIT',`panel JSONL input exceeds ${limits.maxBytes} bytes`);
            digest.update(chunk);
            let start=0;
            for(let index=0;index<chunk.length;index++)if(chunk[index]===0x0a){
              await consumePiece(chunk.subarray(start,index));
              start=index+1;
            }
            if(start<chunk.length)persistTail(chunk.subarray(start));
          }
          if(pendingBytes||pending.length){
            const lineBytes=Buffer.concat(pending,pendingBytes);
            pending=[];pendingBytes=0;
            await insertLine(lineBytes);
          }
          await commitBatch();
          const after=await input.handle.stat({bigint:true});
          const afterPath=await fs.lstat(input.absolute,{bigint:true});
          if(afterPath.isSymbolicLink()||!afterPath.isFile()||after.size!==BigInt(bytes)||after.size!==input.opened.size
            ||after.dev!==input.opened.dev||after.ino!==input.opened.ino||after.mtimeNs!==input.opened.mtimeNs||after.ctimeNs!==input.opened.ctimeNs
            ||afterPath.dev!==input.opened.dev||afterPath.ino!==input.opened.ino||afterPath.mtimeNs!==input.opened.mtimeNs||afterPath.ctimeNs!==input.opened.ctimeNs)throw new Error('panel JSONL input changed while being ingested');
          if(BigInt(bytes)!==input.before.size)throw new Error('panel JSONL input size changed while being ingested');
          metadata={sha256:digest.digest('hex'),bytes,rows:rowCount};
          for(const [key,value] of Object.entries(metadata))insertMetadata.run(key,String(value));
          ingested=true;
          const used=await directoryBytes(directory);
          if(used>limits.maxTempBytes)throw fail('RESOURCE_LIMIT',`panel-store temporary files exceed ${limits.maxTempBytes} bytes`);
          return {...metadata,tempBytes:used};
        }catch(error){
          if(transaction){try{database.exec('ROLLBACK');}catch{}transaction=false;}
          database.exec('DELETE FROM panel_rows; DELETE FROM panel_metadata;');
          metadata=null;ingested=false;
          throw error;
        }finally{await input.handle.close();}
      },
      async setRowDiagnosticsBatch(entries){
        ensureOpen();
        if(!ingested)throw new Error('panel JSONL must be ingested before row diagnostics are written');
        if(activeDiagnosticSink)throw new Error('panel diagnostic sink is active');
        if(activeRowSidecarSink)throw new Error('panel row-sidecar sink is active');
        if(activePartitionSink)throw new Error('panel partition sink is active');
        const updates=validateDiagnosticsBatch(entries,metadata,limits);
        if(!updates.length)return {updated:0,tempBytes:null};
        const previous=updates.map(({index})=>({index,...getDiagnostics.get(index)}));
        database.exec('BEGIN IMMEDIATE');
        try{
          for(const {index,status,errorsJson} of updates){
            const result=updateStatus.run(status,errorsJson,index);
            if(result.changes!==1)throw new Error(`panel row ${index} was not updated exactly once`);
          }
          database.exec('COMMIT');
        }catch(error){try{database.exec('ROLLBACK');}catch{}throw error;}
        const used=await directoryBytes(directory);
        if(used>limits.maxTempBytes){
          try{
            database.exec('BEGIN IMMEDIATE');
            for(const old of previous){
              const result=updateStatus.run(old.status,old.errors_json,old.index);
              if(result.changes!==1)throw new Error(`panel row ${old.index} could not be restored after a temporary-storage limit`);
            }
            database.exec('COMMIT');
          }catch(rollbackError){try{database.exec('ROLLBACK');}catch{}throw Object.assign(fail('RESOURCE_LIMIT',`panel-store temporary files exceed ${limits.maxTempBytes} bytes; diagnostic update committed but compensating rollback failed: ${rollbackError instanceof Error?rollbackError.message:String(rollbackError)}`),{committed:true,cause:rollbackError});}
          throw fail('RESOURCE_LIMIT',`panel-store temporary files exceed ${limits.maxTempBytes} bytes; diagnostic batch was restored`);
        }
        bumpPartitionVersion();
        return {updated:updates.length,tempBytes:used};
      },
      async setRowDiagnostics(index,diagnostics={}){
        await store.setRowDiagnosticsBatch([{index,...diagnostics}]);
      },
      createDiagnosticSink(){
        ensureOpen();
        if(!ingested)throw new Error('panel JSONL must be ingested before a diagnostic sink is created');
        const state={phase:'IDLE',expectedRowCount:null,nextWriteId:0,busy:false};
        const requireActive=()=>{
          ensureOpen();
          if(activeDiagnosticSink!==state||state.phase!=='STAGING')throw new Error('panel diagnostic sink has no active staging transaction');
          if(state.busy)throw new Error('panel diagnostic sink operation is already in progress');
        };
        const release=phase=>{state.phase=phase;state.expectedRowCount=null;state.busy=false;activeDiagnosticSink=null;};
        return {
          async begin({expectedRowCount}={}){
            ensureOpen();
            if(state.phase==='STAGING'||state.busy)throw new Error('panel diagnostic sink transaction is already active');
            if(activeDiagnosticSink)throw new Error('another panel diagnostic sink is active');
            if(activeRowSidecarSink)throw new Error('another panel row-sidecar sink is active');
            if(activePartitionSink)throw new Error('another panel partition sink is active');
            if(!Number.isSafeInteger(expectedRowCount)||expectedRowCount<0||expectedRowCount!==metadata.rows)throw new Error(`panel diagnostic sink expected row count must equal ingested panel count ${metadata.rows}`);
            database.exec('BEGIN IMMEDIATE');
            try{deleteDiagnosticStage.run();database.exec('COMMIT');}
            catch(error){try{database.exec('ROLLBACK');}catch{}throw error;}
            state.phase='STAGING';state.expectedRowCount=expectedRowCount;state.nextWriteId=0;activeDiagnosticSink=state;
          },
          async writeBatch(entries){
            requireActive();
            if(!Array.isArray(entries))throw new TypeError('panel diagnostic batch must be an array');
            if(!entries.length)return {written:0,tempBytes:null};
            state.busy=true;
            const seen=new Set();
            try{
              for(let start=0;start<entries.length;start+=limits.batchRows){
                const chunk=entries.slice(start,start+limits.batchRows);
                const validated=validateDiagnosticsBatch(chunk,metadata,limits);
                for(const row of validated){
                  if(seen.has(row.index))throw new TypeError(`panel diagnostic batch contains duplicate row index ${row.index}`);
                  seen.add(row.index);
                }
              }
              const writeId=++state.nextWriteId;
              database.exec('BEGIN IMMEDIATE');
              try{
                for(let start=0;start<entries.length;start+=limits.batchRows){
                  const validated=validateDiagnosticsBatch(entries.slice(start,start+limits.batchRows),metadata,limits);
                  for(const row of validated)insertDiagnosticStage.run(row.index,row.status,row.errorsJson,writeId);
                }
                database.exec('COMMIT');
              }catch(error){
                try{database.exec('ROLLBACK');}catch{}
                if(isSqliteFull(error))throw Object.assign(fail('RESOURCE_LIMIT',`panel-store temporary files exceed ${limits.maxTempBytes} bytes`),{cause:error});
                throw error;
              }
              const used=await directoryBytes(directory);
              if(used>limits.maxTempBytes){
                database.exec('BEGIN IMMEDIATE');
                try{deleteDiagnosticStageByWrite.run(writeId);database.exec('COMMIT');}
                catch(error){try{database.exec('ROLLBACK');}catch{}throw Object.assign(fail('RESOURCE_LIMIT',`panel-store temporary files exceed ${limits.maxTempBytes} bytes; stage cleanup failed: ${error instanceof Error?error.message:String(error)}`),{cause:error});}
                throw fail('RESOURCE_LIMIT',`panel-store temporary files exceed ${limits.maxTempBytes} bytes; diagnostic batch was discarded`);
              }
              return {written:entries.length,tempBytes:used};
            }finally{state.busy=false;}
          },
          async commit(){
            requireActive();state.busy=true;
            try{
              const staged=diagnosticStageCounts.get();
              if(staged.rows!==state.expectedRowCount
                ||(state.expectedRowCount>0&&(staged.firstIndex!==0||staged.lastIndex!==state.expectedRowCount-1))){
                throw new Error(`panel diagnostic stage has ${staged.rows} rows; expected contiguous indices 0..${state.expectedRowCount-1}`);
              }
              const committedRows=state.expectedRowCount;
              const stagedBytes=await directoryBytes(directory);
              if(stagedBytes>limits.maxTempBytes)throw fail('RESOURCE_LIMIT',`panel-store temporary files exceed ${limits.maxTempBytes} bytes`);
              database.exec('BEGIN IMMEDIATE');
              try{
                const result=database.prepare(`UPDATE panel_rows SET
                  status=(SELECT diagnostic_stage.status FROM diagnostic_stage WHERE diagnostic_stage.row_index=panel_rows.row_index),
                  errors_json=(SELECT diagnostic_stage.errors_json FROM diagnostic_stage WHERE diagnostic_stage.row_index=panel_rows.row_index)
                  WHERE row_index IN (SELECT row_index FROM diagnostic_stage)`).run();
                if(result.changes!==state.expectedRowCount)throw new Error(`panel diagnostic commit updated ${result.changes} rows; expected ${state.expectedRowCount}`);
                deleteDiagnosticStage.run();
                database.exec('COMMIT');
              }catch(error){
                try{database.exec('ROLLBACK');}catch{}
                if(isSqliteFull(error))throw Object.assign(fail('RESOURCE_LIMIT',`panel-store temporary files exceed ${limits.maxTempBytes} bytes`),{cause:error});
                throw error;
              }
              bumpPartitionVersion();
              release('COMMITTED');
              return {committed:committedRows,tempBytes:stagedBytes};
            }finally{state.busy=false;}
          },
          async rollback(){
            ensureOpen();
            if(state.busy)throw new Error('cannot roll back while a panel diagnostic sink operation is in progress');
            if(activeDiagnosticSink!==state)return {rolledBack:0};
            const staged=diagnosticStageCounts.get().rows;
            database.exec('BEGIN IMMEDIATE');
            try{deleteDiagnosticStage.run();database.exec('COMMIT');}
            catch(error){try{database.exec('ROLLBACK');}catch{}throw error;}
            release('ROLLED_BACK');
            return {rolledBack:staged};
          },
        };
      },
      createPartitionSink(){
        ensureOpen();
        if(!ingested)throw new Error('panel JSONL must be ingested before a partition sink is created');
        const state={phase:'IDLE',expectedRowCount:null,expectedSha256:null,nextIndex:0,nextWriteId:0,hasher:null,busy:false};
        const requireActive=()=>{
          ensureOpen();
          if(activePartitionSink!==state||state.phase!=='STAGING')throw new Error('panel partition sink has no active staging transaction');
          if(state.busy)throw new Error('panel partition sink operation is already in progress');
        };
        const release=phase=>{state.phase=phase;state.expectedRowCount=null;state.expectedSha256=null;state.hasher=null;state.busy=false;activePartitionSink=null;};
        return {
          async begin({expectedRowCount,expectedSha256}={}){
            ensureOpen();
            if(state.phase==='STAGING'||state.busy)throw new Error('panel partition sink transaction is already active');
            if(activePartitionSink||activeDiagnosticSink||activeRowSidecarSink)throw new Error('another panel sink is active');
            if(!Number.isSafeInteger(expectedRowCount)||expectedRowCount<0||expectedRowCount!==metadata.rows)throw new Error(`panel partition sink expected row count must equal ingested panel count ${metadata.rows}`);
            if(typeof expectedSha256!=='string'||!/^[a-f0-9]{64}$/i.test(expectedSha256))throw new TypeError('panel partition sink expectedSha256 must be a SHA-256 digest');
            database.exec('BEGIN IMMEDIATE');
            try{deletePartitionStage.run();database.exec('COMMIT');}
            catch(error){try{database.exec('ROLLBACK');}catch{}throw error;}
            state.phase='STAGING';state.expectedRowCount=expectedRowCount;state.expectedSha256=expectedSha256.toLowerCase();state.nextIndex=0;state.nextWriteId=0;state.hasher=createOpportunityPartitionAssignmentHasher();activePartitionSink=state;
          },
          async writeBatch(entries){
            requireActive();
            if(!Array.isArray(entries))throw new TypeError('partition assignment batch must be an array');
            if(!entries.length)return {written:0,nextIndex:state.nextIndex};
            if(entries.length>state.expectedRowCount-state.nextIndex)throw new Error('partition assignment batch exceeds expected row count');
            state.busy=true;
            try{
              const firstIndex=state.nextIndex;
              for(let offset=0;offset<entries.length;offset++)normalizePartitionAssignment(entries[offset],firstIndex+offset);
              const hasherCheckpoint=state.hasher.checkpoint();
              const writeId=++state.nextWriteId;
              database.exec('BEGIN IMMEDIATE');
              try{
                for(let start=0;start<entries.length;start+=limits.batchRows){
                  const end=Math.min(entries.length,start+limits.batchRows);
                  for(let offset=start;offset<end;offset++){
                    const assignment=normalizePartitionAssignment(entries[offset],firstIndex+offset);
                    insertPartitionStage.run(assignment.index,assignment.chronology,Number(assignment.isIssuerHoldout),writeId);
                    state.hasher.update(assignment);
                  }
                }
                database.exec('COMMIT');
              }catch(error){
                try{database.exec('ROLLBACK');}catch{}
                hasherCheckpoint.restore();
                if(isSqliteFull(error))throw Object.assign(fail('RESOURCE_LIMIT',`panel-store temporary files exceed ${limits.maxTempBytes} bytes`),{cause:error});
                throw error;
              }
              const used=await directoryBytes(directory);
              if(used>limits.maxTempBytes){
                database.exec('BEGIN IMMEDIATE');
                try{deletePartitionStageByWrite.run(writeId);database.exec('COMMIT');}
                catch(error){try{database.exec('ROLLBACK');}catch{}throw Object.assign(fail('RESOURCE_LIMIT',`panel-store temporary files exceed ${limits.maxTempBytes} bytes; partition stage cleanup failed: ${error instanceof Error?error.message:String(error)}`),{cause:error});}
                hasherCheckpoint.restore();
                throw fail('RESOURCE_LIMIT',`panel-store temporary files exceed ${limits.maxTempBytes} bytes; partition batch was discarded`);
              }
              state.nextIndex+=entries.length;
              return {written:entries.length,nextIndex:state.nextIndex,tempBytes:used};
            }finally{state.busy=false;}
          },
          async commit(){
            requireActive();state.busy=true;
            try{
              const staged=partitionStageCounts.get();
              if(state.nextIndex!==state.expectedRowCount||staged.rows!==state.expectedRowCount
                ||(state.expectedRowCount>0&&(staged.firstIndex!==0||staged.lastIndex!==state.expectedRowCount-1))){
                throw new Error(`panel partition stage has ${staged.rows} rows; expected ${state.expectedRowCount} contiguous ordered indices 0..${state.expectedRowCount-1}`);
              }
              const digest=state.hasher.finish();
              if(digest.rows!==state.expectedRowCount||digest.sha256!==state.expectedSha256)throw new Error('panel partition assignment digest or row count does not match the expected manifest');
              const ineligible=partitionEligibleRows.get().count;
              if(ineligible>0)throw new Error(`panel partition assignment cannot place ${ineligible} row(s) with TRAIN/VALIDATION/TEST status unless row status is VALID and safety_pass is exactly 1`);
              const stagedBytes=await directoryBytes(directory);
              if(stagedBytes>limits.maxTempBytes)throw fail('RESOURCE_LIMIT',`panel-store temporary files exceed ${limits.maxTempBytes} bytes`);
              database.exec('BEGIN IMMEDIATE');
              try{
                const result=database.prepare(`UPDATE panel_rows SET
                  chronology_partition=(SELECT partition_stage.chronology FROM partition_stage WHERE partition_stage.row_index=panel_rows.row_index),
                  is_issuer_holdout=(SELECT partition_stage.is_issuer_holdout FROM partition_stage WHERE partition_stage.row_index=panel_rows.row_index)
                  WHERE row_index IN (SELECT row_index FROM partition_stage)`).run();
                if(result.changes!==state.expectedRowCount)throw new Error(`panel partition commit published ${result.changes} assignments; expected ${state.expectedRowCount}`);
                deletePartitionStage.run();
                database.exec('COMMIT');
              }catch(error){
                try{database.exec('ROLLBACK');}catch{}
                if(isSqliteFull(error))throw Object.assign(fail('RESOURCE_LIMIT',`panel-store temporary files exceed ${limits.maxTempBytes} bytes`),{cause:error});
                throw error;
              }
              partitionVersion++;
              partitionMetadata={rows:digest.rows,sha256:digest.sha256,version:partitionVersion};
              release('COMMITTED');
              return {committed:digest.rows,sha256:digest.sha256,version:partitionVersion,tempBytes:stagedBytes};
            }finally{state.busy=false;}
          },
          async rollback(){
            ensureOpen();
            if(state.busy)throw new Error('cannot roll back while a panel partition sink operation is in progress');
            if(activePartitionSink!==state)return {rolledBack:0};
            const staged=partitionStageCounts.get().rows;
            database.exec('BEGIN IMMEDIATE');
            try{deletePartitionStage.run();database.exec('COMMIT');}
            catch(error){try{database.exec('ROLLBACK');}catch{}throw error;}
            release('ROLLED_BACK');
            return {rolledBack:staged};
          },
        };
      },
      createRowSidecarSink({artifactId,expectedRowCount,maxRecordBytes=limits.maxRecordBytes}={}){
        ensureOpen();
        if(!ingested)throw new Error('panel JSONL must be ingested before a row-sidecar sink is created');
        validateSidecarArtifactId(artifactId);
        if(!Number.isSafeInteger(expectedRowCount)||expectedRowCount<0||expectedRowCount!==metadata.rows)throw new Error(`row-sidecar sink expected row count must equal ingested panel count ${metadata.rows}`);
        if(!Number.isSafeInteger(maxRecordBytes)||maxRecordBytes<1||maxRecordBytes>limits.maxRecordBytes)throw new TypeError(`row-sidecar maxRecordBytes must be from 1 to ${limits.maxRecordBytes}`);
        const state={phase:'IDLE',nextIndex:0,batchCount:0,busy:false,transaction:false};
        const requireActive=()=>{
          ensureOpen();
          if(activeRowSidecarSink!==state||state.phase!=='STAGING')throw new Error('row-sidecar sink has no active staging transaction');
          if(state.busy)throw new Error('row-sidecar sink operation is already in progress');
        };
        const release=phase=>{state.phase=phase;state.busy=false;state.transaction=false;state.batchCount=0;activeRowSidecarSink=null;};
        const flushStage=async()=>{
          if(state.transaction){database.exec('COMMIT');state.transaction=false;state.batchCount=0;}
          const used=await directoryBytes(directory);
          if(used>limits.maxTempBytes)throw fail('RESOURCE_LIMIT',`panel-store temporary files exceed ${limits.maxTempBytes} bytes`);
          return used;
        };
        return {
          async begin(){
            ensureOpen();
            if(state.phase==='STAGING'||state.busy)throw new Error('row-sidecar sink transaction is already active');
            if(activeRowSidecarSink||activeDiagnosticSink||activePartitionSink)throw new Error('another panel diagnostic, partition, or row-sidecar sink is active');
            database.exec('BEGIN IMMEDIATE');
            try{deleteSidecarStage.run(artifactId);database.exec('COMMIT');}
            catch(error){try{database.exec('ROLLBACK');}catch{}throw error;}
            state.phase='STAGING';state.nextIndex=0;state.batchCount=0;state.transaction=false;activeRowSidecarSink=state;
          },
          async writeRecord(index,record){
            requireActive();
            if(!Number.isSafeInteger(index)||index<0||index>=expectedRowCount)throw new RangeError(`row sidecar index ${index} is out of range 0..${expectedRowCount-1}`);
            if(index!==state.nextIndex)throw new TypeError(`row-sidecar records must be contiguous and ordered; expected index ${state.nextIndex}, received ${index}`);
            const recordJson=serializeSidecarRecord(record,index,maxRecordBytes);
            state.busy=true;
            try{
              if(!state.transaction){database.exec('BEGIN IMMEDIATE');state.transaction=true;}
              insertSidecarStage.run(artifactId,index,recordJson);
              state.nextIndex++;state.batchCount++;
              if(state.batchCount>=limits.batchRows){
                try{await flushStage();}
                catch(error){
                  if(state.transaction){try{database.exec('ROLLBACK');}catch{}state.transaction=false;}
                  if(isSqliteFull(error))throw Object.assign(fail('RESOURCE_LIMIT',`panel-store temporary files exceed ${limits.maxTempBytes} bytes`),{cause:error});
                  throw error;
                }
              }
              return {written:1,nextIndex:state.nextIndex};
            }catch(error){
              if(state.transaction){try{database.exec('ROLLBACK');}catch{}state.transaction=false;state.batchCount=0;}
              if(isSqliteFull(error))throw Object.assign(fail('RESOURCE_LIMIT',`panel-store temporary files exceed ${limits.maxTempBytes} bytes`),{cause:error});
              throw error;
            }finally{state.busy=false;}
          },
          async commit(){
            requireActive();state.busy=true;
            try{
              if(state.nextIndex!==expectedRowCount)throw new Error(`row-sidecar stage has ${state.nextIndex} rows; expected ${expectedRowCount} contiguous indices 0..${expectedRowCount-1}`);
              await flushStage();
              const staged=countSidecarStage.get(artifactId);
              if(staged.rows!==expectedRowCount||(expectedRowCount>0&&(staged.firstIndex!==0||staged.lastIndex!==expectedRowCount-1)))throw new Error(`row-sidecar stage has ${staged.rows} rows; expected contiguous indices 0..${expectedRowCount-1}`);
              database.exec('BEGIN IMMEDIATE');
              try{
                deleteSidecarRows.run(artifactId);
                const result=database.prepare(`INSERT INTO row_sidecars(artifact_id,row_index,record_json)
                  SELECT artifact_id,row_index,record_json FROM row_sidecars_stage WHERE artifact_id=?`).run(artifactId);
                if(result.changes!==expectedRowCount)throw new Error(`row-sidecar commit published ${result.changes} records; expected ${expectedRowCount}`);
                deleteSidecarStage.run(artifactId);
                database.exec('COMMIT');
              }catch(error){try{database.exec('ROLLBACK');}catch{}if(isSqliteFull(error))throw Object.assign(fail('RESOURCE_LIMIT',`panel-store temporary files exceed ${limits.maxTempBytes} bytes`),{cause:error});throw error;}
              const used=await directoryBytes(directory);
              if(used>limits.maxTempBytes)throw fail('RESOURCE_LIMIT',`panel-store temporary files exceed ${limits.maxTempBytes} bytes`);
              release('COMMITTED');
              return {committed:expectedRowCount,tempBytes:used};
            }finally{state.busy=false;}
          },
          async rollback(){
            ensureOpen();
            if(state.busy)throw new Error('cannot roll back while a row-sidecar sink operation is in progress');
            if(activeRowSidecarSink!==state)return {rolledBack:0};
            const written=state.nextIndex;
            if(state.transaction){try{database.exec('ROLLBACK');}catch{}state.transaction=false;}
            const staged=countSidecarStage.get(artifactId).rows;
            database.exec('BEGIN IMMEDIATE');
            try{deleteSidecarStage.run(artifactId);database.exec('COMMIT');}
            catch(error){try{database.exec('ROLLBACK');}catch{}throw error;}
            release('ROLLED_BACK');
            return {rolledBack:Math.max(staged,written)};
          },
        };
      },
      getRowSidecar(artifactId,index){
        ensureOpen();validateSidecarArtifactId(artifactId);
        if(!Number.isSafeInteger(index)||index<0)throw new RangeError('row-sidecar index must be a non-negative safe integer');
        const row=getSidecar.get(artifactId,index);
        return row?JSON.parse(row.record_json):null;
      },
      async *replayRowSidecars(artifactId,{batchRows=limits.batchRows,onRecord}={}){
        ensureOpen();validateSidecarArtifactId(artifactId);
        if(!Number.isSafeInteger(batchRows)||batchRows<1||batchRows>4096)throw new TypeError('sidecar replay batchRows must be from 1 to 4096');
        if(onRecord!==undefined&&typeof onRecord!=='function')throw new TypeError('sidecar replay onRecord must be a function');
        const published=countSidecar.get(artifactId);
        if(published.rows===0)return;
        if(published.firstIndex!==0||published.lastIndex!==published.rows-1)throw new Error(`published ${artifactId} sidecar is not contiguous from index 0`);
        let after=-1,replayed=0;
        for(;;){
          const batch=readSidecarBatch.all(artifactId,after,batchRows);
          if(!batch.length)break;
          for(const stored of batch){
            if(stored.row_index!==after+1)throw new Error(`published ${artifactId} sidecar has a missing record before index ${stored.row_index}`);
            const record=JSON.parse(stored.record_json);
            if(onRecord)await onRecord(stored.row_index,record);
            after=stored.row_index;replayed++;
            yield {index:stored.row_index,record};
          }
        }
        if(replayed!==published.rows)throw new Error(`published ${artifactId} sidecar replay returned ${replayed} of ${published.rows} records`);
      },
      getRowDiagnostics(index){
        ensureOpen();
        const row=getStatus.get(index);
        return row?{status:row.status,errors:JSON.parse(row.errors_json)}:null;
      },
      getRowStatus(index){
        ensureOpen();
        return getStatus.get(index)?.status??null;
      },
      aggregateCounts(){
        ensureOpen();
        const counts=Object.fromEntries(statusCounts.all().map(row=>[row.status,row.count]));
        return {rows:ingested?metadata.rows:0,bytes:metadata?.bytes??0,sha256:metadata?.sha256??null,statusCounts:counts};
      },
      aggregateProjection(){
        ensureOpen();
        if(!ingested)throw new Error('panel JSONL must be ingested before projection aggregates are read');
        if(!projectionCounts)throw new Error('panel projection was not configured');
        const result=projectionCounts.get();
        const count=name=>Number(result[name]??0);
        return {
          rows:count('rows'),securityIdRows:count('securityIdRows'),firmIdRows:count('firmIdRows'),
          asOfRows:count('asOfRows'),observedAtRows:count('observedAtRows'),labeledRows:count('labeledRows'),
          positiveRows:count('positiveRows'),negativeRows:count('negativeRows'),benchmarkRows:count('benchmarkRows'),
          safetyPassRows:count('safetyPassRows'),safetyFailRows:count('safetyFailRows'),distinctMonths:count('distinctMonths'),
          featureCoverage:Object.fromEntries(projectionFeatureNames.map((name,index)=>{
            const observedRows=count(`feature_${index}`);
            return [name,{observedRows,coverage:metadata?.rows?observedRows/metadata.rows:0}];
          })),
        };
      },
      projectedUpperMedians({partition='train',asOfCutoffMs,observedAtCutoffMs}={}){
        ensureOpen();
        if(!ingested)throw new Error('panel JSONL must be ingested before feature order statistics are read');
        if(!medianQueries)throw new Error('panel projection was not configured');
        if(asOfCutoffMs!==undefined||observedAtCutoffMs!==undefined){
          if(!Number.isSafeInteger(asOfCutoffMs)||!Number.isSafeInteger(observedAtCutoffMs)||!foldMedianQueries)throw new TypeError('rolling-fold median cutoffs must be safe integer timestamps');
          if(!partitionMetadata)throw new Error('panel partitions are not yet published');
          return Object.fromEntries(projectionFeatureNames.map((name,index)=>{
            const queries=foldMedianQueries[index],count=queries.count.get(asOfCutoffMs,observedAtCutoffMs).count;
            if(!count)return [name,null];
            return [name,queries.value.get(asOfCutoffMs,observedAtCutoffMs,Math.floor(count/2)).value];
          }));
        }
        if(!medianQueries.has(partition))throw new TypeError('upper medians are available only for train or firmTrain fit partitions');
        if(!partitionMetadata)throw new Error('panel partitions are not yet published');
        return Object.fromEntries(projectionFeatureNames.map((name,index)=>{
          const queries=medianQueries.get(partition)[index];
          const count=queries.count.get().count;
          if(!count)return [name,null];
          return [name,queries.value.get(Math.floor(count/2)).value];
        }));
      },
      async *replayRows({batchRows=limits.batchRows,partition}={}){
        ensureOpen();
        if(!ingested)throw new Error('panel JSONL must be ingested before rows are replayed');
        if(!Number.isSafeInteger(batchRows)||batchRows<1||batchRows>4096)throw new TypeError('replay batchRows must be from 1 to 4096');
        if(partition!==undefined&&!rowPartitionReads.has(partition))throw new TypeError('row replay partition must be train, validation, test, firmTrain, firmValidation, or firmTest');
        let after=-1;
        const read=partition===undefined?readBatch:rowPartitionReads.get(partition);
        for(;;){
          const batch=read.all(after,batchRows);
          if(!batch.length)return;
          for(const stored of batch){
            after=stored.row_index;
            yield {index:stored.row_index,row:JSON.parse(stored.raw_json),status:stored.status,errors:JSON.parse(stored.errors_json)};
          }
        }
      },
      async *replayProjectedRows({batchRows=limits.batchRows,partition,asOfCutoffMs,observedAtCutoffMs}={}){
        ensureOpen();
        if(!ingested)throw new Error('panel JSONL must be ingested before projected rows are replayed');
        if(!projectedReadBatch)throw new Error('panel projection was not configured');
        if(!Number.isSafeInteger(batchRows)||batchRows<1||batchRows>4096)throw new TypeError('replay batchRows must be from 1 to 4096');
        const hasFoldCutoff=asOfCutoffMs!==undefined||observedAtCutoffMs!==undefined;
        if(hasFoldCutoff&&(!Number.isSafeInteger(asOfCutoffMs)||!Number.isSafeInteger(observedAtCutoffMs)||partition!==undefined))throw new TypeError('rolling-fold replay requires both safe integer cutoffs and cannot combine a partition');
        if(partition!==undefined&&(!projectedPartitionReads||!projectedPartitionReads.has(partition)))throw new TypeError('projected partition must be train, validation, test, firmTrain, firmValidation, or firmTest');
        if(partition!==undefined&&!partitionMetadata)throw new Error('panel partitions are not yet published');
        if(hasFoldCutoff&&!partitionMetadata)throw new Error('panel partitions are not yet published');
        if(hasFoldCutoff&&!projectedFoldRead)throw new Error('panel projection was not configured');
        const read=hasFoldCutoff?projectedFoldRead:partition===undefined?projectedReadBatch:projectedPartitionReads.get(partition);
        let after=-1;
        for(;;){
          const batch=hasFoldCutoff?read.all(after,asOfCutoffMs,observedAtCutoffMs,batchRows):read.all(after,batchRows);
          if(!batch.length)return;
          for(const stored of batch){
            after=stored.row_index;
            yield {
              index:stored.row_index,
              securityId:stored.security_id,
              firmId:stored.firm_id,
              asOfMs:stored.as_of_ms,
              asOfMonth:stored.as_of_month,
              observedAtMs:stored.observed_at_ms,
              label:stored.label,
              benchmarkScore:stored.benchmark_score,
              safetyPass:stored.safety_pass===null?null:stored.safety_pass===1,
              chronology:stored.chronology_partition??null,
              isIssuerHoldout:stored.is_issuer_holdout===null?null:stored.is_issuer_holdout===1,
              features:projectionFeatureNames.map((_,index)=>stored[`feature_${index}`]),
            };
          }
        }
      },
      async cleanup(){
        if(closed)return;
        closed=true;
        try{database.close();}
        finally{await fs.rm(directory,{recursive:true,force:true});}
      },
    };
    return store;
  }catch(error){
    try{database?.close();}catch{}
    await fs.rm(directory,{recursive:true,force:true}).catch(()=>{});
    throw error;
  }
}
