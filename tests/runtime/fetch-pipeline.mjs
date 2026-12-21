import test from 'node:test';
import assert from 'node:assert/strict';
import {sqlite} from './env.mjs';
import {setHistoryResult,setBulkQuoteTransform,historyRequests,resetOpportunityCalls,setOpportunityResearchResult} from './providers.mjs';
import {fixtures} from '../../.test-build/fixtures.mjs';
import {ensureSchema,db,currentHash,insertSnapshot,readState,invalidateStateCache,advanceRunEvaluationsBatch} from '../../.test-build/storage.mjs';
import {processScanBatch,historySkipReason} from '../../.test-build/scanner.mjs';
import {encodeHistoryCache,decodeHistoryCache} from '../../.test-build/history-cache.mjs';
import {marketWeekdaysBetween,applyNewerQuotes,freshQuoteShare,refreshStaleQuotes,readQuoteRefresh} from '../../.test-build/quote-refresh.mjs';
const realFetch=globalThis.fetch;
globalThis.fetch=async(input,init)=>{if(String(input?.url??input).startsWith('http://127.0.0.1:'))return realFetch(input,init);throw Error(`unexpected network request: ${input}`);};
process.env.SEC_USER_AGENT??='SmallCapRadar/2.2 (contact: tests@example.com)';
await ensureSchema();
const base=fixtures[0],DAY=864e5,iso=days=>new Date(Date.now()-days*DAY).toISOString();
const SOURCE='Bulk Quotes/SEC Frames + Opportunity SEC v14 · full';
const live=(price=20)=>rows=>rows.map(row=>({...row,price,priceSource:'Yahoo bulk quote live',quoteSource:'Yahoo bulk quote live',priceUrl:'https://query1.finance.yahoo.com/v7/finance/quote?symbols=X',priceAvailableAt:new Date(Date.now()-6e4).toISOString(),quoteAvailableAt:new Date(Date.now()-6e4).toISOString(),marketCap:200e6,marketCapAvailableAt:new Date(Date.now()-6e4).toISOString(),marketCapUrl:'https://query1.finance.yahoo.com/v7/finance/quote?symbols=X'}));
const listing=(ticker,cik,extra={})=>({ticker,cik,name:`${ticker} synthetic`,exchange:'NYSE',securityType:'common',price:10,marketCap:100e6,priceAvailableAt:iso(40),quoteAvailableAt:iso(40),marketCapAvailableAt:iso(40),...extra});
const snapshotOf=(company,extra={})=>({...base,symbol:company.ticker,cik:company.cik,securityType:'common',price:10,dailyChange:.12,asOf:iso(39),provenance:{...base.provenance,price:{...base.provenance.price,periodEnd:iso(40).slice(0,10),availableAt:iso(40),retrievedAt:iso(40)},dailyChange:{...base.provenance.price,periodEnd:iso(40).slice(0,10)}},...extra});
async function addRun(id,companies,{stage=1,offset=0,status='running',capturedAt=iso(0),kinds=['quotes'],queue='[]',updated=iso(0)}={}){
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,universe_total,stage,offset,universe,directory_version,strategy_hash,retry_queue) VALUES(?,?,?,?,?,?,?,?,?,'paged-v2',1,?,?)").bind(id,iso(0),updated,status,SOURCE,companies.length,companies.length,stage,offset,currentHash(),queue).run();
 for(const kind of kinds)for(let page=0;page*100<companies.length;page++)await db().prepare('INSERT INTO raw_cache(key,source,retrieved_at,payload) VALUES(?,?,?,?)').bind(`universe:${id}:${kind}:${page}`,'fixture',capturedAt,JSON.stringify(companies.slice(page*100,page*100+100))).run();
}
async function addPublished(id,companies,updated=iso(1)){
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,universe_total,stage,strategy_hash) VALUES(?,?,?,'complete',?,?,?,13,?)").bind(id,iso(2),updated,SOURCE,companies.length,companies.length,currentHash()).run();
 for(const company of companies)await insertSnapshot(id,snapshotOf(company)).run();
 for(let tick=0,result;tick<200;tick++){result=await advanceRunEvaluationsBatch(id,80);if(result.done)break;}
}
const payload=(run,symbol)=>JSON.parse(sqlite.prepare('SELECT payload FROM fundamental_snapshots WHERE run_id=? AND symbol=?').get(run,symbol).payload);
const runRow=id=>sqlite.prepare('SELECT * FROM strategy_runs WHERE id=?').get(id);
const reset=async()=>{sqlite.exec('PRAGMA foreign_keys=OFF');for(const {name} of sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all())sqlite.exec(`DELETE FROM "${name}"`);sqlite.exec('PRAGMA foreign_keys=ON');invalidateStateCache();setBulkQuoteTransform(null);setHistoryResult(null);resetOpportunityCalls();setOpportunityResearchResult({providerStatus:'retrieved',retryable:false});};

test('market weekday distance skips weekends and treats unknown dates as stale',()=>{
 assert.equal(marketWeekdaysBetween('2026-12-11T21:00:00Z','2026-12-14T09:00:00Z'),1);
 assert.equal(marketWeekdaysBetween('2026-12-11','2026-12-13'),0);
 assert.equal(marketWeekdaysBetween('2026-12-04','2026-12-18'),10);
 assert.equal(marketWeekdaysBetween('2026-10-30','2026-12-17'),34);
 assert.equal(marketWeekdaysBetween('bad','2026-12-17'),Infinity);
 assert.equal(freshQuoteShare([listing('A',1),listing('W',2,{securityType:'warrant',priceAvailableAt:iso(0)})],Date.now()).share,0,'a fresh warrant cannot stand in for common coverage');
});

test('newer quotes replace older ones; a missing quote keeps its old date and never shows an old daily move',()=>{
 const company=listing('Q',1),now=new Date().toISOString(),prior=snapshotOf(company,{ma30w:9});
 const same=applyNewerQuotes(prior,company,now);
 assert.equal(same.price,10);assert.equal(same.provenance.price.availableAt,prior.provenance.price.availableAt);assert.equal(same.dailyChange,null);assert(same.dataIssues.some(issue=>issue.includes('لم يصل سعر حديث')));
 const undated=applyNewerQuotes(prior,{ticker:'Q',cik:1,price:55},now);assert.equal(undated.price,10,'an undated quote is never stamped as new');
 const fresh=applyNewerQuotes(same,live(11)([company])[0],now);assert.equal(fresh.price,11);assert.equal(fresh.ma30w,9);assert(!fresh.dataIssues.some(issue=>issue.includes('لم يصل سعر حديث')));
 assert.equal(applyNewerQuotes(prior,live(100)([company])[0],now).ma30w,null,'a split-sized jump drops the average of the earlier price basis');
});

test('a new scan publishes no list before its quotes, then publishes one with the new quotes',async()=>{
 await reset();const companies=Array.from({length:150},(_,index)=>listing(`ORD${String(index).padStart(3,'0')}`,index+1));
 await addPublished('before',companies);await addRun('next',companies);setBulkQuoteTransform(live(20));
 for(let page=0;page<2;page++){
  const tick=await processScanBatch('next');assert.equal(tick.ratingPublication,undefined);
  assert.equal(runRow('next:ratings-v6'),undefined,'nothing is prepared from the previous run');
  const visible=await readState({limit:1});assert.equal(visible.dataRunId,'before');assert.equal(visible.snapshots[0].provenance.price.availableAt.slice(0,10),iso(40).slice(0,10));
 }
 assert.equal(runRow('next').stage,4);
 let ticks=0;while(runRow('next:ratings-v6')?.status!=='partial'&&ticks++<50)await processScanBatch('next').catch(()=>{});
 assert(ticks<=3,`publication took ${ticks} ticks`);
 const published=payload('next:ratings-v6','ORD000');assert.equal(published.price,20);assert(Date.parse(published.provenance.price.availableAt)>Date.now()-DAY);assert.equal(published.dailyChange,null);
 assert.equal((await readState({limit:1})).dataRunId,'next:ratings-v6');assert.equal(runRow('next').stage,4,'publication leaves the acquisition cursor alone');
});

test('a quote outage keeps the previous list instead of republishing old prices',async()=>{
 await reset();const companies=[listing('OUT1',1),listing('OUT2',2)];
 await addPublished('good',companies);await addRun('outage',companies,{stage:5,offset:2,kinds:['quotes','candidates']});
 await processScanBatch('outage');
 const state=JSON.parse(sqlite.prepare("SELECT payload FROM raw_cache WHERE key='directory-rating:v6:outage'").get().payload);
 assert.equal(state.withheld,true);assert.equal(state.coverage.share,0);assert.equal(runRow('outage:ratings-v6'),undefined);assert.equal((await readState({limit:1})).dataRunId,'good');
 assert.equal(runRow('outage').stage,9,'the scan itself continues');
});

test('a scan in flight at upgrade supersedes a half written early list and republishes a finished one',async()=>{
 for(const oldStatus of ['running','partial']){
  await reset();const companies=[listing('FLY1',1),listing('FLY2',2)];await addPublished('old',companies);
  await addRun('fly',live(30)(companies),{stage:10,offset:0,kinds:['quotes','candidates','history'],queue:'[]'});
  for(const company of companies)await insertSnapshot('fly',snapshotOf(company)).run();
  await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,stage,strategy_hash) VALUES('fly:ratings-v5',?,?,?,'Directory ratings · full',2,?,?)").bind(iso(0),iso(.1),oldStatus,oldStatus==='partial'?13:0,currentHash()).run();
  await insertSnapshot('fly:ratings-v5',snapshotOf(companies[0])).run();
  let ticks=0;while(runRow('fly:ratings-v6')?.status!=='partial'&&ticks++<10)await processScanBatch('fly');
  assert.equal(payload('fly:ratings-v6','FLY1').price,30);assert.equal(runRow('fly:ratings-v5').status,oldStatus==='running'?'failed':'partial');
  assert.equal((await readState({limit:1})).dataRunId,'fly:ratings-v6');
 }
});

test('a failing early list neither stops the scan nor touches its provider retries',async()=>{
 await reset();const companies=[listing('RET1',1)],queue=JSON.stringify([{company:{ticker:'RET1',cik:1},attempt:1}]);
 await addRun('broken',companies,{stage:10,offset:1,kinds:['history'],queue});await insertSnapshot('broken',snapshotOf(companies[0])).run();
 for(let attempt=0;attempt<2;attempt++){const tick=await processScanBatch('broken');assert.equal(tick.ratingPublication.done,false);assert.equal(runRow('broken').retry_queue,queue);assert.equal(runRow('broken').status,'running');}
 setHistoryResult({history:[{date:iso(1).slice(0,10),close:10,volume:100}],splits:[],source:'TEST_ONLY',url:'https://example.test',availableAt:iso(0),retrievedAt:iso(0)});
 assert.equal((await processScanBatch('broken')).run.stage,11);
});

test('quotes of a stalled scan are refreshed once, resumably, and applied to saved rows',async()=>{
 await reset();const companies=Array.from({length:250},(_,index)=>listing(`ST${String(index).padStart(3,'0')}`,index+1));
 await addRun('stalled',companies,{stage:10,offset:250,capturedAt:iso(40),kinds:['quotes','history']});for(const company of companies.slice(0,120))await insertSnapshot('stalled',snapshotOf(company)).run();
 let calls=0;setBulkQuoteTransform(rows=>{calls++;return live(21)(rows);});
 // A zero budget stops after the state is saved; a tick clock allows one page at a time.
 let clock=Date.now();const step=()=>clock+=10;
 let result=await refreshStaleQuotes(runRow('stalled'),100,55,step);assert.equal(result.done,false);assert(calls>=1&&calls<3);
 let ticks=0;while(!result.done&&ticks++<60)result=await refreshStaleQuotes(runRow('stalled'),100,55,step);
 assert.equal(result.done,true);assert.equal(calls,3,'each page is requested once despite interruptions');assert.equal(result.state.outcome,'refreshed');
 const saved=payload('stalled','ST119');assert.equal(saved.price,21);assert(Date.parse(saved.provenance.price.availableAt)>Date.now()-DAY);
 await refreshStaleQuotes(runRow('stalled'),100);assert.equal(calls,3,'fresh quotes are not refreshed again');
});

test('quotes refreshed before scoring reach the candidate pages',async()=>{
 await reset();const companies=[listing('CAND',1)];await addRun('cand',companies,{stage:9,capturedAt:iso(40),kinds:['quotes','candidates']});setBulkQuoteTransform(live(22));
 for(let tick=0;tick<5&&runRow('cand').stage===9;tick++)await processScanBatch('cand');
 assert.equal(payload('cand','CAND').price,22);assert.equal(payload('cand:ratings-v6','CAND').price,22);
});

test('a dead quote provider is tried once per episode and cannot replace a fresher list',async()=>{
 await reset();const companies=Array.from({length:500},(_,index)=>listing(`DEAD${String(index).padStart(3,'0')}`,index+1));
 await addPublished('fresher',companies.slice(0,2));
 await addRun('dead',companies,{stage:11,offset:0,capturedAt:iso(40),kinds:['quotes']});await db().prepare("UPDATE strategy_runs SET total=1 WHERE id='dead'").run();
 await db().prepare('INSERT INTO raw_cache(key,source,retrieved_at,payload) VALUES(?,?,?,?)').bind('universe:dead:opportunity:0','fixture',iso(0),JSON.stringify([{ticker:'DEAD000',cik:1}])).run();
 for(const company of companies.slice(0,3))await insertSnapshot('dead',snapshotOf(company)).run();
 let calls=0;setBulkQuoteTransform(rows=>{calls++;return rows;});
 let ticks=0,last;do last=await processScanBatch('dead');while(!last.done&&ticks++<10);
 assert.equal(last.done,true);assert.equal(calls,3,'three empty pages prove the outage');assert.equal((await readQuoteRefresh('dead')).outcome,'unavailable');
 assert.equal(runRow('dead').status,'failed');assert.match(runRow('dead').error,/القائمة السابقة/);assert.equal((await readState({limit:1})).dataRunId,'fresher');
 // The same scan finishes normally when the history stage renewed its prices.
 await db().prepare("UPDATE strategy_runs SET status='running',stage=11,offset=0,error=NULL WHERE id='dead'").run();
 for(const company of companies.slice(0,3)){const row=snapshotOf(company);row.provenance.price.periodEnd=iso(0).slice(0,10);await insertSnapshot('dead',row).run();}
 const renewed=await processScanBatch('dead');assert.equal(renewed.run.status,'complete');assert.equal(calls,3);
});

const YAHOO='Yahoo Finance chart API · split-adjusted daily history and split events';
const tradingBars=(from,to,close=10)=>{const out=[];for(let days=from;days>=to;days--)if(new Date(iso(days)).getUTCDay()%6)out.push({date:iso(days).slice(0,10),close,open:close,high:close,low:close,volume:1000});return out;};
const yahoo=history=>({history,splits:[],source:YAHOO,url:'https://query1.finance.yahoo.com/v8/finance/chart/X?period1=5&period2=9&events=div%2Csplits',retrievedAt:iso(0),availableAt:iso(0)});
const historyRun=async(id,companies,queue='[]',offset=0)=>{await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,stage,offset,universe,strategy_hash,retry_queue) VALUES(?,?,?,'running',?,?,10,?,?,?,?)").bind(id,iso(0),iso(0),SOURCE,companies.length,offset,JSON.stringify(companies),currentHash(),queue).run();for(const company of companies)await insertSnapshot(id,snapshotOf(company,{securityType:company.securityType})).run();};

test('unrated issue types keep their listing with a reason, without requests, failures or retries',async()=>{
 await reset();const companies=['warrant','right','unit','preferred','unknown','common'].map((securityType,index)=>listing(`T-${securityType}`,index+1,{securityType}));
 await historyRun('types',companies);const before=historyRequests.length;
 const tick=await processScanBatch('types'); // The mock provider fails every request.
 const requested=new Set(historyRequests.slice(before).map(([symbol])=>symbol));assert.deepEqual(requested,new Set(['SPY','T-unknown','T-common']));
 assert.equal(tick.run.failed,2);assert.equal(tick.run.retryPending,2);
 const skipped=payload('types','T-warrant');assert(skipped.dataIssues.includes(historySkipReason({securityType:'warrant'})));assert(!skipped.dataIssues.some(issue=>issue.startsWith('تعذّر تحميل تاريخ')));assert.equal(historySkipReason({securityType:'unknown'}),null);
 // A retry queue saved by the previous version drops its warrant without a request.
 await reset();await historyRun('old-queue',[companies[0]],JSON.stringify([{company:companies[0],attempt:1}]),1);await db().prepare("UPDATE strategy_runs SET failed=1 WHERE id='old-queue'").run();
 const calls=historyRequests.length,upgraded=await processScanBatch('old-queue');assert.equal(upgraded.run.stage,11);assert.equal(upgraded.run.failed,0);assert(!historyRequests.slice(calls).some(([symbol])=>symbol==='T-warrant'));
});

test('history requests only recent days when cached bars agree and everything after a split',async()=>{
 for(const split of [false,true]){
  await reset();const company=listing('INC',1),key=`scan-history:v3:INC:${iso(6).slice(0,10)}`;await historyRun('inc',[company]);
  const cached={...yahoo(tradingBars(550,7)),retrievedAt:iso(6),splitReviewCoverageStart:iso(550).slice(0,10),requestedLookbackDays:550};
  await db().prepare('INSERT INTO raw_cache(key,source,retrieved_at,payload) VALUES(?,?,?,?)').bind(key,YAHOO,iso(6),await encodeHistoryCache(cached)).run();
  const before=historyRequests.length;setHistoryResult(yahoo(tradingBars(20,1,split?5:10)));
  await processScanBatch('inc');const calls=historyRequests.slice(before).filter(([symbol])=>symbol==='INC').map(call=>call[2]);
  assert(calls[0]<30);assert.deepEqual(calls.slice(1),split?[550]:[]);
  const rows=sqlite.prepare("SELECT key,payload FROM raw_cache WHERE key LIKE 'scan-history:v3:INC:%'").all();assert.equal(rows.length,1,'one cached copy per ticker');assert.notEqual(rows[0].key,key);
  const saved=await decodeHistoryCache(rows[0].payload);assert.equal(saved.history.at(-1).date,tradingBars(20,1).at(-1).date);
  if(!split){assert.equal(saved.history.length,tradingBars(550,1).length);assert.equal(payload('inc','INC').low52w,10);assert(payload('inc','INC').ma30w!=null);}
 }
});

test('listings not started within the history budget wait for the next tick',async()=>{
 await reset();const companies=Array.from({length:20},(_,index)=>listing(`SLOW${index}`,index+1));await historyRun('slow',companies);
 const realNow=Date.now;let offset=0;Date.now=()=>realNow()+offset;
 setHistoryResult(yahoo(tradingBars(550,1)));const provider=await import('./providers.mjs');assert(provider.historyCalls>=0);
 // Every snapshot read by the first wave moves the clock past the budget.
 const original=sqlite.prepare.bind(sqlite);sqlite.prepare=sql=>{if(sql.startsWith('SELECT retrieved_at,payload FROM raw_cache'))offset+=5_000;return original(sql);};
 try{const tick=await processScanBatch('slow');assert(tick.run.offset>=6&&tick.run.offset<20,`offset ${tick.run.offset}`);assert.equal(tick.run.stage,10);}finally{sqlite.prepare=original;Date.now=realNow;}
 await db().prepare("UPDATE strategy_runs SET lease_until=0 WHERE id='slow'").run();
 assert.equal((await processScanBatch('slow')).run.stage,11);
});

test('Company Facts come from the bulk copy with its download date, widen the cursor and fall back live',async()=>{
 await reset();
 const fs=await import('node:fs'),os=await import('node:os'),path=await import('node:path'),{gzipSync}=await import('node:zlib'),{listenSecBulk}=await import('../../scripts/sec-bulk-server.mjs');
 const mount=fs.mkdtempSync(path.join(os.tmpdir(),'radar-bulk-')),root=path.join(mount,'sec-bulk'),retrievedAt=iso(.2);
 fs.mkdirSync(path.join(root,'companyfacts','g'),{recursive:true});
 fs.writeFileSync(path.join(root,'companyfacts.json'),JSON.stringify({dataset:'companyfacts',generation:'g',lastModified:iso(.3),retrievedAt}));
 const payload=cik=>({cik,entityName:'Synthetic',facts:{'us-gaap':{Revenues:{units:{USD:[{start:'2025-01-01',end:'2025-12-31',val:100,filed:'2026-02-01',form:'10-K',accn:'0000000000-26-000001',fy:2025,fp:'FY'}]}}}}});
 const companies=Array.from({length:80},(_,index)=>listing(`BULK${index}`,7000+index));
 for(const company of companies.slice(0,79))fs.writeFileSync(path.join(root,'companyfacts','g',`${String(company.cik).padStart(10,'0')}.json.gz`),gzipSync(JSON.stringify(payload(company.cik))));
 const {server,token,url}=await listenSecBulk(mount);Object.assign(process.env,{RADAR_SEC_BULK_URL:url,RADAR_SEC_BULK_TOKEN:token});
 const original=globalThis.fetch,live=[],skipEarlyList=id=>db().prepare('INSERT INTO raw_cache(key,source,retrieved_at,payload) VALUES(?,?,?,?)').bind(`directory-rating:v6:${id}`,'fixture',iso(0),'{"done":true}').run();
 globalThis.fetch=async(input,init)=>{const target=String(input?.url??input);if(target.startsWith(url))return original(input,init);live.push(target);return new Response(JSON.stringify(payload(Number(target.match(/CIK(\d+)/)[1]))),{headers:{'content-type':'application/json'}});};
 await addRun('bulk-facts',companies,{stage:5,kinds:['candidates']});await skipEarlyList('bulk-facts');
 try{
  const first=await processScanBatch('bulk-facts');assert.equal(first.run.stage,9,'all 80 issuers fit one tick');assert.deepEqual(live,['https://data.sec.gov/api/xbrl/companyfacts/CIK0000007079.json']);
  const stored=JSON.parse(sqlite.prepare('SELECT payload FROM bulk_fundamentals WHERE run_id=? AND cik=7000').get('bulk-facts').payload);assert.equal(stored.revenue.observedAt,retrievedAt);
  const liveRow=JSON.parse(sqlite.prepare('SELECT payload FROM bulk_fundamentals WHERE run_id=? AND cik=7079').get('bulk-facts').payload);assert(Date.parse(liveRow.revenue.observedAt)>Date.parse(retrievedAt),'a live answer keeps its own fetch time');
  // Without the copy, the cursor returns to its usual width.
  await reset();await addRun('no-bulk',companies,{stage:5,kinds:['candidates']});await skipEarlyList('no-bulk');process.env.RADAR_SEC_BULK='0';live.length=0;
  assert.equal((await processScanBatch('no-bulk')).run.offset,36);assert.equal(live.length,36);
 }finally{globalThis.fetch=original;server.closeAllConnections();server.close();delete process.env.RADAR_SEC_BULK;delete process.env.RADAR_SEC_BULK_URL;delete process.env.RADAR_SEC_BULK_TOKEN;fs.rmSync(mount,{recursive:true,force:true});}
});
