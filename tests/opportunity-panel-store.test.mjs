import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {createOpportunityPanelStore,hashOpportunityPartitionAssignments} from '../research/opportunity-panel-store.mjs';
import {DatabaseSync} from 'node:sqlite';
import {validateOpportunityRowStream} from '../research/weight-lab.mjs';

const sha256=value=>createHash('sha256').update(value).digest('hex');

async function withRoot(callback){
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'opportunity-panel-store-test-'));
 try{return await callback(root);}finally{await fs.rm(root,{recursive:true,force:true});}
}

test('panel store streams exact byte/row limits, hashes raw bytes, and replays original row order',async()=>{
 await withRoot(async root=>{
  const input=path.join(root,'panel.jsonl');
  const content='{"symbol":"A"}\r\n\n{"symbol":"B","sequence":2}';
  await fs.writeFile(input,content);
  const maxLineBytes=Math.max(...content.split(/\r?\n/).filter(Boolean).map(line=>Buffer.byteLength(line)));
  const store=await createOpportunityPanelStore({tempRoot:root,limits:{maxBytes:Buffer.byteLength(content),maxRows:2,maxRecordBytes:maxLineBytes,maxTempBytes:16*1024*1024,batchRows:1}});
  try{
   const result=await store.ingestJsonl(input);
   assert.equal(result.sha256,sha256(content));assert.equal(result.bytes,Buffer.byteLength(content));assert.equal(result.rows,2);assert(result.tempBytes>0);
   const replay=[];for await(const entry of store.replayRows({batchRows:1}))replay.push(entry);
   assert.deepEqual(replay.map(entry=>[entry.index,entry.row,entry.status,entry.errors]),[
    [0,{symbol:'A'},'PENDING',[]],[1,{symbol:'B',sequence:2},'PENDING',[]],
   ]);
   assert.equal(store.metadata.sha256,sha256(content));
   assert.deepEqual(store.aggregateCounts(),{rows:2,bytes:Buffer.byteLength(content),sha256:sha256(content),statusCounts:{PENDING:2}});
  }finally{await store.cleanup();}
 });
});

test('panel store round-trips bounded per-row statuses and errors without retaining rows in memory',async()=>{
 await withRoot(async root=>{
  const input=path.join(root,'panel.jsonl');
  await fs.writeFile(input,Array.from({length:5},(_,index)=>JSON.stringify({sequence:index})).join('\n')+'\n');
  const store=await createOpportunityPanelStore({tempRoot:root,limits:{maxBytes:1024,maxRows:5,maxRecordBytes:128,maxTempBytes:16*1024*1024,batchRows:2,maxErrorsPerRow:2,maxDiagnosticBytesPerRow:128}});
  try{
   await store.ingestJsonl(input);
   await store.setRowDiagnostics(2,{status:'INVALID',errors:['feature source missing','تاريخ غير صالح']});
   assert.deepEqual(store.getRowDiagnostics(2),{status:'INVALID',errors:['feature source missing','تاريخ غير صالح']});
   assert.equal(store.getRowStatus(2),'INVALID');
   assert.equal(store.getRowStatus(99),null);
   assert.deepEqual(store.aggregateCounts().statusCounts,{INVALID:1,PENDING:4});
   const statuses=[];for await(const entry of store.replayRows())statuses.push([entry.index,entry.status,entry.errors]);
   assert.equal(statuses.length,5);assert.deepEqual(statuses[2],[2,'INVALID',['feature source missing','تاريخ غير صالح']]);
   await assert.rejects(()=>store.setRowDiagnostics(2,{status:'INVALID',errors:['a','b','c']}),/RESOURCE_LIMIT/);
   await assert.rejects(()=>store.setRowDiagnostics(2,{status:'UNKNOWN',errors:[]}),/status is invalid/);
  }finally{await store.cleanup();}
 });
});

test('panel store applies bounded diagnostic batches atomically and validates every row before writing',async()=>{
 await withRoot(async root=>{
  const input=path.join(root,'panel.jsonl');
  await fs.writeFile(input,Array.from({length:4},(_,index)=>JSON.stringify({sequence:index})).join('\n')+'\n');
  const store=await createOpportunityPanelStore({tempRoot:root,limits:{maxBytes:1024,maxRows:4,maxRecordBytes:128,maxTempBytes:16*1024*1024,batchRows:4,maxErrorsPerRow:2,maxDiagnosticBytesPerRow:64}});
  try{
   await store.ingestJsonl(input);
   assert.deepEqual(await store.setRowDiagnosticsBatch([]),{updated:0,tempBytes:null});
   const result=await store.setRowDiagnosticsBatch([
    {index:0,status:'VALID',errors:[]},
    {index:2,status:'EXCLUDED',errors:['out of universe']},
   ]);
   assert.equal(result.updated,2);assert(result.tempBytes>0);
   for(const invalid of [
    [{index:1},{index:1,status:'INVALID'}],
    [{index:4,status:'INVALID'}],
    [{index:1,status:'UNKNOWN'}],
    [{index:1,errors:['a','b','c']}],
    [{index:1,errors:['x'.repeat(70)]}],
    Array.from({length:5},(_,index)=>({index:index%4})),
   ])await assert.rejects(()=>store.setRowDiagnosticsBatch(invalid));
   assert.deepEqual(store.aggregateCounts().statusCounts,{EXCLUDED:1,PENDING:2,VALID:1});
   const replay=[];for await(const row of store.replayRows())replay.push([row.index,row.status,row.errors]);
   assert.deepEqual(replay,[[0,'VALID',[]],[1,'PENDING',[]],[2,'EXCLUDED',['out of universe']],[3,'PENDING',[]]]);
  }finally{await store.cleanup();}
 });
});

test('panel store rolls back the entire diagnostic batch on a SQLite update failure',async()=>{
 await withRoot(async root=>{
  const input=path.join(root,'panel.jsonl');
  await fs.writeFile(input,'{"sequence":0}\n{"sequence":1}\n');
  const store=await createOpportunityPanelStore({tempRoot:root,limits:{maxBytes:1024,maxRows:2,maxRecordBytes:128,maxTempBytes:16*1024*1024,batchRows:2}});
  let blocker;
  try{
   await store.ingestJsonl(input);
   blocker=new DatabaseSync(store.databasePath);
   blocker.exec("CREATE TRIGGER reject_censored BEFORE UPDATE ON panel_rows WHEN NEW.status='CENSORED' BEGIN SELECT RAISE(ABORT,'forced diagnostic failure'); END;");
   await assert.rejects(()=>store.setRowDiagnosticsBatch([
    {index:0,status:'VALID'},
    {index:1,status:'CENSORED'},
   ]),/forced diagnostic failure/);
   assert.deepEqual(store.aggregateCounts().statusCounts,{PENDING:2});
   const replay=[];for await(const row of store.replayRows())replay.push([row.status,row.errors]);
   assert.deepEqual(replay,[['PENDING',[]],['PENDING',[]]]);
  }finally{blocker?.close();await store.cleanup();}
 });
});

test('panel store preserves JSON records spanning multiple reusable read-buffer chunks',async()=>{
 await withRoot(async root=>{
  const input=path.join(root,'large-row.jsonl');
  const content=`${JSON.stringify({payload:'x'.repeat(70*1024)})}\n`;
  await fs.writeFile(input,content);
  const store=await createOpportunityPanelStore({tempRoot:root,limits:{maxBytes:Buffer.byteLength(content),maxRows:1,maxRecordBytes:Buffer.byteLength(content)-1,maxTempBytes:16*1024*1024}});
  try{
   const ingested=await store.ingestJsonl(input);const replay=[];for await(const row of store.replayRows())replay.push(row.row);
   assert.equal(ingested.rows,1);assert.equal(ingested.sha256,sha256(content));assert.equal(replay[0].payload.length,70*1024);
  }finally{await store.cleanup();}
 });
});

test('panel store rejects byte, row, record, malformed JSON, and symlink-root limits',async()=>{
 await withRoot(async root=>{
  const input=path.join(root,'panel.jsonl');
  await fs.writeFile(input,'{"x":1}\n{"x":2}\n');
  const tooManyBytes=await createOpportunityPanelStore({tempRoot:root,limits:{maxBytes:15,maxRows:4,maxRecordBytes:15,maxTempBytes:16*1024*1024}});
  try{await assert.rejects(()=>tooManyBytes.ingestJsonl(input),/RESOURCE_LIMIT: panel JSONL input exceeds 15 bytes/);}finally{await tooManyBytes.cleanup();}
  const tooManyRows=await createOpportunityPanelStore({tempRoot:root,limits:{maxBytes:128,maxRows:1,maxRecordBytes:64,maxTempBytes:16*1024*1024}});
  try{await assert.rejects(()=>tooManyRows.ingestJsonl(input),/RESOURCE_LIMIT: panel JSONL input exceeds 1 rows/);}finally{await tooManyRows.cleanup();}
  const longInput=path.join(root,'long.jsonl');await fs.writeFile(longInput,`${JSON.stringify({value:'x'.repeat(80)})}\n`);
  const tooLong=await createOpportunityPanelStore({tempRoot:root,limits:{maxBytes:256,maxRows:1,maxRecordBytes:32,maxTempBytes:16*1024*1024}});
  try{await assert.rejects(()=>tooLong.ingestJsonl(longInput),/RESOURCE_LIMIT: panel JSONL line 1 exceeds 32 bytes/);}finally{await tooLong.cleanup();}
  const malformed=path.join(root,'bad.jsonl');await fs.writeFile(malformed,'{"x":}\n');
  const invalid=await createOpportunityPanelStore({tempRoot:root,limits:{maxBytes:128,maxRows:1,maxRecordBytes:64,maxTempBytes:16*1024*1024}});
  try{await assert.rejects(()=>invalid.ingestJsonl(malformed),/panel JSONL line 1 is invalid JSON/);assert.equal(invalid.ingested,false);}finally{await invalid.cleanup();}
  const sourceLink=path.join(root,'panel-link.jsonl');await fs.symlink(input,sourceLink);
  const symlinkInput=await createOpportunityPanelStore({tempRoot:root,limits:{maxBytes:128,maxRows:1,maxRecordBytes:64,maxTempBytes:16*1024*1024}});
  try{await assert.rejects(()=>symlinkInput.ingestJsonl(sourceLink),/regular file, not a symlink/);}finally{await symlinkInput.cleanup();}
  const growth=path.join(root,'growth.jsonl');await fs.writeFile(growth,Array.from({length:100},(_,i)=>JSON.stringify({i,padding:'x'.repeat(900)})).join('\n')+'\n');
  const tempLimited=await createOpportunityPanelStore({tempRoot:root,limits:{maxBytes:128*1024,maxRows:100,maxRecordBytes:2048,maxTempBytes:256*1024,batchRows:1}});
  try{await assert.rejects(()=>tempLimited.ingestJsonl(growth),/RESOURCE_LIMIT.*temporary files/);assert.equal(tempLimited.ingested,false);}finally{await tempLimited.cleanup();}
  const link=path.join(root,'root-link');await fs.symlink(root,link);
  await assert.rejects(()=>createOpportunityPanelStore({tempRoot:link}),/temporary root must be an existing real directory/);
 });
});

test('panel store enforces private temporary permissions and removes all database files on cleanup',async()=>{
 await withRoot(async root=>{
  const input=path.join(root,'panel.jsonl');await fs.writeFile(input,'{"symbol":"A"}\n');
  const store=await createOpportunityPanelStore({tempRoot:root,limits:{maxBytes:128,maxRows:1,maxRecordBytes:64,maxTempBytes:16*1024*1024}});
  const directory=store.directory,databasePath=store.databasePath;
  try{
   await store.ingestJsonl(input);
   const directoryMode=(await fs.stat(directory)).mode&0o777;
   const databaseMode=(await fs.stat(databasePath)).mode&0o777;
   assert.equal(directoryMode,0o700);assert.equal(databaseMode,0o600);
  }finally{await store.cleanup();}
  await assert.rejects(()=>fs.access(directory));
 });
});

const projectionFor=row=>({
 securityId:row.securityId??null,
 firmId:row.firmId??null,
 asOfMs:row.asOfMs??null,
 asOfMonth:row.asOfMonth??null,
 observedAtMs:row.observedAtMs??null,
 label:row.label??null,
 benchmarkScore:row.benchmarkScore??null,
 safetyPass:row.safetyPass??null,
 features:[row.features?.momentum??null,row.features?.quality??null],
});
const projectionNames=['momentum','quality'];

test('panel store validates, indexes, aggregates, and replays typed feature projections',async()=>{
 await withRoot(async root=>{
  const input=path.join(root,'projected.jsonl');
  const records=[
   {securityId:'SEC-1',firmId:'FIRM-1',asOfMs:Date.UTC(2024,0,31),asOfMonth:'2024-01',observedAtMs:Date.UTC(2024,1,1),label:1,benchmarkScore:0.08,safetyPass:true,features:{momentum:0.7,quality:null}},
   {securityId:null,firmId:'FIRM-2',asOfMs:Date.UTC(2024,1,29),asOfMonth:'2024-02',observedAtMs:null,label:0,benchmarkScore:null,safetyPass:false,features:{momentum:-0.2,quality:0.4}},
   {securityId:'SEC-3',firmId:null,asOfMs:Date.UTC(2024,0,15),asOfMonth:'2024-01',observedAtMs:Date.UTC(2024,0,16),label:null,benchmarkScore:0.01,safetyPass:null,features:{momentum:null,quality:null}},
  ];
  await fs.writeFile(input,records.map(row=>JSON.stringify(row)).join('\n')+'\n');
  const projectionIndices=[];
  const store=await createOpportunityPanelStore({tempRoot:root,projectRow:(row,index)=>{projectionIndices.push(index);return projectionFor(row);},featureNames:projectionNames,limits:{maxBytes:8192,maxRows:3,maxRecordBytes:1024,maxTempBytes:16*1024*1024}});
  try{
   await store.ingestJsonl(input);
   assert.deepEqual(projectionIndices,[0,1,2]);
   assert.deepEqual(store.projectionFeatureNames,projectionNames);
   assert.deepEqual(store.aggregateProjection(),{
    rows:3,securityIdRows:2,firmIdRows:2,asOfRows:3,observedAtRows:2,labeledRows:2,positiveRows:1,negativeRows:1,
    benchmarkRows:2,safetyPassRows:1,safetyFailRows:1,distinctMonths:2,
    featureCoverage:{momentum:{observedRows:2,coverage:2/3},quality:{observedRows:1,coverage:1/3}},
   });
   const replay=[];for await(const row of store.replayProjectedRows({batchRows:1}))replay.push(row);
   assert.deepEqual(replay,records.map((row,index)=>({index,...projectionFor(row),chronology:null,isIssuerHoldout:null})));
   const verifyDb=new DatabaseSync(store.databasePath,{readOnly:true});
   try{
    for(const [sql,indexName] of [
     ['SELECT row_index FROM panel_rows WHERE security_id=? AND as_of_ms=?','panel_identity_date_idx'],
     ['SELECT row_index FROM panel_rows WHERE firm_id=? AND as_of_ms=?','panel_firm_date_idx'],
     ['SELECT row_index FROM panel_rows WHERE as_of_month=?','panel_as_of_month_idx'],
     ['SELECT row_index FROM panel_rows WHERE label=? AND safety_pass=?','panel_label_safety_idx'],
    ]){
     const plan=verifyDb.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(sql.match(/\?/g)??[]).map(()=>null));
     assert(plan.some(row=>row.detail.includes(indexName)),`expected query plan to use ${indexName}`);
    }
   }finally{verifyDb.close();}
  }finally{await store.cleanup();}
 });
});

test('panel store fails closed on invalid projections and clears prior committed batches',async()=>{
 await withRoot(async root=>{
  const input=path.join(root,'bad-projection.jsonl');
  await fs.writeFile(input,'{"sequence":0}\n{"sequence":1}\n');
  const invalidCases=[
   row=>({...projectionFor(row),features:[1]}),
   row=>({...projectionFor(row),features:[Infinity,0]}),
   row=>({...projectionFor(row),features:[1,0],extra:true}),
   row=>({...projectionFor(row),asOfMonth:'2024-03',asOfMs:Date.UTC(2024,0,1)}),
  ];
  for(const projectRow of invalidCases){
   const store=await createOpportunityPanelStore({tempRoot:root,projectRow,featureNames:projectionNames,limits:{maxBytes:1024,maxRows:2,maxRecordBytes:128,maxTempBytes:16*1024*1024,batchRows:1}});
   try{
    await assert.rejects(()=>store.ingestJsonl(input),/projection/);
    assert.equal(store.ingested,false);assert.equal(store.metadata,null);
    assert.deepEqual(store.aggregateCounts(),{rows:0,bytes:0,sha256:null,statusCounts:{}});
    assert.throws(()=>store.aggregateProjection(),/panel JSONL must be ingested/);
   }finally{await store.cleanup();}
  }
  await assert.rejects(()=>createOpportunityPanelStore({tempRoot:root,projectRow:projectionFor,featureNames:['bad name']}),/feature names/);
 });
});

test('panel store rejects invalid UTF-8 before projection or ingestion',async()=>{
 await withRoot(async root=>{
  const input=path.join(root,'invalid-utf8.jsonl');
  await fs.writeFile(input,Buffer.from([0x7b,0x22,0x78,0x22,0x3a,0xff,0x7d,0x0a]));
  const store=await createOpportunityPanelStore({tempRoot:root,projectRow:projectionFor,featureNames:projectionNames});
  try{
   await assert.rejects(()=>store.ingestJsonl(input),/invalid UTF-8/);
   assert.equal(store.ingested,false);
  }finally{await store.cleanup();}
 });
});

test('panel store detects deterministic input mutation during projected ingestion',async()=>{
 await withRoot(async root=>{
  const input=path.join(root,'mutated.jsonl');
  await fs.writeFile(input,'{"sequence":0}\n');
  const store=await createOpportunityPanelStore({tempRoot:root,projectRow:async(row)=>{await fs.writeFile(input,'{"sequence":9}\n');return projectionFor(row);},featureNames:projectionNames});
  try{
   await assert.rejects(()=>store.ingestJsonl(input),/input changed while being ingested/);
   assert.equal(store.ingested,false);assert.equal(store.metadata,null);
   assert.deepEqual(store.aggregateCounts(),{rows:0,bytes:0,sha256:null,statusCounts:{}});
  }finally{await store.cleanup();}
 });
});

test('panel store replays a projected 240-month, 24000-row panel with bounded batches',async()=>{
 await withRoot(async root=>{
  const input=path.join(root,'panel-240m.jsonl');
  const rowCount=24_000,monthCount=240;
  const output=await fs.open(input,'w');
  for(let index=0;index<rowCount;index++){
   const monthIndex=Math.floor(index/(rowCount/monthCount));
   const year=2000+Math.floor(monthIndex/12),month=monthIndex%12;
   await output.write(`${JSON.stringify({securityId:`SEC-${index%2000}`,firmId:`FIRM-${index%1000}`,asOfMs:Date.UTC(year,month,1),asOfMonth:`${year}-${String(month+1).padStart(2,'0')}`,observedAtMs:Date.UTC(year,month,2),label:index%2,benchmarkScore:(index%101)/100,safetyPass:true,features:{momentum:(index%100)/100,quality:index%2?null:0.5}})}\n`);
  }
  await output.close();
  const store=await createOpportunityPanelStore({tempRoot:root,projectRow:projectionFor,featureNames:projectionNames});
  try{
   const ingested=await store.ingestJsonl(input);assert.equal(ingested.rows,rowCount);
   const aggregates=store.aggregateProjection();assert.equal(aggregates.distinctMonths,monthCount);assert.equal(aggregates.rows,rowCount);
   let replayed=0,firstIndex=-1,lastIndex=-1,months=new Set();
   for await(const row of store.replayProjectedRows({batchRows:128})){
    if(replayed===0)firstIndex=row.index;lastIndex=row.index;replayed++;months.add(row.asOfMonth);
    assert.equal(row.features.length,2);
   }
   assert.equal(replayed,rowCount);assert.equal(firstIndex,0);assert.equal(lastIndex,rowCount-1);assert.equal(months.size,monthCount);
  }finally{await store.cleanup();}
 });
});

test('diagnostic sink stages rows invisibly and atomically commits batches larger than the store batch limit',async()=>{
 await withRoot(async root=>{
  const input=path.join(root,'sink.jsonl');
  await fs.writeFile(input,Array.from({length:5},(_,index)=>JSON.stringify({sequence:index})).join('\n')+'\n');
  const store=await createOpportunityPanelStore({tempRoot:root,limits:{maxBytes:1024,maxRows:5,maxRecordBytes:128,maxTempBytes:16*1024*1024,batchRows:2}});
  try{
   await store.ingestJsonl(input);
   const sink=store.createDiagnosticSink();
   await sink.begin({expectedRowCount:5});
   await sink.writeBatch(Array.from({length:5},(_,index)=>({index,status:index%2?'INVALID':'VALID',errors:index%2?['rejected']:[]})));
   assert.deepEqual(store.getRowDiagnostics(0),{status:'PENDING',errors:[]});
   assert.deepEqual(store.getRowDiagnostics(4),{status:'PENDING',errors:[]});
   await assert.rejects(()=>store.setRowDiagnosticsBatch([{index:0,status:'EXCLUDED'}]),/diagnostic sink is active/);
   const committed=await sink.commit();assert.equal(committed.committed,5);
   assert.deepEqual(store.aggregateCounts().statusCounts,{INVALID:2,VALID:3});
   assert.deepEqual(await sink.rollback(),{rolledBack:0});
  }finally{await store.cleanup();}
 });
});

test('diagnostic sink rejects missing or duplicate stage rows and rollback preserves panel statuses',async()=>{
 await withRoot(async root=>{
  const input=path.join(root,'incomplete-sink.jsonl');
  await fs.writeFile(input,'{"sequence":0}\n{"sequence":1}\n{"sequence":2}\n');
  const store=await createOpportunityPanelStore({tempRoot:root,limits:{maxBytes:1024,maxRows:3,maxRecordBytes:128,maxTempBytes:16*1024*1024,batchRows:1}});
  try{
   await store.ingestJsonl(input);const sink=store.createDiagnosticSink();
   await sink.begin({expectedRowCount:3});
   await sink.writeBatch([{index:0,status:'VALID'}]);
   await sink.writeBatch([{index:2,status:'INVALID'}]);
   await assert.rejects(()=>sink.commit(),/expected contiguous indices 0\.\.2/);
   await sink.rollback(new Error('stream ended early'));
   assert.deepEqual(store.aggregateCounts().statusCounts,{PENDING:3});
   await sink.begin({expectedRowCount:3});
   await sink.writeBatch([{index:0,status:'VALID'},{index:1,status:'VALID'}]);
   await assert.rejects(()=>sink.writeBatch([{index:1,status:'INVALID'}]),/constraint|UNIQUE/i);
   await sink.rollback(new Error('duplicate stage id'));
   assert.deepEqual(store.aggregateCounts().statusCounts,{PENDING:3});
  }finally{await store.cleanup();}
 });
});

test('diagnostic sink rolls back staged validation when replayed input drifts between passes',async()=>{
 await withRoot(async root=>{
  const input=path.join(root,'drift.jsonl');
  await fs.writeFile(input,'{"sequence":0}\n{"sequence":1}\n');
  const store=await createOpportunityPanelStore({tempRoot:root,limits:{maxBytes:1024,maxRows:2,maxRecordBytes:128,maxTempBytes:16*1024*1024,batchRows:1}});
  try{
   await store.ingestJsonl(input);const sink=store.createDiagnosticSink();let traversal=0;
   const streamRows=()=>{
    const current=traversal++;
    return (async function*(){yield {symbol:current===1?'CHANGED':'A'};yield {symbol:current===1?'SECOND':'B'};})();
   };
   await assert.rejects(()=>validateOpportunityRowStream({streamRows,expectedRowCount:2,cutoff:'2026-10-29',featureIds:['feature'],sink,batchSize:1}),/row stream order or content changed/);
   assert.deepEqual(store.aggregateCounts().statusCounts,{PENDING:2});
   assert.deepEqual(store.getRowDiagnostics(0),{status:'PENDING',errors:[]});
   const verifyDb=new DatabaseSync(store.databasePath,{readOnly:true});
   try{assert.equal(verifyDb.prepare('SELECT COUNT(*) AS count FROM diagnostic_stage').get().count,0);}finally{verifyDb.close();}
  }finally{await store.cleanup();}
 });
});

test('stream validator writes exact per-row diagnostics through the atomic disk-store sink',async()=>{
 await withRoot(async root=>{
  const input=path.join(root,'validator-sink.jsonl');
  const rows=[
   {symbol:'A',firmId:'FIRM-1',asOf:'2024-01-01',safety:{tradable:'PASS',conflict:'PASS',criticalData:'PASS'},features:{feature:.5},outcome:{label:1,observedAt:'2024-07-05'}},
   {symbol:'B',firmId:'FIRM-2',asOf:'2024-02-01',safety:{tradable:'PASS',conflict:'PASS',criticalData:'PASS'},features:{feature:1.5},outcome:{label:0,observedAt:'2024-08-05'}},
  ];
  await fs.writeFile(input,rows.map(row=>JSON.stringify(row)).join('\n')+'\n');
  const store=await createOpportunityPanelStore({tempRoot:root,limits:{maxBytes:16*1024,maxRows:2,maxRecordBytes:4096,maxTempBytes:16*1024*1024,batchRows:1}});
  try{
   await store.ingestJsonl(input);
   const sink=store.createDiagnosticSink();
   const result=await validateOpportunityRowStream({
    streamRows:()=> (async function*(){for await(const entry of store.replayRows({batchRows:1}))yield entry.row;})(),
    expectedRowCount:2,cutoff:'2024-12-31',featureIds:['feature'],batchSize:1,sink,
   });
   assert.equal(result.rows,2);assert.equal(result.rejectedRows,2);assert.equal(result.errorCount>0,true);
   assert.deepEqual(store.aggregateCounts().statusCounts,{INVALID:2});
   const diagnostics=[store.getRowDiagnostics(0),store.getRowDiagnostics(1)];
   assert(diagnostics.every(item=>item.status==='INVALID'&&item.errors.length>0));
   assert(diagnostics[1].errors.some(error=>error.includes('feature must be between 0 and 1')));
  }finally{await store.cleanup();}
 });
});

test('diagnostic sink rolls back SQLite commit failures and cleanup discards active staging',async()=>{
 await withRoot(async root=>{
  const input=path.join(root,'sink-failure.jsonl');
  await fs.writeFile(input,'{"sequence":0}\n{"sequence":1}\n');
  const store=await createOpportunityPanelStore({tempRoot:root,limits:{maxBytes:1024,maxRows:2,maxRecordBytes:128,maxTempBytes:16*1024*1024,batchRows:1}});
  let blocker;
  try{
   await store.ingestJsonl(input);const sink=store.createDiagnosticSink();
   await sink.begin({expectedRowCount:2});await sink.writeBatch([{index:0,status:'VALID'},{index:1,status:'VALID'}]);
   blocker=new DatabaseSync(store.databasePath);
   blocker.exec("CREATE TRIGGER reject_sink_commit BEFORE UPDATE ON panel_rows WHEN NEW.status='VALID' BEGIN SELECT RAISE(ABORT,'forced sink failure'); END;");
   await assert.rejects(()=>sink.commit(),/forced sink failure/);
   blocker.close();blocker=undefined;
   await sink.rollback(new Error('sqlite error'));
   assert.deepEqual(store.aggregateCounts().statusCounts,{PENDING:2});
   const activeSink=store.createDiagnosticSink();
   await activeSink.begin({expectedRowCount:2});await activeSink.writeBatch([{index:0,status:'INVALID'}]);
   const directory=store.directory;await store.cleanup();
   await assert.rejects(()=>fs.access(directory));
   await assert.rejects(()=>activeSink.commit(),/closed/);
  }finally{blocker?.close();await store.cleanup();}
 });
});

test('diagnostic sink enforces temporary storage limits and leaves panel statuses unchanged',async()=>{
 await withRoot(async root=>{
  const input=path.join(root,'sink-temp-limit.jsonl');
  await fs.writeFile(input,Array.from({length:6},(_,index)=>JSON.stringify({sequence:index})).join('\n')+'\n');
  const store=await createOpportunityPanelStore({tempRoot:root,limits:{maxBytes:1024,maxRows:6,maxRecordBytes:128,maxTempBytes:256*1024,batchRows:2,maxDiagnosticBytesPerRow:64*1024}});
  try{
   await store.ingestJsonl(input);const sink=store.createDiagnosticSink();
   await sink.begin({expectedRowCount:6});
   await assert.rejects(()=>sink.writeBatch(Array.from({length:6},(_,index)=>({index,status:'INVALID',errors:['x'.repeat(60*1024)]}))),error=>error.code==='RESOURCE_LIMIT');
   await sink.rollback(new Error('storage limit'));
   assert.deepEqual(store.aggregateCounts().statusCounts,{PENDING:6});
  }finally{await store.cleanup();}
 });
});

function partitionFixtureRows(){
 const months=['2024-01','2024-02','2024-03','2024-04','2024-05','2024-06'];
 const momentum=[5,1,3,9,100,200],quality=[null,2,4,null,8,null];
 return months.map((asOfMonth,index)=>({
  securityId:`SEC-${index}`,firmId:`FIRM-${index}`,asOfMs:Date.UTC(2024,index,1),asOfMonth,
  observedAtMs:Date.UTC(2024,index,2),label:index%2,benchmarkScore:index/100,safetyPass:true,
  features:{momentum:momentum[index],quality:quality[index]},
 }));
}

const partitionFixtureAssignments=()=>[
 {index:0,chronology:'TRAIN',isIssuerHoldout:false},
 {index:1,chronology:'TRAIN',isIssuerHoldout:true},
 {index:2,chronology:'TRAIN',isIssuerHoldout:false},
 {index:3,chronology:'VALIDATION',isIssuerHoldout:false},
 {index:4,chronology:'TEST',isIssuerHoldout:false},
 {index:5,chronology:'TEST',isIssuerHoldout:true},
];

async function createPartitionFixtureStore(root){
 const input=path.join(root,'partition-panel.jsonl'),rows=partitionFixtureRows();
 await fs.writeFile(input,rows.map(row=>JSON.stringify(row)).join('\n')+'\n');
 const featureNames=['momentum','quality','allMissing'];
 const projectRow=row=>({...projectionFor(row),features:[row.features.momentum,row.features.quality,null]});
 const store=await createOpportunityPanelStore({tempRoot:root,projectRow,featureNames,limits:{maxBytes:8192,maxRows:rows.length,maxRecordBytes:1024,maxTempBytes:16*1024*1024,batchRows:2}});
 await store.ingestJsonl(input);
 return store;
}

async function markPartitionRowsValid(store,rowCount){
 for(let start=0;start<rowCount;start+=store.limits.batchRows){
  const end=Math.min(rowCount,start+store.limits.batchRows);
  await store.setRowDiagnosticsBatch(Array.from({length:end-start},(_,offset)=>({index:start+offset,status:'VALID',errors:[]})));
 }
}

test('partition sink publishes only exact ordered count and digest assignments',async()=>{
 await withRoot(async root=>{
  const store=await createPartitionFixtureStore(root),assignments=partitionFixtureAssignments();
  try{
   assert.throws(()=>store.projectedUpperMedians({partition:'train'}),/partitions are not yet published/);
   await assert.rejects(async()=>{for await(const _row of store.replayProjectedRows({partition:'train'}))void _row;},/partitions are not yet published/);
   const sink=store.createPartitionSink();
   await assert.rejects(()=>sink.begin({expectedRowCount:6,expectedSha256:'bad'}),/SHA-256/);
   const digest=hashOpportunityPartitionAssignments(assignments);
   assert.equal(digest.rows,6);assert.match(digest.sha256,/^[a-f0-9]{64}$/);
   await sink.begin({expectedRowCount:6,expectedSha256:digest.sha256});await sink.writeBatch(assignments);
   await assert.rejects(()=>sink.commit(),/row status is VALID and safety_pass is exactly 1/);
   await sink.rollback(new Error('ineligible rows'));
   assert.equal(store.partitionMetadata,null);
   await markPartitionRowsValid(store,6);
   const unsafeDb=new DatabaseSync(store.databasePath);
   try{unsafeDb.prepare('UPDATE panel_rows SET safety_pass=0 WHERE row_index=5').run();}finally{unsafeDb.close();}
   await sink.begin({expectedRowCount:6,expectedSha256:digest.sha256});await sink.writeBatch(assignments);
   await assert.rejects(()=>sink.commit(),/row status is VALID and safety_pass is exactly 1/);
   await sink.rollback(new Error('unsafe row'));
   const restoreDb=new DatabaseSync(store.databasePath);
   try{restoreDb.prepare('UPDATE panel_rows SET safety_pass=1 WHERE row_index=5').run();}finally{restoreDb.close();}
   await sink.begin({expectedRowCount:6,expectedSha256:'0'.repeat(64)});
   await sink.writeBatch(assignments);
   assert.equal(store.partitionMetadata,null);
   await assert.rejects(()=>sink.commit(),/digest or row count/);
   await sink.rollback(new Error('digest mismatch'));
   assert.equal(store.partitionMetadata,null);

   await sink.begin({expectedRowCount:6,expectedSha256:digest.sha256});
   await sink.writeBatch(assignments.slice(0,2));
   await assert.rejects(()=>sink.writeBatch([assignments[3]]),/ordered sequence; expected 2/);
   await sink.rollback(new Error('out of order'));

   await sink.begin({expectedRowCount:6,expectedSha256:digest.sha256});
   await sink.writeBatch(assignments.slice(0,5));
   await assert.rejects(()=>sink.commit(),/expected 6 contiguous ordered indices/);
   await sink.rollback(new Error('missing row'));
   assert.equal(store.partitionMetadata,null);

   await sink.begin({expectedRowCount:6,expectedSha256:digest.sha256});
   for(let index=0;index<assignments.length;index+=2)await sink.writeBatch(assignments.slice(index,index+2));
   const result=await sink.commit();assert.equal(result.committed,6);assert.equal(result.sha256,digest.sha256);assert.equal(result.version,1);
   assert.deepEqual(store.partitionMetadata,{...digest,version:1});
   await store.setRowDiagnostics(0,{status:'INVALID',errors:['replacement fixture blocker']});
   const replacement=assignments.map(value=>value.index===0?{...value,chronology:'VALIDATION'}:value);
   const replacementDigest=hashOpportunityPartitionAssignments(replacement);
   await sink.begin({expectedRowCount:6,expectedSha256:replacementDigest.sha256});await sink.writeBatch(replacement);
   await assert.rejects(()=>sink.commit(),/row status is VALID and safety_pass is exactly 1/);
   await sink.rollback(new Error('ineligible replacement'));
   assert.deepEqual(store.partitionMetadata,{...digest,version:2});
   const verifyDb=new DatabaseSync(store.databasePath,{readOnly:true});
   try{const preserved=verifyDb.prepare('SELECT chronology_partition,is_issuer_holdout FROM panel_rows WHERE row_index=0').get();assert.equal(preserved.chronology_partition,'TRAIN');assert.equal(preserved.is_issuer_holdout,0);}finally{verifyDb.close();}
  }finally{await store.cleanup();}
 });
});

test('partition-aware replay filters exact chronology and issuer-holdout subsets; SQL medians use upper order statistics',async()=>{
 await withRoot(async root=>{
  const store=await createPartitionFixtureStore(root),assignments=partitionFixtureAssignments();
  try{
   await markPartitionRowsValid(store,assignments.length);
   const sink=store.createPartitionSink(),digest=hashOpportunityPartitionAssignments(assignments);
   await sink.begin({expectedRowCount:assignments.length,expectedSha256:digest.sha256});
   await sink.writeBatch(assignments);await sink.commit();
   const collect=async partition=>{const rows=[];for await(const row of store.replayProjectedRows({partition,batchRows:1}))rows.push(row.index);return rows;};
   assert.deepEqual(await collect('train'),[0,1,2]);
   assert.deepEqual(await collect('validation'),[3]);
   assert.deepEqual(await collect('test'),[4,5]);
   assert.deepEqual(await collect('firmTrain'),[0,2]);
   assert.deepEqual(await collect('firmValidation'),[3]);
   assert.deepEqual(await collect('firmTest'),[5]);
   const collectRaw=async partition=>{const rows=[];for await(const row of store.replayRows({partition,batchRows:1}))rows.push(row.index);return rows;};
   assert.deepEqual(await collectRaw('validation'),[3]);
   assert.deepEqual(await collectRaw('firmValidation'),[3]);
   await assert.rejects(async()=>{for await(const _row of store.replayRows({partition:'finalTest'}))void _row;},/row replay partition must be/);
   assert.deepEqual(store.projectedUpperMedians({partition:'train'}),{momentum:3,quality:4,allMissing:null});
   assert.deepEqual(store.projectedUpperMedians({partition:'firmTrain'}),{momentum:5,quality:4,allMissing:null});
   await assert.rejects(async()=>{for await(const _row of store.replayProjectedRows({partition:'finalTest'}))void _row;},/projected partition must be/);
   assert.throws(()=>store.projectedUpperMedians({partition:'validation'}),/only for train or firmTrain/);
   const all=[];for await(const row of store.replayProjectedRows())all.push([row.index,row.chronology,row.isIssuerHoldout]);
   assert.deepEqual(all,assignments.map(value=>[value.index,value.chronology,value.isIssuerHoldout]));
   const mutateDb=new DatabaseSync(store.databasePath);
   try{mutateDb.prepare("UPDATE panel_rows SET status='INVALID' WHERE row_index=0").run();mutateDb.prepare('UPDATE panel_rows SET safety_pass=0 WHERE row_index=2').run();}finally{mutateDb.close();}
   assert.deepEqual(await collect('train'),[1]);
   assert.deepEqual(await collect('firmTrain'),[]);
   assert.deepEqual(store.projectedUpperMedians({partition:'train'}),{momentum:1,quality:2,allMissing:null});
  }finally{await store.cleanup();}
 });
});

test('partition assignment SQLite failures roll back atomically and release sink for cleanup',async()=>{
 await withRoot(async root=>{
  const store=await createPartitionFixtureStore(root),assignments=partitionFixtureAssignments();let blocker;
  try{
   await markPartitionRowsValid(store,assignments.length);
   const sink=store.createPartitionSink(),digest=hashOpportunityPartitionAssignments(assignments);
   await sink.begin({expectedRowCount:assignments.length,expectedSha256:digest.sha256});await sink.writeBatch(assignments);
   blocker=new DatabaseSync(store.databasePath);
   blocker.exec("CREATE TRIGGER reject_partition_commit BEFORE UPDATE ON panel_rows WHEN NEW.chronology_partition='TEST' BEGIN SELECT RAISE(ABORT,'forced partition failure'); END;");
   await assert.rejects(()=>sink.commit(),/forced partition failure/);
   blocker.exec('DROP TRIGGER reject_partition_commit');blocker.close();blocker=undefined;
   await sink.rollback(new Error('sqlite failure'));
   assert.equal(store.partitionMetadata,null);
   for await(const row of store.replayProjectedRows())assert.equal(row.chronology,null);
   const newSink=store.createPartitionSink();
   await newSink.begin({expectedRowCount:assignments.length,expectedSha256:digest.sha256});
   await newSink.writeBatch(assignments);await newSink.commit();
   assert.deepEqual(store.partitionMetadata,{...digest,version:1});
  }finally{blocker?.close();await store.cleanup();}
 });
});

async function makeSidecarStore(root,{rows=2,maxTempBytes=16*1024*1024,maxRecordBytes=1024,batchRows=2}={}){
 const input=path.join(root,'sidecar-panel.jsonl');
 await fs.writeFile(input,Array.from({length:rows},(_,index)=>JSON.stringify({sequence:index})).join('\n')+'\n');
 const store=await createOpportunityPanelStore({tempRoot:root,limits:{maxBytes:Math.max(rows*32+1,maxRecordBytes),maxRows:rows,maxRecordBytes,maxTempBytes,batchRows}});
 await store.ingestJsonl(input);
 return store;
}

test('row-sidecar staging is invisible until atomic publication and supports bounded ordered replay',async()=>{
 await withRoot(async root=>{
  const store=await makeSidecarStore(root,{rows:3});
  try{
   const sink=store.createRowSidecarSink({artifactId:'row-trace',expectedRowCount:3});
   await sink.begin();
   await sink.writeRecord(0,{index:0,fields:{revenue:{state:'observed',value:12.5}}});
   assert.equal(store.getRowSidecar('row-trace',0),null);
   await assert.rejects(()=>store.setRowDiagnosticsBatch([{index:0,status:'VALID'}]),/row-sidecar sink is active/);
   await sink.writeRecord(1,{index:1,fields:{revenue:{state:'missing',value:null}}});
   await sink.writeRecord(2,{index:2,fields:{revenue:{state:'observed',value:0}}});
   assert.equal(store.getRowSidecar('row-trace',0),null);
   assert.equal((await sink.commit()).committed,3);
   assert.deepEqual(store.getRowSidecar('row-trace',0),{index:0,fields:{revenue:{state:'observed',value:12.5}}});
   const replay=[];for await(const item of store.replayRowSidecars('row-trace',{batchRows:1,onRecord:(index,record)=>assert.equal(index,record.index)}))replay.push(item);
   assert.deepEqual(replay.map(item=>item.index),[0,1,2]);
   assert.deepEqual(replay[1].record,{index:1,fields:{revenue:{state:'missing',value:null}}});
  }finally{await store.cleanup();}
 });
});

test('row-sidecar sink rejects missing, extra, reordered, duplicate, malformed, and oversized records',async()=>{
 await withRoot(async root=>{
  const store=await makeSidecarStore(root,{rows:2,maxRecordBytes:128});
  try{
   const sink=store.createRowSidecarSink({artifactId:'outcome-bars',expectedRowCount:2});
   await sink.begin();
   await assert.rejects(()=>sink.writeRecord(1,{ok:true}),/expected index 0, received 1/);
   await assert.rejects(()=>sink.writeRecord(0,null),/must be a JSON object/);
   await assert.rejects(()=>sink.writeRecord(0,{value:undefined}),/non-JSON value/);
   await assert.rejects(()=>sink.writeRecord(0,{value:NaN}),/non-finite number/);
   await assert.rejects(()=>sink.writeRecord(0,{value:'x'.repeat(200)}),error=>error.code==='RESOURCE_LIMIT');
   await sink.writeRecord(0,{ok:true});
   await assert.rejects(()=>sink.writeRecord(0,{ok:true}),/expected index 1, received 0/);
   await assert.rejects(()=>sink.commit(),/expected 2 contiguous indices 0\.\.1/);
   assert.equal(store.getRowSidecar('outcome-bars',0),null);
   assert.deepEqual(await sink.rollback(),{rolledBack:1});
   const wrong=store.createRowSidecarSink({artifactId:'outcome-bars',expectedRowCount:2});
   await assert.rejects(async()=>store.createRowSidecarSink({artifactId:'anything',expectedRowCount:2}),/artifactId/);
   await wrong.begin();await wrong.writeRecord(0,{ok:true});await wrong.writeRecord(1,{ok:true});
   await assert.rejects(()=>wrong.writeRecord(2,{ok:true}),/out of range/);
   await wrong.rollback();
  }finally{await store.cleanup();}
 });
});

test('row-sidecar callback failures and SQLite publication failures roll back without exposing staged records',async()=>{
 await withRoot(async root=>{
  const store=await makeSidecarStore(root,{rows:2});let blocker;
  try{
   const callbackSink=store.createRowSidecarSink({artifactId:'outcome-bars',expectedRowCount:2});
   await callbackSink.begin();
   try{
    await callbackSink.writeRecord(0,{valid:true});
    throw new Error('forced verifier callback failure');
   }catch(error){assert.match(error.message,/verifier callback failure/);await callbackSink.rollback(error);}
   assert.equal(store.getRowSidecar('outcome-bars',0),null);
   const sink=store.createRowSidecarSink({artifactId:'outcome-bars',expectedRowCount:2});
   await sink.begin();await sink.writeRecord(0,{valid:true});await sink.writeRecord(1,{valid:true});
   blocker=new DatabaseSync(store.databasePath);
   blocker.exec("CREATE TRIGGER reject_sidecar_commit BEFORE INSERT ON row_sidecars BEGIN SELECT RAISE(ABORT,'forced sidecar failure'); END;");
   await assert.rejects(()=>sink.commit(),/forced sidecar failure/);
   blocker.close();blocker=undefined;
   await sink.rollback();
   assert.equal(store.getRowSidecar('outcome-bars',0),null);
   const active=store.createRowSidecarSink({artifactId:'row-trace',expectedRowCount:2});
   await active.begin();await active.writeRecord(0,{pending:true});
   const directory=store.directory;await store.cleanup();
   await assert.rejects(()=>fs.access(directory));
   await assert.rejects(()=>active.commit(),/closed/);
  }finally{blocker?.close();await store.cleanup();}
 });
});

test('row-sidecar temporary storage failures are bounded and rollback leaves no published rows',async()=>{
 await withRoot(async root=>{
  const store=await makeSidecarStore(root,{rows:2,maxTempBytes:256*1024,maxRecordBytes:120*1024,batchRows:1});
  try{
   const sink=store.createRowSidecarSink({artifactId:'row-trace',expectedRowCount:2,maxRecordBytes:120*1024});
   await sink.begin();
   await assert.rejects(()=>sink.writeRecord(0,{payload:'x'.repeat(110*1024)}),error=>error.code==='RESOURCE_LIMIT');
   await sink.rollback();
   assert.equal(store.getRowSidecar('row-trace',0),null);
  }finally{await store.cleanup();}
 });
});

test('row-sidecar trace fields stream 24k records without collecting an application-side map',async()=>{
 await withRoot(async root=>{
  const rows=24_000,store=await makeSidecarStore(root,{rows,maxTempBytes:64*1024*1024,maxRecordBytes:4096,batchRows:256});
  try{
   const sink=store.createRowSidecarSink({artifactId:'row-trace',expectedRowCount:rows});
   await sink.begin();
   for(let index=0;index<rows;index++)await sink.writeRecord(index,{index,fields:{revenue:{state:'observed',value:index}}});
   assert.equal((await sink.commit()).committed,rows);
   let replayed=0;
   for await(const {index,record} of store.replayRowSidecars('row-trace',{batchRows:128})){assert.equal(index,record.index);replayed++;}
   assert.equal(replayed,rows);
  }finally{await store.cleanup();}
 });
});
