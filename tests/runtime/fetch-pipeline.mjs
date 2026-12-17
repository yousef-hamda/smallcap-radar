import test from 'node:test';
import assert from 'node:assert/strict';
import {sqlite} from './env.mjs';
import {setHistoryResult,setBulkQuoteTransform,historyRequests,resetOpportunityCalls,setOpportunityResearchResult} from './providers.mjs';
import {fixtures} from '../../.test-build/fixtures.mjs';
import {ensureSchema,db,currentHash,insertSnapshot,readState,invalidateStateCache,advanceRunEvaluationsBatch} from '../../.test-build/storage.mjs';
import {processScanBatch} from '../../.test-build/scanner.mjs';
import {marketWeekdaysBetween,applyNewerQuotes,freshQuoteShare,refreshStaleQuotes,readQuoteRefresh} from '../../.test-build/quote-refresh.mjs';
globalThis.fetch=async input=>{throw Error(`unexpected network request: ${input}`);};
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
