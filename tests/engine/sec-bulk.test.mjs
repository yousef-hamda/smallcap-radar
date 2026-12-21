import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {deflateRawSync,crc32,gunzipSync} from 'node:zlib';
import {SEC_BULK_FILTER_VERSION,allowedConcept,compactCompanyFacts,compactSubmissions} from '../../scripts/sec-bulk-allowlist.mjs';
import {ArchiveChangedError,inspectArchive,listEntries,RangeReader,readEntries} from '../../scripts/sec-bulk-zip.mjs';
import {syncDataset} from '../../scripts/sec-bulk-sync.mjs';
import {listenSecBulk} from '../../scripts/sec-bulk-server.mjs';
import {readSecBulk,secBulkCopy,secBulkPresent,factsPredateFiling} from '../../.test-build/sec-bulk-client.mjs';

/** A synthetic zip. Entries may use a data descriptor (sizes only after the data)
 * and zip64 fields (sizes and offset in the extra field, plus zip64 end records). */
function zip(entries,{zip64=false}={}){
 const locals=[],central=[];let offset=0;
 for(const {name,body,stored=false,descriptor=false} of entries){
  const raw=Buffer.from(body),data=stored?raw:deflateRawSync(raw),crc=crc32(raw)>>>0,nameBytes=Buffer.from(name);
  const local=Buffer.alloc(30);local.writeUInt32LE(0x04034b50,0);local.writeUInt16LE(zip64?45:20,4);local.writeUInt16LE(descriptor?8:0,6);local.writeUInt16LE(stored?0:8,8);
  if(!descriptor){local.writeUInt32LE(crc,14);local.writeUInt32LE(data.length,18);local.writeUInt32LE(raw.length,22);}
  local.writeUInt16LE(nameBytes.length,26);
  const trailer=descriptor?Buffer.alloc(16):Buffer.alloc(0);if(descriptor){trailer.writeUInt32LE(0x08074b50,0);trailer.writeUInt32LE(crc,4);trailer.writeUInt32LE(data.length,8);trailer.writeUInt32LE(raw.length,12);}
  locals.push(local,nameBytes,data,trailer);
  const extra=zip64?Buffer.alloc(28):Buffer.alloc(0);if(zip64){extra.writeUInt16LE(1,0);extra.writeUInt16LE(24,2);extra.writeBigUInt64LE(BigInt(raw.length),4);extra.writeBigUInt64LE(BigInt(data.length),12);extra.writeBigUInt64LE(BigInt(offset),20);}
  const record=Buffer.alloc(46);record.writeUInt32LE(0x02014b50,0);record.writeUInt16LE(45,4);record.writeUInt16LE(45,6);record.writeUInt16LE(descriptor?8:0,8);record.writeUInt16LE(stored?0:8,10);record.writeUInt32LE(crc,16);
  record.writeUInt32LE(zip64?0xffffffff:data.length,20);record.writeUInt32LE(zip64?0xffffffff:raw.length,24);record.writeUInt16LE(nameBytes.length,28);record.writeUInt16LE(extra.length,30);record.writeUInt32LE(zip64?0xffffffff:offset,42);
  central.push(record,nameBytes,extra);offset+=30+nameBytes.length+data.length+trailer.length;
 }
 const directory=Buffer.concat(central),parts=[...locals,directory];
 const end=Buffer.alloc(22);end.writeUInt32LE(0x06054b50,0);end.writeUInt16LE(zip64?0xffff:entries.length,8);end.writeUInt16LE(zip64?0xffff:entries.length,10);end.writeUInt32LE(zip64?0xffffffff:directory.length,12);end.writeUInt32LE(zip64?0xffffffff:offset,16);
 if(zip64){
  const record=Buffer.alloc(56);record.writeUInt32LE(0x06064b50,0);record.writeBigUInt64LE(44n,4);record.writeBigUInt64LE(BigInt(entries.length),24);record.writeBigUInt64LE(BigInt(entries.length),32);record.writeBigUInt64LE(BigInt(directory.length),40);record.writeBigUInt64LE(BigInt(offset),48);
  const locator=Buffer.alloc(20);locator.writeUInt32LE(0x07064b50,0);locator.writeBigUInt64LE(BigInt(offset+directory.length),8);locator.writeUInt32LE(1,16);
  parts.push(record,locator);
 }
 parts.push(end);return Buffer.concat(parts);
}
const facts=(cik,extra={})=>JSON.stringify({cik,entityName:`Synthetic ${cik}`,facts:{dei:{EntityCommonStockSharesOutstanding:{label:'x',units:{shares:[{end:'2026-06-30',val:5,filed:'2026-08-01',form:'10-Q',accn:'1'}]}}},'us-gaap':{Revenues:{label:'long label',description:'dropped',units:{USD:[{start:'2025-01-01',end:'2025-12-31',val:9,filed:'2026-02-01',form:'10-K',accn:'2'}]}},UnusedConcept:{units:{USD:[]}},...extra}}});
const name=cik=>`CIK${String(cik).padStart(10,'0')}.json`;

/** Range server for one archive. `drop` cuts the first response after that
 * many bytes; `replaced` makes If-Range fail as if SEC published a new file. */
async function serve(state){
 const server=http.createServer((request,response)=>{
  state.requests=(state.requests??0)+1;
  const body=state.body,headers={'Last-Modified':state.lastModified,'Accept-Ranges':'bytes'};
  if(request.method==='HEAD'){response.writeHead(200,{...headers,'Content-Length':body.length});return response.end();}
  if(state.replaced||request.headers['if-range']!==state.lastModified){response.writeHead(200,{...headers,'Content-Length':body.length});return response.end(body);}
  const [,start,end]=/bytes=(\d+)-(\d+)/.exec(request.headers.range).map(Number),part=body.subarray(start,end+1);
  response.writeHead(206,{...headers,'Content-Length':part.length,'Content-Range':`bytes ${start}-${end}/${body.length}`});
  if(state.drop&&part.length>state.drop){const drop=state.drop;state.drop=0;response.write(part.subarray(0,drop));return setTimeout(()=>response.destroy(),5);}
  response.end(part);
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 return {url:`http://127.0.0.1:${server.address().port}/companyfacts.zip`,close:()=>server.close()};
}
const temporary=()=>fs.mkdtempSync(path.join(os.tmpdir(),'sec-bulk-test-'));
const fast={pauseMs:0,retryDelayMs:1};
const today=new Date(Date.now()-3600e3).toUTCString();

test('entries with data descriptors, stored bodies and zip64 fields are read exactly',async()=>{
 for(const zip64 of [false,true]){
  const body=zip([{name:name(1),body:facts(1),descriptor:true},{name:'placeholder.txt',body:'x'},{name:name(2),body:facts(2),stored:true},{name:name(3),body:facts(3)}],{zip64});
  const site=await serve({body,lastModified:today});
  try{
   const archive=await inspectArchive(site.url),reader=new RangeReader(archive,fast),listed=await listEntries(reader,entry=>entry!==name(3)&&entry.startsWith('CIK'));
   assert.deepEqual(listed.entries.map(entry=>entry.name),[name(1),name(2)]);assert.equal(listed.total,4);
   const read=[];for await(const entry of readEntries(reader,listed.entries,listed.directoryOffset))read.push([entry.name,entry.body.toString()]);
   assert.deepEqual(read,[[name(1),facts(1)],[name(2),facts(2)]]);
  }finally{site.close();}
 }
});

test('a dropped connection resumes from the next byte; a replaced or truncated archive is rejected',async()=>{
 const entries=Array.from({length:40},(_,index)=>({name:name(index+1),body:facts(index+1)})),body=zip(entries),state={body,lastModified:today,drop:700};
 const site=await serve(state);
 try{
  const archive=await inspectArchive(site.url),reader=new RangeReader(archive,{...fast,maxGap:0});
  assert.deepEqual(await reader.bytes(0,body.length),body);assert.equal(reader.requests,2,'one retry continues the cut response');
  state.replaced=true;await assert.rejects(new RangeReader(archive,fast).bytes(0,100),ArchiveChangedError);
 }finally{site.close();}
 const cut=await serve({body:body.subarray(0,body.length-10),lastModified:today});
 try{await assert.rejects(listEntries(new RangeReader(await inspectArchive(cut.url),fast),()=>true),/truncated|not a zip/);}finally{cut.close();}
});

test('sync keeps only universe issuers and allowed concepts, skips damage, and publishes atomically',async()=>{
 const root=temporary(),good=zip([{name:name(1),body:facts(1)},{name:name(2),body:facts(2)},{name:name(9),body:facts(9)},{name:name(4),body:JSON.stringify({cik:4,facts:{dei:{}}})}]);
 const corrupt=Buffer.from(good);corrupt[52]^=0xff; // the first entry's data no longer matches its CRC
 const state={body:corrupt,lastModified:today},site=await serve(state),options={root,ciks:new Set([1,2,4]),url:site.url,userAgent:'test',reader:fast,free:()=>1e12};
 try{
  const first=await syncDataset('companyfacts',options);
  assert.equal(first.files,1,'the damaged issuer and the dei-only issuer go to live requests');assert.equal(first.invalid,1);assert.equal(first.unusable,1);
  const manifest=JSON.parse(fs.readFileSync(path.join(root,'companyfacts.json')));
  const saved=JSON.parse(gunzipSync(fs.readFileSync(path.join(root,'companyfacts',manifest.generation,'0000000002.json.gz'))));
  assert.deepEqual(Object.keys(saved.facts['us-gaap']),['Revenues']);assert.equal(saved.facts['us-gaap'].Revenues.label,undefined);assert.deepEqual(saved.facts['us-gaap'].Revenues.units,JSON.parse(facts(2)).facts['us-gaap'].Revenues.units);
  assert.equal(fs.existsSync(path.join(root,'companyfacts',manifest.generation,'0000000009.json.gz')),false);
  assert.equal((await syncDataset('companyfacts',options)).skipped,'current','one download per published version');
  // A new version that changes during download leaves the published copy alone.
  state.body=good;state.lastModified=new Date(Date.now()-600e3).toUTCString();state.replaced=true;
  await assert.rejects(syncDataset('companyfacts',options),ArchiveChangedError);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root,'companyfacts.json'))).generation,manifest.generation);
  state.replaced=false;assert.equal((await syncDataset('companyfacts',{...options,free:()=>0})).skipped,'low-space');
  assert.deepEqual(fs.readdirSync(path.join(root,'companyfacts')),[manifest.generation],'an unfinished copy is removed when space is low');
  const second=await syncDataset('companyfacts',options);assert.equal(second.files,2);assert.deepEqual(fs.readdirSync(path.join(root,'companyfacts')),[second.generation]);
  assert.equal(second.filter,SEC_BULK_FILTER_VERSION);assert.ok(second.generation.endsWith(`-${SEC_BULK_FILTER_VERSION}`));
  // Same SEC archive, wider filter: the copy made under the old filter lacks
  // concepts the parsers now read, so it is rebuilt, never reused file by file.
  const rebuilt=await syncDataset('companyfacts',{...options,filter:'wider-filter'});
  assert.equal(rebuilt.skipped,undefined);assert.equal(rebuilt.files,2);assert.notEqual(rebuilt.generation,second.generation);
  assert.deepEqual(fs.readdirSync(path.join(root,'companyfacts')),[rebuilt.generation],'the old copy goes once the new one is published');
  assert.equal((await syncDataset('companyfacts',{...options,filter:'wider-filter'})).skipped,'current');
 }finally{site.close();fs.rmSync(root,{recursive:true,force:true});}
});

test('the worker reads the loopback copy with its download date and falls back on every doubt',async()=>{
 const mount=temporary(),root=path.join(mount,'sec-bulk'),generation='g1',retrievedAt=new Date(Date.now()-1800e3).toISOString();
 fs.mkdirSync(path.join(root,'companyfacts',generation),{recursive:true});
 const write=(lastModified,files)=>{fs.writeFileSync(path.join(root,'companyfacts.json'),JSON.stringify({dataset:'companyfacts',generation,lastModified,retrievedAt}));for(const [cik,body] of files)fs.writeFileSync(path.join(root,'companyfacts',generation,`${String(cik).padStart(10,'0')}.json.gz`),(awaitGzip(body)));};
 const {gzipSync}=await import('node:zlib');const awaitGzip=body=>gzipSync(JSON.stringify(body));
 write(new Date(Date.now()-7200e3).toISOString(),[[5,JSON.parse(facts(5))],[6,JSON.parse(facts(7))]]);
 const {server,token,url}=await listenSecBulk(mount),factsUrl=cik=>`https://data.sec.gov/api/xbrl/companyfacts/CIK${String(cik).padStart(10,'0')}.json`;
 Object.assign(process.env,{RADAR_SEC_BULK_URL:url,RADAR_SEC_BULK_TOKEN:token});delete process.env.RADAR_SEC_BULK;
 try{
  assert.equal((await fetch(url+'/companyfacts/0000000005')).status,403,'the token is required');
  const value=await readSecBulk(factsUrl(5));assert.equal(value.cik,5);assert.equal(secBulkCopy(value).retrievedAt,retrievedAt);
  assert.deepEqual([...await secBulkPresent('companyfacts',[5,6,8])].sort(),[5,6]);
  assert.equal(await readSecBulk(factsUrl(6)),null,'another issuer’s file is rejected');
  assert.equal(await readSecBulk(factsUrl(8)),null,'absent issuers go live');
  const submissions={cik:5,filings:{recent:{form:['8-K','10-Q'],filingDate:['2099-01-01','2000-01-01'],acceptanceDateTime:['2099-01-01T00:00:00.000Z',new Date().toISOString()]}}};
  assert.equal(factsPredateFiling(value,submissions),true,'a report filed after the copy forces a live request');
  assert.equal(factsPredateFiling(value,{...submissions,filings:{recent:{form:['10-Q'],filingDate:['2000-01-01'],acceptanceDateTime:['2000-01-01T00:00:00.000Z']}}}),false);
  process.env.RADAR_SEC_BULK='0';assert.equal(await readSecBulk(factsUrl(5)),null,'kill switch');delete process.env.RADAR_SEC_BULK;
  write(new Date(Date.now()-3*86400e3).toISOString(),[]);assert.equal(await readSecBulk(factsUrl(5)),null,'older than two days');
  server.close();await new Promise(resolve=>server.once('close',resolve));
  const started=Date.now();assert.equal(await readSecBulk(factsUrl(5)),null);assert(Date.now()-started<3500);
 }finally{server.closeAllConnections();server.close();delete process.env.RADAR_SEC_BULK_URL;delete process.env.RADAR_SEC_BULK_TOKEN;fs.rmSync(mount,{recursive:true,force:true});}
});

test('the concept allowlist covers every concept the parsers read and keeps the SEC shape',()=>{
 const found=new Set();
 for(const file of ['lib/sec.ts','lib/sec-opportunity.ts','lib/bulk.ts','lib/financials.ts','lib/providers.ts']){
  const source=fs.readFileSync(file,'utf8');
  for(const match of source.matchAll(/(?:TAGS?\b[^=\n]*=|tags?\s*:|observations\([^,]+,|instantValue\([^,]+,|Tags?\(|\[\s*(?=['"][A-Z]))\s*\[?([^\]\n;]*)/g))for(const tag of match[1].matchAll(/['"]([A-Z][A-Za-z0-9]{5,})['"]/g))found.add(tag[1]);
  for(const tag of source.matchAll(/tag:\s*['"]([A-Z][A-Za-z0-9]{5,})['"]/g))found.add(tag[1]);
 }
 assert(found.size>40);assert.deepEqual([...found].filter(tag=>!allowedConcept(tag)),[]);
 for(const tag of ['Assets','LongTermDebtNoncurrent','Deposits','FinancingReceivableExcludingAccruedInterestAfterAllowanceForCreditLossNet','ProvisionForCreditLossesNet','InterestExpenseOperating','DepreciationDepletionAndAmortization','GainLossOnSaleOfRealEstateInvestmentProperty','RealEstateGrossAtCarryingValue','PaymentsOfDividendsCommonStock','MarketableSecuritiesCurrent','WeightedAverageNumberOfDilutedSharesOutstanding','EarningsPerShareDiluted','EntityCommonStockSharesOutstanding'])assert(allowedConcept(tag),tag);
 assert.equal(compactCompanyFacts(JSON.parse(facts(3)),4),null,'identity mismatch');
 const recent={accessionNumber:['1'],filingDate:['2026-01-01'],reportDate:[''],acceptanceDateTime:['x'],form:['4'],primaryDocument:['a.xml'],size:[1],isXBRL:[0]};
 assert.deepEqual(compactSubmissions({cik:3,sic:'1',sicDescription:'x',addresses:{},filings:{recent,files:[{}]}},3),{cik:3,sic:'1',sicDescription:'x',filings:{recent:{accessionNumber:['1'],filingDate:['2026-01-01'],reportDate:[''],acceptanceDateTime:['x'],form:['4'],primaryDocument:['a.xml']}}});
});
