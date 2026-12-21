import {evaluateOpportunityDossier,opportunityDossierFromSnapshot} from '../../.test-build/opportunity-dossier.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {sqlite,env as runtimeEnv} from './env.mjs';
// Portfolio reads look up the official shekel rate. Keep every test off the network.
const boiCsv=rows=>['SERIES_CODE,BASE_CURRENCY,COUNTER_CURRENCY,DATA_TYPE,UNIT_MULT,TIME_PERIOD,OBS_VALUE',...rows.map(([date,rate])=>`RER_USD_ILS,USD,ILS,OF00,0,${date},${rate}`)].join('\n');
const networkFetch=globalThis.fetch;globalThis.fetch=async(input,init)=>String(input?.url??input).includes('edge.boi.gov.il')?new Response(boiCsv([['2025-12-31',3.5],['2026-01-01',3.6]])):networkFetch(input,init);
import {scanProgress} from '../../.test-build/scan-progress.mjs';
import {visitor} from '../../.test-build/visitor.mjs';
import {body as parseBody} from '../../.test-build/http.mjs';
import {numeric,parseNews,fetchJson} from '../../.test-build/providers.mjs';
import {reconcile} from '../../.test-build/reconcile.mjs';
import {setHistoryResult,setOpportunityResearchResult,setUniverse,setBulkQuoteTransform,universeCalls,setIntradayResult,opportunityCalls,resetOpportunityCalls,historyRequests,setObservedCompanyDescription,HistoricalSessionsUnavailableError} from './providers.mjs';
import {evaluateStrategy} from '../../.test-build/engine.mjs';
import {proxyOpportunityEvidence} from '../../.test-build/opportunity-proxies.mjs';
import {opportunitySpecHash} from '../../.test-build/opportunity-spec.mjs';
import {fixtures} from '../../.test-build/fixtures.mjs';
import {ensureSchema,db,currentHash,readState,insertSnapshot,invalidateStateCache,readResearchConflictCount,migrateCompatibleAcquisitionRuns,publishResearchFitRankProjectionBatch,publishRunAggregatesBatch,advanceRunEvaluationsBatch} from '../../.test-build/storage.mjs';
import {processScanBatch,startScan,historyCandidate,preliminaryCandidates} from '../../.test-build/scanner.mjs';
import {decodeHistoryCache} from '../../.test-build/history-cache.mjs';
import {hasVerifiedShareRatio} from '../../.test-build/research.mjs';
import {GET,POST} from '../../.test-build/radar-api.mjs';
import {GET as recoverGET,POST as recoverPOST} from '../../.test-build/recover-api.mjs';
import {GET as reportGET} from '../../.test-build/scan-report-api.mjs';
import {GET as companyGET} from '../../.test-build/company-api.mjs';
import {GET as exportGET} from '../../.test-build/export-api.mjs';
import {reserveProviderRequest} from '../../.test-build/provider-quota.mjs';
import {enforceRequestLimit} from '../../.test-build/request-rate-limit.mjs';
import {publishDirectoryRatings} from '../../.test-build/directory-rating.mjs';
import {scheduledScanTick} from '../../.test-build/scheduled-scan.mjs';
import {archivedWriteStatements,restoreArchivedRow} from '../../.test-build/snapshot-archive.mjs';
import {GET as favoriteQuotesGET} from '../../.test-build/favorite-quotes-api.mjs';
import {GET as chartGET} from '../../.test-build/chart-api.mjs';
import {createEphemeralCache} from '../../.test-build/ephemeral-cache.mjs';
import worker from '../../.test-build/worker.mjs';
import {validPushSubscription} from '../../.test-build/push-validation.mjs';
import {createECDH,randomBytes} from 'node:crypto';
import {fetchBulkFundamentals} from '../../.test-build/bulk.mjs';
import {importSchema} from '../../.test-build/validation.mjs';
import {apiJson} from '../../.test-build/client-json.mjs';
import {calculatePortfolio,buildPerformanceSeries,validateLedger} from '../../.test-build/portfolio.mjs';
import {peerContext,uniqueIssuerPeers} from '../../.test-build/opportunity-peers.mjs';
import {industryObservation} from '../../.test-build/opportunity-metrics.mjs';
import {buildIndustryContext,buildIndustryDistributions} from '../../.test-build/industry-grades.mjs';
import {GET as portfolioGET,POST as portfolioPOST,PUT as portfolioPUT,DELETE as portfolioDELETE} from '../../.test-build/portfolio-api.mjs';
import {GET as portfolioHistoryGET} from '../../.test-build/portfolio-history-api.mjs';
import {GET as portfolioLogoGET} from '../../.test-build/portfolio-logo-api.mjs';
import {GET as accountGET,POST as accountPOST} from '../../.test-build/account-api.mjs';
import {mergeOwnerData} from '../../.test-build/account.mjs';
import webpush from 'web-push';
import {secUserAgent,secUserAgentCacheVersion} from '../../.test-build/sec-user-agent.mjs';
await ensureSchema();
const base=fixtures[0];
async function finishEvaluation(runId,batchSize=80){let result=await advanceRunEvaluationsBatch(runId,batchSize),ticks=0;while(!result.done&&ticks++<2000)result=await advanceRunEvaluationsBatch(runId,batchSize);assert.equal(result.done,true,`evaluation repair should finish for ${runId}: ${sqlite.prepare('SELECT error FROM opportunity_evaluation_jobs WHERE run_id=?').get(runId)?.error??''}`);return result;}
process.env.SEC_USER_AGENT??='SmallCapRadar/2.2 (contact: tests@example.com)';
// Release guards keep an already published list; tests about publication
// mechanics hide the other fixtures' lists so none is there to keep.
const hideOtherLists=()=>db().prepare("UPDATE strategy_runs SET source=source||' #hidden' WHERE source NOT LIKE '% #hidden'").run();
const showOtherLists=()=>db().prepare("UPDATE strategy_runs SET source=substr(source,1,length(source)-8) WHERE source LIKE '% #hidden'").run();

test('database-backed request limiter coordinates fixed-window quotas by client',async()=>{
 const request=new Request('https://radar.test/api/rate-limit',{headers:{'cf-connecting-ip':'198.51.100.1','x-forwarded-for':'192.0.2.77, 198.51.100.9'}}),now=1_800_000_000_000;
 await enforceRequestLimit(request,'rate-test',2,60_000,now);await enforceRequestLimit(new Request(request.url,{headers:{'cf-connecting-ip':'203.0.113.8','x-forwarded-for':'192.0.2.77, 198.51.100.9'}}),'rate-test',2,60_000,now+1);
 await assert.rejects(()=>enforceRequestLimit(request,'rate-test',2,60_000,now+2),error=>error.status===429);
 await enforceRequestLimit(new Request(request.url,{headers:{'x-forwarded-for':'192.0.2.78'}}),'rate-test',2,60_000,now+2);
 await enforceRequestLimit(request,'global-rate-test',1,60_000,now,'global');
 await assert.rejects(()=>enforceRequestLimit(new Request(request.url,{headers:{'cf-connecting-ip':'192.0.2.78'}}),'global-rate-test',1,60_000,now+1,'global'),error=>error.status===429);
 const noForwarded=new Request(request.url,{headers:{'x-real-ip':'192.0.2.77'}});await enforceRequestLimit(noForwarded,'missing-forwarded-test',1,60_000,now);
 await assert.rejects(()=>enforceRequestLimit(new Request(request.url,{headers:{'x-real-ip':'203.0.113.99'}}),'missing-forwarded-test',1,60_000,now+1),error=>error.status===429);
});
test('public snapshot import fails closed unless an operator publication secret is configured',async()=>{
 const previous=runtimeEnv.RANK_IMPORT_SECRET;delete runtimeEnv.RANK_IMPORT_SECRET;
 try{const response=await POST(new Request('https://radar.test/api/radar',{method:'POST',headers:{origin:'https://radar.test','content-type':'application/json'},body:JSON.stringify({action:'import',records:[base]})}));assert.equal(response.status,403);}
 finally{if(previous===undefined)delete runtimeEnv.RANK_IMPORT_SECRET;else runtimeEnv.RANK_IMPORT_SECRET=previous;}
});
// Changed (sector rating models): the proxies are now the sector model's
// component grades (rubric v6), a listing needs an SEC industry to have a
// model, and insider purchases are no longer a scored input. The safety
// assertions are kept: bounded grades, no claim of full coverage, no timing
// points from unknown or unadjusted history, and no points from an insider
// purchase without context.
test('qualitative opportunity proxies produce auditable bounded grades without claiming full coverage',()=>{
 const now='2200-01-01T00:00:00.000Z',sec={source:'SEC EDGAR Company Facts',url:'https://data.sec.gov/api/xbrl/companyfacts/CIK0000000000.json',periodEnd:now.slice(0,10),availableAt:now,retrievedAt:now,rightsStatus:'public-domain',confidence:'high'};
 const snapshot={...base,asOf:now,evSales:2,revenueGrowth:0.2,grossMargin:0.4,operatingMarginTrend:0.03,cash:100,debt:50,dilution:0.02,price:12,low52w:8,high52w:16,ma30w:10,return12m:0.15,nextEarnings:'2200-02-01',provenance:{...Object.fromEntries(['evSales','revenueGrowth','grossMargin','operatingMarginTrend','cash','debt','dilution','price','low52w','high52w','ma30w','return12m'].map(key=>[key,sec])),industryModel:{...sec,source:'SEC EDGAR submissions · issuer SIC classification',tag:'SIC 3571: Electronic Computers'}}};
 const evidence=proxyOpportunityEvidence(snapshot);
 for(const id of ['valuation','competitivePosition','downsideRisk','technicalTiming']){assert(evidence[id]);assert(Number(evidence[id].score)>=0&&Number(evidence[id].score)<=10);assert(evidence[id].calculation?.rubricId===`${id}-model-v7-sector`);}
 assert.ok(evidence.valuation.coveragePct<100);assert.equal(evidence.valuation.confidence,'low');
 assert.equal(evidence.technicalTiming.score,0,'unknown or unadjusted market history cannot earn proxy timing points');
 const adjusted={...snapshot,provenance:{...snapshot.provenance}};for(const key of ['low52w','high52w','ma30w','return12m'])adjusted.provenance[key]={...adjusted.provenance[key],source:'Yahoo Finance chart API · split-adjusted daily history and split events'};
 assert.ok(proxyOpportunityEvidence(adjusted).technicalTiming.score>0,'verified split-adjusted Yahoo history may supply bounded proxy timing points');
 const insider={...snapshot,insiderBuyValue:1,provenance:{...snapshot.provenance,insiderBuyValue:{source:'SEC ownership filing',url:'https://www.sec.gov/Archives/edgar/data/1/000000000126000001/ownership.xml',periodEnd:now.slice(0,10),availableAt:now,retrievedAt:now,rightsStatus:'public-domain'}}};
 const insiderModel=proxyOpportunityEvidence(insider).management,withoutInsider=proxyOpportunityEvidence(snapshot).management;
 assert.equal(insiderModel.score,withoutInsider.score,'an insider purchase without ownership or compensation context earns nothing');assert.ok(!insiderModel.calculation.inputs.some(item=>item.name.startsWith('insider')));
});
test('an empty database is not mislabeled as a stale snapshot',async()=>{const state=await readState({strategy:'opportunity'});assert.equal(state.dataRun,null);assert.equal(state.summary.stale,false);});
test('schema initialization tolerates another isolate winning a conditional column migration',async()=>{
 await db().prepare('ALTER TABLE strategy_runs DROP COLUMN directory_version').run();
 await db().prepare('ALTER TABLE push_subscriptions DROP COLUMN owner').run();
 const original=runtimeEnv.DB,targets=new Map([['ALTER TABLE strategy_runs ADD COLUMN directory_version INTEGER NOT NULL DEFAULT 0','directory_version'],["ALTER TABLE push_subscriptions ADD COLUMN owner TEXT NOT NULL DEFAULT ''",'owner']]);
 runtimeEnv.DB={prepare(sql){if(targets.has(sql))return{run:async()=>{await original.prepare(sql).run();throw Error(`duplicate column name: ${targets.get(sql)}`)}};return original.prepare(sql)},batch:statements=>original.batch(statements)};
 try{
  const cold=await import(`../../.test-build/storage.mjs?concurrent-migration=${Date.now()}`);
  await cold.ensureSchema();
  assert((await db().prepare('PRAGMA table_info(strategy_runs)').all()).results.some(column=>column.name==='directory_version'));
  assert((await db().prepare('PRAGMA table_info(push_subscriptions)').all()).results.some(column=>column.name==='owner'));
 }finally{runtimeEnv.DB=original;}
});
test('a running scan with partial rows does not replace the last completed full scan across rubric versions',async()=>{
 const old='2200-01-01T00:00:00.000Z',active='2201-01-01T00:00:00.000Z';
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,processed,stage,strategy_hash) VALUES('prior-complete',?,?,'complete','Bulk Quotes/SEC Frames · full',1,1,13,'prior-rubric')").bind(old,old).run();
 await insertSnapshot('prior-complete',{...base,symbol:'PRIOR'}).run();
 await finishEvaluation('prior-complete');
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,processed,stage,strategy_hash) VALUES('new-running',?,?,'running','Bulk Quotes/SEC Frames · full',1,1,10,?)").bind(active,active,currentHash()).run();
 await insertSnapshot('new-running',{...base,symbol:'INCOMPLETE',opportunityResearch:undefined}).run();
 invalidateStateCache();const state=await readState({strategy:'opportunity',opportunityState:'all',limit:10});
 assert.equal(state.run.id,'new-running');assert.equal(state.dataRunId,'prior-complete');assert.equal(state.summary.stale,true);
 assert.deepEqual(state.snapshots.map(snapshot=>snapshot.symbol),['PRIOR']);
 await insertSnapshot('new-running',{...base,symbol:'INCOMPLETE',opportunityResearch:undefined}).run();
 invalidateStateCache();
 const originalPrepare=runtimeEnv.DB.prepare;
 runtimeEnv.DB.prepare=sql=>{
  if(/^SELECT id,symbol,payload,evaluation FROM fundamental_snapshots/.test(sql))throw Error('unrelated scan write invalidated completed-run ranking cache');
  return originalPrepare(sql);
 };
 try{const unchanged=await readState({strategy:'opportunity',opportunityState:'all',limit:10});assert.equal(unchanged.dataRunId,'prior-complete');}
 finally{runtimeEnv.DB.prepare=originalPrepare;}
 await db().prepare("UPDATE strategy_runs SET status='complete',stage=13 WHERE id='new-running'").run();
 await finishEvaluation('new-running');
 invalidateStateCache();const completed=await readState({strategy:'opportunity',opportunityState:'all',limit:10});
 assert.equal(completed.dataRunId,'new-running');assert.equal(completed.summary.stale,false);
 assert.deepEqual(completed.snapshots.map(snapshot=>snapshot.symbol),['INCOMPLETE']);
 await db().prepare("DELETE FROM fundamental_snapshots WHERE run_id IN ('prior-complete','new-running')").run();
 await db().prepare("DELETE FROM strategy_runs WHERE id IN ('prior-complete','new-running')").run();invalidateStateCache();
});
test('legacy scoring snapshots are re-evaluated in bounded batches and preserve their visible evidence queue',async()=>{
 const now='2201-01-01T00:00:00.000Z';await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,processed,stage,strategy_hash) VALUES('legacy-rating',?,?,'complete','Legacy full scan',2,2,13,'retired-opportunity-hash')").bind(now,now).run();
 await insertSnapshot('legacy-rating',{...base,symbol:'LEGACY-B'}).run();await insertSnapshot('legacy-rating',{...base,symbol:'LEGACY-A'}).run();
 await finishEvaluation('legacy-rating');
 invalidateStateCache();const result=await readState({strategy:'opportunity',opportunityState:'needs-research',limit:1});
 assert.equal(result.summary.stale,true);assert.equal(result.summary.total,2);assert.equal(result.summary.opportunityRanked,2);assert.equal(result.snapshots.length,1);assert.equal(result.snapshots[0].symbol,'LEGACY-A');assert.equal(result.page.hasMore,true);
 const persisted=await db().prepare("SELECT evaluation FROM fundamental_snapshots WHERE run_id='legacy-rating' AND symbol='LEGACY-A'").first();
 assert.equal(JSON.parse(persisted.evaluation).opportunity.hash,result.storedEvaluations[0].opportunity.hash);
 invalidateStateCache();const resumed=await readState({strategy:'opportunity',opportunityState:'needs-research',limit:1});
 assert.equal(resumed.storedEvaluations[0].opportunity.hash,result.storedEvaluations[0].opportunity.hash);assert.equal(resumed.storedEvaluations[0].opportunity.score,result.storedEvaluations[0].opportunity.score);
 await db().prepare("DELETE FROM fundamental_snapshots WHERE run_id='legacy-rating'").run();await db().prepare("DELETE FROM strategy_runs WHERE id='legacy-rating'").run();invalidateStateCache();
});
test('large legacy evaluator backfill persists current-hash rows across keyset batches',async()=>{
 const now='2202-01-01T00:00:00.000Z',count=501;
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,processed,stage,strategy_hash) VALUES('legacy-backfill',?,?,'complete','Legacy full scan',?,?,13,'retired-opportunity-hash')").bind(now,now,count,count).run();
 for(let start=0;start<count;start+=100){const batch=[];for(let index=start;index<Math.min(count,start+100);index++){const symbol=`MIGRATE-${String(index).padStart(4,'0')}`,snapshot={...base,symbol,asOf:now,provenance:{...base.provenance,price:{...base.provenance.price,periodEnd:'2201-12-31',availableAt:'2201-12-31T21:00:00Z',retrievedAt:'2201-12-31T22:00:00Z'}}};batch.push(db().prepare('INSERT INTO fundamental_snapshots(id,run_id,symbol,as_of,payload,evaluation) VALUES(?,?,?,?,?,?)').bind(`legacy-backfill:${symbol}`,'legacy-backfill',symbol,now,JSON.stringify(snapshot),JSON.stringify({opportunity:{hash:'retired-opportunity-hash'}})));}await db().batch(batch);}
 await hideOtherLists();try{await finishEvaluation('legacy-backfill',80);}finally{await showOtherLists();}
 const originalPrepare=runtimeEnv.DB.prepare;
 runtimeEnv.DB.prepare=sql=>{
  if(/^SELECT payload,evaluation FROM fundamental_snapshots WHERE run_id=\? AND/.test(sql)&&!/LIMIT/.test(sql))throw Error('stale scan attempted an unbounded payload read');
  return originalPrepare(sql);
 };
 let first;
 try{invalidateStateCache();first=await readState({strategy:'opportunity',opportunityState:'needs-research',limit:1});}
 finally{runtimeEnv.DB.prepare=originalPrepare;}
 assert.equal(first.summary.total,count);assert.equal(first.snapshots[0].symbol,'MIGRATE-0000');assert.equal(first.page.hasMore,true);
 const persisted=await db().prepare("SELECT evaluation FROM fundamental_snapshots WHERE run_id='legacy-backfill' AND symbol='MIGRATE-0500'").first();
 assert.equal(JSON.parse(persisted.evaluation).opportunity.hash,first.storedEvaluations[0].opportunity.hash);
 invalidateStateCache();const restarted=await readState({strategy:'opportunity',opportunityState:'needs-research',limit:1});
 assert.equal(restarted.summary.total,count);assert.equal(restarted.storedEvaluations[0].opportunity.hash,first.storedEvaluations[0].opportunity.hash);
 await db().prepare("DELETE FROM fundamental_snapshots WHERE run_id='legacy-backfill'").run();await db().prepare("DELETE FROM strategy_runs WHERE id='legacy-backfill'").run();invalidateStateCache();
});
const run=(patch={})=>({id:'test',status:'running',source:'Bulk Quotes/SEC Frames v7 · full',stage:0,offset:0,total:100,processed:0,failed:0,retryPending:0,...patch});
test('SEC identity accepts a reachable-contact override and rejects unsafe or noreply values',()=>{
 assert.equal(secUserAgent('SmallCapRadar/2.2 (contact: data-admin@example.com)'),'SmallCapRadar/2.2 (contact: data-admin@example.com)');
 assert.equal(secUserAgent('SmallCapRadar/2.2  '),null);
 assert.equal(secUserAgent('SmallCapRadar (contact: user@users.noreply.github.com)'),null);
 assert.equal(secUserAgent('SmallCapRadar/2.2 (contact: user@example.com)\r\nInjected: yes'),null);
 assert.equal(secUserAgent(`SmallCapRadar (${ 'x'.repeat(257) }@example.com)`),null);
 assert.equal(secUserAgent('  '),null);
});
test('SEC profile-cache generations use an explicit non-sensitive operator revision',()=>{
 const previous=process.env.SEC_USER_AGENT,previousRevision=process.env.SEC_USER_AGENT_CACHE_REVISION;
 try{delete process.env.SEC_USER_AGENT;const unconfigured=secUserAgentCacheVersion();assert.match(unconfigured,/unconfigured/);process.env.SEC_USER_AGENT='SmallCapRadar/2.2 (contact: data-admin@example.com)';process.env.SEC_USER_AGENT_CACHE_REVISION='1';const first=secUserAgentCacheVersion();assert.equal(first,'v27-configured-1');process.env.SEC_USER_AGENT='SmallCapRadar/2.2 (contact: another@example.com)';assert.equal(secUserAgentCacheVersion(),first);process.env.SEC_USER_AGENT_CACHE_REVISION='2';assert.notEqual(secUserAgentCacheVersion(),first);process.env.SEC_USER_AGENT='SmallCapRadar (contact: user@users.noreply.github.com)';assert.equal(secUserAgentCacheVersion(),unconfigured);}
 finally{if(previous===undefined)delete process.env.SEC_USER_AGENT;else process.env.SEC_USER_AGENT=previous;if(previousRevision===undefined)delete process.env.SEC_USER_AGENT_CACHE_REVISION;else process.env.SEC_USER_AGENT_CACHE_REVISION=previousRevision;}
});
test('company profile serves current-generation cached SEC history and exposes the Opportunity acquisition gap without internal cache metadata',async()=>{
 const now=new Date().toISOString(),snapshot={...base,opportunityResearch:{earnings:{providerStatus:'unavailable',providerMessage:'HTTP 403',coverage:{annualPeriodsFound:0,quarterlyPeriodsFound:0,selectedUnit:'USD'},annual:[],quarterly:[],missing:['SEC Company Facts unavailable'],conflicts:[],limitations:['Standard SEC tags only'],readyForScoring:false},financialStrength:{providerStatus:'unavailable',metrics:{},missing:['SEC Company Facts unavailable'],conflicts:[],limitations:['Standard debt maturity coverage is partial'],readyForScoring:false}}};
 await db().prepare('INSERT OR REPLACE INTO raw_cache(key,source,retrieved_at,payload) VALUES(?,?,?,?)').bind(`deep:${secUserAgentCacheVersion()}:${snapshot.symbol}`,'test',now,JSON.stringify(snapshot)).run();
 const response=await companyGET(new Request(`https://radar.test/api/company?symbol=${snapshot.symbol}`));assert.equal(response.status,200);const payload=await response.json();assert.equal(payload.cached,true);assert.deepEqual(payload.snapshot.opportunityResearch,snapshot.opportunityResearch);assert.equal(Object.hasOwn(payload.snapshot,'__cacheKey'),false);
 const earnings=payload.evaluation.factors.find(factor=>factor.id==='earningsQuality');assert.equal(earnings.score,0);assert.equal(earnings.proxy,true);assert.equal(earnings.evidenced,false);assert.match(earnings.rationale,/SEC Company Facts status is unavailable.*HTTP 403/);
 const financial=payload.evaluation.factors.find(factor=>factor.id==='financialStrength');assert.equal(financial.score,0);assert.equal(financial.proxy,true);assert.equal(financial.evidenced,false);assert.match(financial.rationale,/0\/6 available; provider status unavailable/);
});
test('configured SEC identity retries instead of presenting a generic-identity cached profile',async()=>{
 const now=new Date().toISOString(),previous=process.env.SEC_USER_AGENT,snapshot={...base,symbol:'TEST'};
 await db().prepare('INSERT OR REPLACE INTO raw_cache(key,source,retrieved_at,payload) VALUES(?,?,?,?)').bind('deep:v11:TEST','generic-identity',now,JSON.stringify(snapshot)).run();
 process.env.SEC_USER_AGENT='SmallCapRadar/2.2 (contact: data-admin@example.com)';
 try{const response=await companyGET(new Request('https://radar.test/api/company?symbol=TEST'));assert.equal(response.status,503);}
 finally{if(previous===undefined)delete process.env.SEC_USER_AGENT;else process.env.SEC_USER_AGENT=previous;await db().prepare("DELETE FROM raw_cache WHERE key='deep:v11:TEST'").run();}
});
test('old profile generations without current insider coverage metadata are refreshed',async()=>{
 const now=new Date().toISOString(),snapshot={...base,symbol:'TEST'};
 await db().prepare('INSERT INTO raw_cache(key,source,retrieved_at,payload) VALUES(?,?,?,?)').bind('deep:v13:TEST','old-profile-schema',now,JSON.stringify(snapshot)).run();
 const response=await companyGET(new Request('https://radar.test/api/company?symbol=TEST'));
 assert.equal(response.status,503,'an old cached payload must not masquerade as a profile with the new diligence coverage contract');
 await db().prepare("DELETE FROM raw_cache WHERE key='deep:v13:TEST'").run();
});
test('saving a favorite resolves the latest v15 company cache before older profile generations',async()=>{
 const now=new Date().toISOString(),ownerSnapshot={...base,symbol:'V11FAV',opportunityResearch:{earnings:{providerStatus:'unavailable',providerMessage:'HTTP 403',coverage:{annualPeriodsFound:0,quarterlyPeriodsFound:0,selectedUnit:'USD'},annual:[],quarterly:[],missing:['SEC Company Facts unavailable'],conflicts:[],limitations:[],readyForScoring:false}}};
 await db().prepare('INSERT INTO raw_cache(key,source,retrieved_at,payload) VALUES(?,?,?,?)').bind('deep:v10:V11FAV','old-test',now,JSON.stringify({...ownerSnapshot,name:'old-cache'})).run();
 await db().prepare('INSERT INTO raw_cache(key,source,retrieved_at,payload) VALUES(?,?,?,?)').bind('deep:v11:V11FAV','new-test',now,JSON.stringify(ownerSnapshot)).run();
 await db().prepare('INSERT INTO raw_cache(key,source,retrieved_at,payload) VALUES(?,?,?,?)').bind('deep:v21:V11FAV','configured-sec-test',now,JSON.stringify({...ownerSnapshot,name:'configured-cache'})).run();
 const response=await POST(new Request('https://radar.test/api/radar',{method:'POST',headers:{origin:'https://radar.test','content-type':'application/json'},body:JSON.stringify({action:'favorite',symbol:'V11FAV',saved:true})}));
 assert.equal(response.status,200);const payload=await response.json();assert.deepEqual(payload.favorites,['V11FAV']);
 const saved=await db().prepare('SELECT payload FROM personal_watchlist WHERE symbol=?').bind('V11FAV').first();assert.equal(JSON.parse(saved.payload).name,'configured-cache');assert.equal(JSON.parse(saved.payload).opportunityResearch.earnings.providerStatus,'unavailable');await db().prepare('DELETE FROM personal_watchlist WHERE symbol=?').bind('V11FAV').run();await db().prepare("DELETE FROM raw_cache WHERE key='deep:v21:V11FAV'").run();
});
test('protected recovery restores one durable run and a one-time favorite claim',async()=>{
 const claimToken='a'.repeat(48),origin='https://example.test',visitorId='12345678-1234-4234-8234-123456789abc',cookie=`radar-visitor=${visitorId}`,owner=`visitor:${visitorId}`;
 const unauthorized=await POST(new Request(`${origin}/api/radar`,{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify({action:'restore',records:[base],final:true})}));assert.equal(unauthorized.status,401);
 const archived={...base,symbol:'RECOVER-ARCHIVED',name:'Archived recovery fixture'};
 const restored=await POST(new Request(`${origin}/api/radar`,{method:'POST',headers:{origin,'content-type':'application/json','x-radar-recovery':'TEST-ONLY-RECOVERY-SECRET'},body:JSON.stringify({action:'restore',records:[base,archived],final:true,claimToken,favoriteSymbols:[base.symbol,archived.symbol]})}));assert.equal(restored.status,200);const restoreResult=await restored.json();assert.equal(restoreResult.recovered,2);await finishEvaluation(restoreResult.runId);
 const archivedRow=await db().prepare('SELECT id,payload,evaluation FROM fundamental_snapshots WHERE run_id=? AND symbol=?').bind(restoreResult.runId,archived.symbol).first();await db().batch(await archivedWriteStatements(archivedRow.id,archivedRow.payload,archivedRow.evaluation,undefined,true));
 await db().prepare('INSERT INTO personal_watchlist(owner,symbol,created_at,payload) VALUES(?,?,?,?)').bind(owner,base.symbol,'2000-01-01','{"symbol":"ORIGINAL-FAVORITE","name":"Saved before recovery"}').run();
 // Seed the per-owner radar response cache before the recovery mutation.
 await GET(new Request(`${origin}/api/radar`,{headers:{cookie}}));
 const claimedBefore=sqlite.prepare('SELECT COUNT(*) AS count FROM recovery_bundles WHERE claimed_at IS NOT NULL').get().count;
 const link=await recoverGET(new Request(`${origin}/api/recover?token=${claimToken}`));assert.equal(link.status,200);assert.match(await link.text(),/method="post"/);assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM recovery_bundles WHERE claimed_at IS NOT NULL').get().count,claimedBefore);
 const claimed=await recoverPOST(new Request(`${origin}/api/recover`,{method:'POST',headers:{origin,'content-type':'application/x-www-form-urlencoded',cookie},body:`token=${claimToken}`}));assert.equal(claimed.status,302);assert.equal(claimed.headers.get('cache-control'),'no-store');
 assert.deepEqual((await (await GET(new Request(`${origin}/api/radar`,{headers:{cookie}}))).json()).favorites.sort(),[archived.symbol,base.symbol].sort());
 const originalFavorite=JSON.parse(sqlite.prepare('SELECT payload FROM personal_watchlist WHERE owner=? AND symbol=?').get(owner,base.symbol).payload);assert.equal(originalFavorite.name,'Saved before recovery');
 const recoveredFavorite=JSON.parse(sqlite.prepare('SELECT payload FROM personal_watchlist WHERE owner=? AND symbol=?').get(owner,archived.symbol).payload);assert.equal(recoveredFavorite.name,archived.name);assert(!recoveredFavorite.__archiveId);
 assert.equal((await recoverPOST(new Request(`${origin}/api/recover`,{method:'POST',headers:{origin,'content-type':'application/x-www-form-urlencoded',cookie},body:`token=${claimToken}`}))).status,410);
 await db().prepare('DELETE FROM personal_watchlist WHERE owner=?').bind(owner).run();await db().prepare('DELETE FROM fundamental_snapshots WHERE run_id=?').bind(restoreResult.runId).run();await db().prepare('DELETE FROM strategy_runs WHERE id=?').bind(restoreResult.runId).run();invalidateStateCache();
});
test('JSON body parsing enforces the byte limit even without Content-Length',async()=>{
 const stream=new ReadableStream({start(controller){controller.enqueue(new TextEncoder().encode('{"value":"'));controller.enqueue(new Uint8Array(32).fill(97));controller.enqueue(new TextEncoder().encode('"}'));controller.close();}});
 const request=new Request('https://example.test/api',{method:'POST',body:stream,duplex:'half'});
 await assert.rejects(()=>parseBody(request,20),error=>error.status===413);
 const valid=new Request('https://example.test/api',{method:'POST',body:'{"value":"موثق"}'});assert.deepEqual(await parseBody(valid,100),{value:'موثق'});
});
test('progress is monotonic through history and sourced Opportunity SEC enrichment',()=>{
 const sequence=[run(),run({stage:4}),run({stage:4,offset:16}),run({stage:5}),run({stage:5,offset:50}),run({stage:9}),run({stage:9,offset:100}),run({stage:10}),run({stage:10,offset:99}),run({stage:10,offset:100}),run({stage:11,total:100}),run({stage:11,offset:99,total:100}),run({stage:13,offset:100,status:'complete'})].map(s=>scanProgress(s).percent);
 assert(sequence.every((n,i)=>i===0||n>=sequence[i-1]));assert.equal(sequence.at(-1),100);assert(sequence.slice(0,-1).every(n=>n<100));
 assert(scanProgress(run({stage:5,offset:1,total:100})).percent>scanProgress(run({stage:5,total:100})).percent);
 assert.match(scanProgress(run({stage:11,total:10})).phase,/SEC/);
});
test('failed, empty and active retry runs never claim 100%',()=>{
 for(const r of [null,run({stage:10,offset:100,status:'failed'}),run({stage:13,offset:100,retryPending:1}),run({stage:4,total:0})])assert(scanProgress(r).percent<100);
});
test('terminal partial completes work at 100 while explicitly retaining missing-data status',()=>{
 const r=scanProgress(run({stage:13,offset:100,status:'partial',failed:26}));assert.equal(r.percent,100);assert.equal(r.active,false);assert.match(r.phase,/نقص/);
 assert.equal(scanProgress(run({stage:10,offset:100,status:'partial',retryPending:1})).active,true);
});
test('missing numeric provider fields stay null, while actual zero is zero',()=>{for(const n of [null,undefined,'','  ','N/A','--',NaN,Infinity,false,{},[]])assert.equal(numeric(n),null);assert.equal(numeric('$1,234.50'),1234.5);assert.equal(numeric('0'),0)});
test('ten-day volume proxy cannot reject a historical candidate',()=>{
 const s={...base,securityType:'common',marketCap:100e6,price:10,return12m:-.5,low52w:5,averageVolume10d:0};assert(historyCandidate(s));assert(historyCandidate({...s,averageVolume10d:undefined}));
});
test('unified scan collection is independent of retired category capitalization bands',()=>{
 const listed=[{ticker:'MICRO',name:'Micro Co',cik:1,marketCap:1e6,price:0.5},{ticker:'MEGA',name:'Mega Co',cik:2,marketCap:5e12,price:400},{ticker:'NOQUOTE',name:'No Quote Co',cik:3,marketCap:1e8},{ticker:'ETF',name:'Synthetic ETF',cik:4,marketCap:1e8,price:20}];
 listed.push({ticker:'NO-CIK',name:'Listed without SEC link',cik:0});
 const candidates=preliminaryCandidates(listed);assert.deepEqual(candidates.map(row=>row.ticker),['MICRO','MEGA','NOQUOTE','ETF','NO-CIK']);
 assert(historyCandidate({...base,securityType:'common',marketCap:5e12,price:400}));
 assert(historyCandidate({...base,securityType:'common',symbol:'NOQUOTE',marketCap:null,price:null}));
 assert(historyCandidate({...base,securityType:'unknown',symbol:'UNRESOLVED'}),'unresolved identity remains available for research history');
});
test('source conflict prevents both screening and final qualification',()=>{for(const strategy of ['core','bounce']){const e=evaluateStrategy(strategy,{...base,sourceConflicts:['injected conflict']});assert.equal(e.screeningQualified,false);assert.equal(e.status,'UNKNOWN');assert.equal(e.finalRanked,false)}});
test('visitor isolation and cookie flags',()=>{
 const a=visitor(new Request('https://radar.test')),b=visitor(new Request('https://radar.test'));assert.notEqual(a.owner,b.owner);assert.match(a.cookie,/HttpOnly; SameSite=Lax; Secure/);assert.equal(visitor(new Request('https://radar.test',{headers:{cookie:a.cookie.split(';')[0]}})).owner,a.owner);
});
test('account sync moves anonymous wallet data and keeps it available on another device',async()=>{
 const anonymous=visitor(new Request('https://radar.test')),cookie=anonymous.cookie.split(';')[0],now=new Date().toISOString();
 sqlite.prepare('INSERT INTO portfolio_revisions(owner,revision) VALUES(?,0)').run(anonymous.owner);
 sqlite.prepare('INSERT INTO portfolio_transactions(id,owner,symbol,company_name,side,quantity,price,fees,trade_date,note,metadata,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run('sync-account-tx',anonymous.owner,'TEST','Synthetic','buy',2,10,0,'2026-01-01','', '{}',now,now);
 sqlite.prepare('INSERT INTO personal_watchlist(owner,symbol,created_at,payload) VALUES(?,?,?,?)').run(anonymous.owner,'TEST',now,JSON.stringify(base));
 const origin='https://radar.test',signup=await accountPOST(new Request(`${origin}/api/account`,{method:'POST',headers:{origin,cookie,'content-type':'application/json'},body:JSON.stringify({action:'signup',username:'sync-test-user',password:'strong-password-123'})}));
 assert.equal(signup.status,200);const setCookies=signup.headers.get('set-cookie')||'';assert.match(setCookies,/radar-session=/);const session=setCookies.match(/radar-session=[^;]+/)?.[0];assert(session);
 const accountId=sqlite.prepare('SELECT id FROM radar_accounts WHERE username=?').get('sync-test-user').id,owner=`account:${accountId}`;
 assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM portfolio_transactions WHERE owner=?').get(owner).count,1);assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM personal_watchlist WHERE owner=?').get(owner).count,1);
 const secondDevice=await accountGET(new Request(`${origin}/api/account`,{headers:{cookie:session}}));assert.equal(secondDevice.status,200);assert.equal((await secondDevice.json()).account.username,'sync-test-user');
});
test('portfolio merge advances the account revision so pre-merge writes fail their CAS guard',async()=>{
 const source='visitor:merge-race-source',target='account:merge-race-target',now=new Date().toISOString();
 sqlite.prepare('INSERT INTO portfolio_revisions(owner,revision) VALUES(?,0)').run(source);
 sqlite.prepare('INSERT INTO portfolio_revisions(owner,revision) VALUES(?,0)').run(target);
 sqlite.prepare('INSERT INTO portfolio_transactions(id,owner,symbol,company_name,side,quantity,price,fees,trade_date,note,metadata,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run('merge-race-source-tx',source,'TEST','Synthetic','buy',2,10,0,'2026-01-01','', '{}',now,now);
 const revisionValidatedBeforeMerge=Number(sqlite.prepare('SELECT revision FROM portfolio_revisions WHERE owner=?').get(target).revision);
 await mergeOwnerData(source,target);
 assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM portfolio_transactions WHERE owner=?').get(target).count,1);
 assert.equal(sqlite.prepare('SELECT revision FROM portfolio_revisions WHERE owner=?').get(target).revision,revisionValidatedBeforeMerge+1);
 const staleMutation=await runtimeEnv.DB.batch([
  db().prepare('INSERT INTO portfolio_transactions(id,owner,symbol,company_name,side,quantity,price,fees,trade_date,note,metadata,created_at,updated_at) SELECT ?,?,?,?,?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM portfolio_revisions WHERE owner=? AND revision=?)').bind('merge-race-stale-write',target,'TEST','Synthetic','sell',1,10,0,'2026-02-01','', '{}',now,now,target,revisionValidatedBeforeMerge),
  db().prepare('UPDATE portfolio_revisions SET revision=revision+1 WHERE owner=? AND revision=?').bind(target,revisionValidatedBeforeMerge),
 ]);
 assert.equal(staleMutation[0].meta.changes,0);
 assert.equal(staleMutation[1].meta.changes,0);
 assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM portfolio_transactions WHERE id=?').get('merge-race-stale-write').count,0);
});
test('account usernames are canonical and duplicate signup races return a conflict',async()=>{
 const origin='https://radar.test',signup=(username)=>accountPOST(new Request(`${origin}/api/account`,{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify({action:'signup',username,password:'strong-password-123'})}));
 const results=await Promise.all([signup('Case-Unique-User'),signup('case-unique-user')]);
 assert.deepEqual(results.map(response=>response.status).sort(),[200,409]);
 assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM radar_accounts WHERE lower(username)=lower(?)').get('case-unique-user').count,1);
 const login=await accountPOST(new Request(`${origin}/api/account`,{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify({action:'login',username:'CASE-UNIQUE-USER',password:'strong-password-123'})}));
 assert.equal(login.status,200);assert.equal((await login.json()).account.username,'case-unique-user');
});
test('account session database failures return a service error instead of anonymous identity',async()=>{
 const originalPrepare=runtimeEnv.DB.prepare;
 runtimeEnv.DB.prepare=sql=>{if(String(sql).includes('FROM radar_sessions s JOIN radar_accounts'))throw Error('Injected session database outage');return originalPrepare(sql);};
 try{const response=await accountGET(new Request('https://radar.test/api/account',{headers:{cookie:'radar-session=valid-looking-token'}}));assert.equal(response.status,503);}
 finally{runtimeEnv.DB.prepare=originalPrepare;}
});
test('portfolio average cost, partial sale, fees and realized profit are deterministic',()=>{
 const tx=(id,side,quantity,price,fees,tradeDate)=>({id,symbol:'TEST',companyName:'Synthetic',side,quantity,price,fees,tradeDate,createdAt:`${tradeDate}T12:00:00Z`,updatedAt:`${tradeDate}T12:00:00Z`});
 const transactions=[tx('1','buy',10,10,1,'2026-01-01'),tx('2','buy',10,20,1,'2026-01-02'),tx('3','sell',5,30,1,'2026-01-03')];
 const value=calculatePortfolio(transactions,{TEST:{symbol:'TEST',name:'Synthetic',price:25,dailyChange:.02,asOf:'2026-01-04'}});
 assert.equal(value.positions[0].quantity,15);assert.equal(value.positions[0].averageCost,15.1);assert.equal(value.positions[0].dailyChange,.02);assert.equal(value.summary.realizedPnl,73.5);assert.equal(value.summary.unrealizedPnl,148.5);assert.equal(value.summary.totalPnl,222);
 assert.throws(()=>validateLedger([...transactions,tx('4','sell',16,25,0,'2026-01-04')]),/لا يمكن بيع/);
});
test('portfolio full close and reopen resets cost basis instead of leaking an old average',()=>{
 const row=(id,side,quantity,price,tradeDate)=>({id,symbol:'TEST',companyName:'Synthetic',side,quantity,price,fees:0,tradeDate,createdAt:tradeDate,updatedAt:tradeDate});
 const value=calculatePortfolio([row('1','buy',10,10,'2026-01-01'),row('2','sell',10,12,'2026-01-02'),row('3','buy',5,20,'2026-01-03')],{TEST:{symbol:'TEST',name:'Synthetic',price:22,dailyChange:null,asOf:'2026-01-04'}});
 assert.equal(value.positions[0].averageCost,20);assert.equal(value.summary.realizedPnl,20);assert.equal(value.summary.unrealizedPnl,10);
});
test('portfolio concentration indicators stay unavailable when any open holding lacks a quote',()=>{
 const tx=(id,symbol,quantity)=>({id,symbol,companyName:symbol,side:'buy',quantity,price:10,fees:0,tradeDate:'2026-01-01',createdAt:'2026-01-01',updatedAt:'2026-01-01'});
 const value=calculatePortfolio([tx('1','PRICED',100),tx('2','MISSING',1)],{PRICED:{symbol:'PRICED',name:'Priced',price:20,asOf:'2026-01-04',sector:'Technology'}});
 assert.equal(value.summary.missingQuoteCount,1);assert.equal(value.summary.diversificationScore,null);assert.equal(value.summary.effectiveHoldings,null);assert.equal(value.summary.topWeight,null);
 assert.equal(value.summary.totalPnl,null);assert.equal(value.summary.unrealizedPnl,null);assert.equal(value.summary.totalReturnPct,null,'portfolio-wide P/L remains unavailable until every holding has a price');
 assert.ok(value.positions.every(position=>position.weight===null));assert.equal(value.sectors[0].weight,1,'priced-subset sector weight remains available for the explicitly labeled priced-only view');
 assert.equal(value.alerts.some(alert=>alert.includes('تركيز مرتفع')||alert.includes('مخاطر القطاع')),false,'priced-subset percentages must not trigger portfolio-wide concentration alerts');
 assert.ok(value.alerts.some(alert=>alert.includes('بلا سعر حديث')));
});
test('portfolio history refuses to fabricate a continuous line from stale or missing prices',()=>{
 const transaction={id:'1',symbol:'TEST',companyName:'Synthetic',side:'buy',quantity:2,price:10,fees:0,tradeDate:'2026-01-01',createdAt:'2026-01-01',updatedAt:'2026-01-01'};
 const complete=buildPerformanceSeries([transaction],{TEST:[{date:'2026-01-01',close:10},{date:'2026-01-02',close:12}]},'2026-01-02');assert.equal(complete.points.at(-1).returnPct,.2);
 const missing=buildPerformanceSeries([transaction],{},'2026-02-01');assert.deepEqual(missing.incompleteSymbols,['TEST']);assert.equal(missing.points.length,1);
});
test('portfolio calculations remain responsive for 10,000 ledger rows',t=>{
 const transactions=Array.from({length:10000},(_,index)=>({id:String(index),symbol:`P${index%100}`,companyName:`Position ${index%100}`,side:'buy',quantity:1,price:10+(index%25),fees:.01,tradeDate:`2026-01-${String(index%28+1).padStart(2,'0')}`,createdAt:`2026-01-01T00:00:${String(index%60).padStart(2,'0')}Z`,updatedAt:'2026-01-01T00:00:00Z'}));
 const quotes=Object.fromEntries(Array.from({length:100},(_,index)=>[`P${index}`,{symbol:`P${index}`,name:`Position ${index}`,price:25,dailyChange:.01,asOf:'2026-09-20T00:00:00Z'}]));
 const start=performance.now(),value=calculatePortfolio(transactions,quotes),elapsed=performance.now()-start;
 assert.equal(value.positions.length,100);assert.equal(value.positions.reduce((sum,row)=>sum+row.quantity,0),10000);assert(elapsed<2000);t.diagnostic(`10,000 ledger rows: ${elapsed.toFixed(1)} ms`);
});
test('stage9 persists rows and hands every in-range category row to history scoring',async()=>{
 await db().prepare('INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,universe,stage,strategy_hash) VALUES(?,?,?,?,?,?,?,?,?)').bind('scan-test','2026-09-08T00:00:00Z','2026-09-08T00:00:00Z','running','Bulk Quotes/SEC Frames v7 · full',1,JSON.stringify([{ticker:'TEST',name:'Synthetic test only',cik:99,exchange:'Nasdaq',marketCap:1e9,price:10}]),9,currentHash()).run();
 const result=await processScanBatch('scan-test');assert.equal(result.done,false);assert.equal(result.run.stage,10);assert.equal(result.run.offset,0);assert.equal(result.run.total,1);assert.equal(result.run.processed,1);assert.equal(result.run.status,'running');
 assert.equal((await db().prepare("SELECT COUNT(*) AS n FROM fundamental_snapshots WHERE run_id='scan-test'").first()).n,1);
 const initialEvaluation=JSON.parse((await db().prepare("SELECT evaluation FROM fundamental_snapshots WHERE run_id='scan-test'").first()).evaluation);assert.equal(initialEvaluation.opportunity.strategy,'UNIFIED_OPPORTUNITY');assert.equal(initialEvaluation.opportunity.researchState,'needs-research');assert.equal(initialEvaluation.opportunity.sourceEligible,false);
 const now=new Date().toISOString(),completed=new Date(now);if(completed.getUTCHours()<21)completed.setUTCDate(completed.getUTCDate()-1);while([0,6].includes(completed.getUTCDay()))completed.setUTCDate(completed.getUTCDate()-1);const today=completed.toISOString().slice(0,10);completed.setUTCDate(completed.getUTCDate()-1);while([0,6].includes(completed.getUTCDay()))completed.setUTCDate(completed.getUTCDate()-1);const previous=completed.toISOString().slice(0,10);setHistoryResult({history:[{date:previous,open:10,high:10,low:10,close:10,volume:1000},{date:today,open:11,high:11,low:11,close:11,volume:1000}],splits:[],source:'TEST_ONLY',url:'https://example.test',availableAt:now,retrievedAt:now});
 try { const researchStage=await processScanBatch('scan-test');assert.equal(researchStage.done,false);assert.equal(researchStage.run.stage,11);assert.equal(researchStage.run.total,1,'issuer-linked financial research is attempted even when liquidity is below the safety floor');const final=await processScanBatch('scan-test');assert.equal(final.done,true);assert.equal(final.run.stage,13);assert.equal(final.run.processed,1);assert.equal(final.run.status,'complete');await finishEvaluation('scan-test');const stored=JSON.parse((await db().prepare("SELECT payload FROM fundamental_snapshots WHERE run_id='scan-test'").first()).payload);assert.equal(stored.price,11);assert.ok(Math.abs(stored.dailyChange-.1)<1e-12);assert.match(stored.provenance.dailyChange.tag,/completed close/);assert.equal(stored.opportunityResearch.earnings.providerStatus,'retrieved');const opportunity=await GET(new Request('https://radar.test/api/radar'));assert.equal(opportunity.status,200);const body=await opportunity.json();assert.equal(body.page.strategy,'opportunity','the API defaults to the unified category');assert.equal(body.summary.opportunityRanked,1);assert.equal(body.summary.opportunityNeedsResearch,0);assert.equal(body.snapshots.length,1,'scanner-only data has a final numeric grade with separate evidence diagnostics');const oldAlias=await GET(new Request('https://radar.test/api/radar?strategy=core'));assert.equal((await oldAlias.json()).page.strategy,'opportunity','retired category requests are mapped to the unified category');const research=await GET(new Request('https://radar.test/api/radar?strategy=opportunity&state=needs-research'));assert.equal((await research.json()).snapshots[0].symbol,'TEST'); }
 finally { setHistoryResult(null); }
});
test('stage9 quarantines a damaged saved Company Facts row and continues scoring with one explicit data gap',async()=>{
 const now=new Date().toISOString(),company={ticker:'CORRUPT-FACTS',name:'Synthetic damaged-row fixture',cik:444,exchange:'Nasdaq',marketCap:50e6,price:5};
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,universe,stage,strategy_hash) VALUES(?,?,?,'running','Bulk Quotes/SEC Frames + Opportunity SEC v14 · full',1,?,9,?)").bind('corrupt-facts-score',now,now,JSON.stringify([company]),currentHash()).run();
 await db().prepare('INSERT INTO bulk_fundamentals(run_id,cik,payload) VALUES(?,?,?)').bind('corrupt-facts-score',company.cik,'not-json').run();
 const result=await processScanBatch('corrupt-facts-score');assert.equal(result.run.stage,10);assert.equal(result.run.failed,1);assert.equal(result.run.status,'running');
 assert.equal(await db().prepare("SELECT cik FROM bulk_fundamentals WHERE run_id='corrupt-facts-score'").first(),null);
 assert.equal((await db().prepare("SELECT COUNT(*) AS count FROM fundamental_snapshots WHERE run_id='corrupt-facts-score'").first()).count,1);
});
test('Company Facts recovery stage advances when the durable Frames row is already complete',async()=>{
 const company={ticker:'FACTS-STAGE',name:'Synthetic facts stage',cik:654321,exchange:'Nasdaq',marketCap:100e6,price:10};
 await db().prepare('INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,universe,stage,strategy_hash) VALUES(?,?,?,?,?,?,?,?,?)').bind('facts-stage','2026-09-11T00:00:00Z','2026-09-11T00:00:00Z','running','Bulk Quotes/SEC Frames + Company Facts v10 · full',1,'paged-v1',5,currentHash()).run();
 await db().prepare('INSERT INTO raw_cache(key,source,retrieved_at,payload) VALUES(?,?,?,?)').bind('universe:facts-stage:candidates:0','test','2026-09-11T00:00:00Z',JSON.stringify([company])).run();
 const fact=(key)=>({cik:company.cik,start:key==='revenue'?'2025-01-01':undefined,end:'2025-12-31',val:key==='revenue'?100:1,filed:'2026-02-01',form:'10-K',tag:key,priority:0,url:'https://data.sec.gov/test'});
 const instant=(key)=>({...fact(key),start:undefined,end:'2026-06-30'});
 await db().prepare('INSERT INTO bulk_fundamentals(run_id,cik,payload) VALUES(?,?,?)').bind('facts-stage',company.cik,JSON.stringify({revenue:fact('revenue'),netIncome:fact('netIncome'),ocf:fact('ocf'),capex:fact('capex'),shares:instant('shares'),priorShares:{...instant('priorShares'),end:'2025-06-30'},cash:instant('cash'),debtCurrent:instant('debtCurrent'),debtNoncurrent:instant('debtNoncurrent')})).run();
 const result=await processScanBatch('facts-stage');assert.equal(result.run.stage,9);assert.equal(result.run.offset,0);assert.equal(result.run.sec_requests,0);
});
test('newest finished full universe remains canonical despite partial provider coverage',async()=>{
 await db().prepare("UPDATE strategy_runs SET processed=0 WHERE id='scan-test'").run();invalidateStateCache();assert.equal((await readState()).dataRunId,'scan-test');
 const created=new Date(Date.now()+86400000).toISOString(),id='partial-test';
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,universe_total,stage,strategy_hash) VALUES(?,?,?,'partial','Bulk Quotes/SEC Frames · full',2,2,13,?)").bind(id,created,created,currentHash()).run();
 try{
  const description='شركة اختبار تقدم خدمات دفع محلية لعملاء تجاريين.';
  setObservedCompanyDescription({description,source:{source:'Nasdaq company profile fixture',url:'https://api.nasdaq.com/api/company/PARTIAL-A/company-profile',periodEnd:created.slice(0,10),availableAt:created,retrievedAt:created,confidence:'medium'}});
  await insertSnapshot(id,{...base,symbol:'PARTIAL-A'}).run();await insertSnapshot(id,{symbol:'PARTIAL-Z',name:'Missing provider data',asOf:base.asOf,securityType:'unknown',provenance:{}}).run();
  await finishEvaluation(id);
  invalidateStateCache();const current=await readState({limit:10});assert.equal(current.dataRunId,id);assert.equal(current.summary.opportunityRanked,2);assert.equal(current.summary.missingFinalGrades,0);
  const report=await(await reportGET(new Request('https://radar.test/api/scan-report?runId='+id))).json();assert.equal(report.counts.passed,2);
  for(const [index,snapshot]of current.snapshots.entries()){
   const expected=current.storedEvaluations[index].opportunity;
   const company=await(await companyGET(new Request('https://radar.test/api/company?symbol='+snapshot.symbol))).json();assert.deepEqual(company.evaluation,expected);assert.equal(company.ranking.runId,id);assert.equal(company.ranking.position,current.rankPositions[index]);assert.equal(company.profileDescription.description,description);assert.equal(company.snapshot.description,snapshot.description,'current profile prose never mutates the archived rating snapshot');
   const row=report.rows.find(row=>row.symbol===snapshot.symbol);assert.deepEqual(row.evaluation,expected);assert.equal(row.rank,current.rankPositions[index]);
  }
  const ratingOnly=await(await companyGET(new Request('https://radar.test/api/company?symbol=PARTIAL-A&includeDescription=0'))).json();assert.equal(ratingOnly.profileDescription,null,'bulk release verification can skip optional external narrative enrichment');
  const prior=new Date(Date.now()-4*86_400_000).toISOString().slice(0,10),last=new Date(Date.now()-3*86_400_000).toISOString().slice(0,10);
  const savedBefore=await db().prepare('SELECT payload,evaluation FROM fundamental_snapshots WHERE run_id=? AND symbol=?').bind(id,'PARTIAL-A').first();
  setHistoryResult({history:[{date:prior,close:20},{date:last,close:22}],splits:[],source:'TEST_CHART_HISTORY',url:'https://example.test/chart-history',retrievedAt:new Date().toISOString(),availableAt:`${last}T21:00:00Z`});
  try{
   const chart=await(await companyGET(new Request('https://radar.test/api/company?symbol=PARTIAL-A&includeHistory=1'))).json();
   assert.equal(chart.snapshot.asOf,current.snapshots.find(row=>row.symbol==='PARTIAL-A').asOf);
   assert.deepEqual(chart.evaluation,current.storedEvaluations[current.snapshots.findIndex(row=>row.symbol==='PARTIAL-A')].opportunity);
   assert.deepEqual(chart.snapshot.history.map(row=>row.date),[prior,last]);
   assert.equal(chart.snapshot.provenance.history.periodEnd,last);
   assert.equal(chart.chartHistory.source,'TEST_CHART_HISTORY');assert.equal(chart.chartHistory.stale,false);
   const savedAfter=await db().prepare('SELECT payload,evaluation FROM fundamental_snapshots WHERE run_id=? AND symbol=?').bind(id,'PARTIAL-A').first();
   assert.deepEqual(savedAfter,savedBefore,'display chart fetch must not mutate saved rating or snapshot');
  }finally{setHistoryResult(null);}
 }finally{setObservedCompanyDescription(null);await db().prepare('DELETE FROM fundamental_snapshots WHERE run_id=?').bind(id).run();await db().prepare('DELETE FROM strategy_runs WHERE id=?').bind(id).run();invalidateStateCache();}
});
test('API personal favorites start at zero, writes are idempotent and isolated',async()=>{
 await db().prepare("INSERT INTO watchlist(symbol,created_at) VALUES('OLD_SHARED','2026-01-01')").run();
 const initial=await GET(new Request('https://radar.test/api/radar'));assert.equal(initial.status,200);const cookie=initial.headers.get('set-cookie').split(';')[0];assert.deepEqual((await initial.json()).favorites,[]);
 const directSnapshot={...base,symbol:'DIRECTFAV'};
 const mutation=(saved)=>POST(new Request('https://radar.test/api/radar',{method:'POST',headers:{origin:'https://radar.test',cookie,'content-type':'application/json'},body:JSON.stringify({action:'favorite',symbol:'DIRECTFAV',saved,...(saved?{snapshot:directSnapshot}:{})})}));
 for(let i=0;i<2;i++){const r=await mutation(true);assert.equal(r.status,200);assert.deepEqual((await r.json()).favorites,['DIRECTFAV']);}
 const own=await GET(new Request('https://radar.test/api/radar?strategy=favorites',{headers:{cookie}}));assert.equal((await own.json()).snapshots[0].symbol,'DIRECTFAV');
 const stranger=await GET(new Request('https://radar.test/api/radar?strategy=favorites'));assert.deepEqual((await stranger.json()).favorites,[]);
 for(let i=0;i<2;i++)assert.deepEqual(await (await mutation(false)).json(),{favorites:[]});
 assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM watchlist').get().n,1);
});
test('API rejects cross-origin and malformed favorite writes',async()=>{
 const cross=await POST(new Request('https://radar.test/api/radar',{method:'POST',headers:{origin:'https://other.test'},body:'{}'}));assert.equal(cross.status,403);
 const invalid=await POST(new Request('https://radar.test/api/radar',{method:'POST',headers:{origin:'https://radar.test'},body:JSON.stringify({action:'favorite',symbol:'BAD!',saved:true})}));assert.equal(invalid.status,400);
});
test('JSON object endpoints reject null payloads as client errors',async()=>{
 const origin='https://radar.test';
 const radar=await POST(new Request(`${origin}/api/radar`,{method:'POST',headers:{origin,'content-type':'application/json'},body:'null'}));assert.equal(radar.status,400);
 const account=await accountPOST(new Request(`${origin}/api/account`,{method:'POST',headers:{origin,'content-type':'application/json'},body:'null'}));assert.equal(account.status,400);
 const start=await worker.fetch(new Request(`${origin}/api/background-scan/start`,{method:'POST',headers:{origin,'content-type':'application/json'},body:'null'}),{}, {waitUntil:()=>{}});assert.equal(start.status,400);
 const baton=await worker.fetch(new Request(`${origin}/__radar-background`,{method:'POST',headers:{'X-Radar-Background':'capacity-secret','content-type':'application/json'},body:'null'}),{BACKGROUND_SCAN_SECRET:'capacity-secret'}, {waitUntil:()=>{}});assert.equal(baton.status,400);
});
test('radar cards reuse the canonical completed-session value from a refreshed profile',async()=>{
 const owner='overlay-owner',now=new Date().toISOString(),snapshot={...base,symbol:'CANONICAL',price:5,dailyChange:-.02,provenance:{...base.provenance,price:{...base.provenance.price,tag:'Yahoo bulk quote live'},dailyChange:{...base.provenance.price,tag:'Yahoo bulk quote live'}}},deep={...snapshot,asOf:now,price:12,dailyChange:.25,provenance:{...snapshot.provenance,price:{...base.provenance.price,tag:'last completed session close'},dailyChange:{...base.provenance.price,tag:'last completed close / previous completed close - 1'}}};
 await db().prepare('INSERT INTO personal_watchlist(owner,symbol,created_at,payload) VALUES(?,?,?,?)').bind(owner,'CANONICAL',now,JSON.stringify(snapshot)).run();
 await db().prepare('INSERT INTO raw_cache(key,source,retrieved_at,payload) VALUES(?,?,?,?)').bind('deep:v9:CANONICAL','test',now,JSON.stringify({...deep,price:8,dailyChange:.3})).run();
 await db().prepare('INSERT INTO raw_cache(key,source,retrieved_at,payload) VALUES(?,?,?,?)').bind('deep:v10:CANONICAL','test',now,JSON.stringify({...deep,price:9,dailyChange:.4})).run();
 await db().prepare('INSERT INTO raw_cache(key,source,retrieved_at,payload) VALUES(?,?,?,?)').bind('deep:v11:CANONICAL','test',now,JSON.stringify(deep)).run();
 const result=await readState({strategy:'favorites',owner});assert.equal(result.snapshots[0].price,12);assert.equal(result.snapshots[0].dailyChange,.25);assert.match(result.snapshots[0].provenance.dailyChange.tag,/completed close/);assert.equal(Object.hasOwn(result.snapshots[0],'__cacheKey'),false);
});
test('display-only quote refresh coalesces reads and does not write to the database',async()=>{
 setHistoryResult({history:[{date:'2026-09-24',close:20},{date:'2026-09-25',close:22}],source:'TEST_ONLY',url:'https://example.test/history',retrievedAt:new Date().toISOString()});
 try{
  const request=new Request('https://radar.test/api/favorite-quotes?symbols=FAVQUOTE');
  const first=await favoriteQuotesGET(request);assert.equal(first.status,200);const payload=await first.json();assert.equal(payload.quotes.FAVQUOTE.price,22);assert(Math.abs(payload.quotes.FAVQUOTE.dailyChange-.1)<1e-12);assert.equal(payload.errors.length,0);
  assert.equal(await db().prepare("SELECT key FROM raw_cache WHERE key='favorite-quote:v1:FAVQUOTE'").first(),null);
  setHistoryResult(null);
  const second=await favoriteQuotesGET(request);assert.equal(second.status,200);assert.equal((await second.json()).quotes.FAVQUOTE.price,22);
 }finally{setHistoryResult(null)}
});
test('display cache shares pending work, expires and evicts old entries',async()=>{
 let clock=0,calls=0;const cache=createEphemeralCache(10,2,()=>clock);
 const load=()=>{calls++;return Promise.resolve(calls)};
 assert.deepEqual(await Promise.all([cache.get('A',load),cache.get('A',load)]),[1,1]);assert.equal(calls,1);
 await cache.get('B',load);await cache.get('C',load);assert.equal(cache.has('A'),false);
 assert.equal(await cache.get('A',load),4);clock=11;assert.equal(cache.has('A'),false);assert.equal(await cache.get('A',load),5);
 await assert.rejects(cache.get('FAIL',()=>Promise.reject(Error('outage'))));
 assert.equal(cache.has('FAIL'),false);
});
test('portfolio API persists isolated trades, validates balances and supports update/delete',async()=>{
 const initial=await portfolioGET(new Request('https://radar.test/api/portfolio'));assert.equal(initial.status,200);const cookie=initial.headers.get('set-cookie').split(';')[0];assert.deepEqual((await initial.json()).transactions,[]);
 const call=(handler,method,body,origin='https://radar.test')=>handler(new Request('https://radar.test/api/portfolio',{method,headers:{origin,cookie,'content-type':'application/json'},body:JSON.stringify(body)}));
 const owner=`visitor:${cookie.match(/radar-visitor=([^;]+)/)?.[1]}`;
 assert.equal((await call(portfolioPOST,'POST',{symbol:'NOT-LISTED',side:'buy',quantity:1,price:10,fees:0,tradeDate:'2026-01-01',note:''})).status,404);
 assert.equal((await call(portfolioPUT,'PUT',{symbol:'TEST',side:'buy',quantity:1,price:10,fees:0,tradeDate:'2026-01-01',note:'',id:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'})).status,404);
 assert.equal((await call(portfolioDELETE,'DELETE',{id:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'})).status,404);
 assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM portfolio_revisions WHERE owner=?').get(owner).count,0,'invalid writes do not create durable owner-revision rows');
 const buy={symbol:'TEST',side:'buy',quantity:10,price:10,fees:1,tradeDate:'2026-01-01',note:'synthetic test'};
 const saved=await call(portfolioPOST,'POST',buy);assert.equal(saved.status,200);const savedPayload=await saved.json();assert.equal(savedPayload.positions[0].quantity,10);assert.equal(savedPayload.positions[0].averageCost,10.1);
 assert.equal((await call(portfolioPOST,'POST',{...buy,tradeDate:'2026-02-31'})).status,400);
 assert.equal((await call(portfolioPUT,'PUT',{...buy,id:savedPayload.transactions[0].id,tradeDate:'2026-02-31'})).status,400);
 assert(!('snapshot' in savedPayload.quotes.TEST));assert(JSON.stringify(savedPayload).length<200000);
 const stranger=await portfolioGET(new Request('https://radar.test/api/portfolio'));assert.deepEqual((await stranger.json()).transactions,[]);
 const oversell=await call(portfolioPOST,'POST',{...buy,side:'sell',quantity:11,price:12,tradeDate:'2026-01-02'});assert.equal(oversell.status,409);
 const id=savedPayload.transactions[0].id;
 const updated=await call(portfolioPUT,'PUT',{...buy,id,quantity:8,price:11});assert.equal(updated.status,200);assert.equal((await updated.json()).positions[0].quantity,8);
 assert.equal((await call(portfolioPOST,'POST',buy,'https://evil.test')).status,403);
 const removed=await call(portfolioDELETE,'DELETE',{id});assert.equal(removed.status,200);assert.deepEqual((await removed.json()).transactions,[]);
 assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM portfolio_revisions WHERE owner=?').get(owner).count,0,'empty anonymous portfolios do not leave revision rows');
});
test('portfolio saves trades past five symbols without exceeding the D1 100-variable limit',async()=>{
 // Each holding has many historical deep-cache keys; the sixth distinct symbol
 // used to push one IN (...) lookup over D1's limit after the trade was saved.
 const symbols=Array.from({length:12},(_,index)=>`LIM${String.fromCharCode(65+index)}`),asOf='2026-01-02T00:00:00.000Z';
 for(const [index,symbol] of symbols.entries())await db().prepare('INSERT INTO raw_cache(key,source,retrieved_at,payload) VALUES(?,?,?,?)').bind(`deep:v${index%2?21:4}:${symbol}`,'synthetic test',asOf,JSON.stringify({symbol,name:`Synthetic ${symbol}`,price:20+index,asOf})).run();
 try{
  const initial=await portfolioGET(new Request('https://radar.test/api/portfolio')),cookie=initial.headers.get('set-cookie').split(';')[0];
  for(const [index,symbol] of symbols.entries()){
   const response=await portfolioPOST(new Request('https://radar.test/api/portfolio',{method:'POST',headers:{origin:'https://radar.test',cookie,'content-type':'application/json'},body:JSON.stringify({symbol,side:'buy',quantity:1,price:10,fees:0,tradeDate:'2026-01-01',note:''})}));
   const payload=await response.json();assert.equal(response.status,200,`trade ${index+1}: ${payload.error}`);assert.equal(payload.positions.length,index+1);
  }
  const loaded=await (await portfolioGET(new Request('https://radar.test/api/portfolio?refresh=1',{headers:{cookie}}))).json();
  assert.equal(loaded.transactions.length,symbols.length);assert(loaded.transactions.every(transaction=>transaction.usdIls?.rate===3.6),'every trade carries the dollar rate of its date');
  for(const [index,symbol] of symbols.entries())assert.equal(loaded.quotes[symbol].price,20+index,`${symbol} keeps its cached price from every lookup chunk`);
 }finally{await db().prepare("DELETE FROM raw_cache WHERE key LIKE 'deep:%:LIM_'").run();}
});
test('a trade saved before a refresh failure is reported as saved so it is not entered twice',async()=>{
 const initial=await portfolioGET(new Request('https://radar.test/api/portfolio')),cookie=initial.headers.get('set-cookie').split(';')[0],owner=`visitor:${cookie.match(/radar-visitor=([^;]+)/)?.[1]}`;
 const prepare=runtimeEnv.DB.prepare;
 runtimeEnv.DB.prepare=(sql,...rest)=>{if(sql.includes('portfolio-quote')||sql.startsWith('SELECT key,retrieved_at,payload FROM raw_cache'))throw Error('D1_ERROR: injected read failure');return prepare(sql,...rest);};
 try{
  const response=await portfolioPOST(new Request('https://radar.test/api/portfolio',{method:'POST',headers:{origin:'https://radar.test',cookie,'content-type':'application/json'},body:JSON.stringify({symbol:'TEST',side:'buy',quantity:1,price:10,fees:0,tradeDate:'2026-01-01',note:''})}));
  const payload=await response.json();assert.equal(response.status,503);assert.equal(payload.saved,true);assert.match(payload.error,/لا تُدخلها مرة أخرى/);assert.doesNotMatch(payload.error,/D1_ERROR/);
 }finally{runtimeEnv.DB.prepare=prepare;}
 assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM portfolio_transactions WHERE owner=?').get(owner).count,1);
});
test('portfolio search is bounded and uses the current official listing directory',async()=>{
 const response=await portfolioGET(new Request('https://radar.test/api/portfolio?q=TEST'));assert.equal(response.status,200);assert.equal((await response.json()).results[0].symbol,'TEST');
 assert.equal((await portfolioGET(new Request('https://radar.test/api/portfolio?q='+encodeURIComponent('X'.repeat(101))))).status,400);
});
test('portfolio history endpoint persists owner scope and returns sourced aggregate points',async()=>{
 const initial=await portfolioGET(new Request('https://radar.test/api/portfolio'));const cookie=initial.headers.get('set-cookie').split(';')[0];
 const saved=await portfolioPOST(new Request('https://radar.test/api/portfolio',{method:'POST',headers:{origin:'https://radar.test',cookie,'content-type':'application/json'},body:JSON.stringify({symbol:'TEST',side:'buy',quantity:2,price:10,fees:0,tradeDate:'2026-01-01',note:''})}));assert.equal(saved.status,200);
 setHistoryResult({history:[{date:'2026-01-01',close:10},{date:'2026-01-02',close:12}],splits:[],source:'TEST_HISTORY',url:'https://example.test/history',availableAt:'2026-01-02T22:00:00Z',retrievedAt:'2026-01-03T00:00:00Z'});
 try{
  const response=await portfolioHistoryGET(new Request('https://radar.test/api/portfolio-history',{headers:{cookie}}));assert.equal(response.status,200);const payload=await response.json();assert(payload.points.length>=2);assert.equal(payload.points.find(point=>point.date==='2026-01-02').returnPct,.2);assert.equal(payload.sources[0].source,'TEST_HISTORY');
  const stranger=await portfolioHistoryGET(new Request('https://radar.test/api/portfolio-history'));assert.deepEqual((await stranger.json()).points,[]);
 }finally{setHistoryResult(null);}
});
test('portfolio history reports a partial range from actual bars and keeps the saved fallback dated',async()=>{
 const initial=await portfolioGET(new Request('https://radar.test/api/portfolio')),cookie=initial.headers.get('set-cookie').split(';')[0];
 const saved=await portfolioPOST(new Request('https://radar.test/api/portfolio',{method:'POST',headers:{origin:'https://radar.test',cookie,'content-type':'application/json'},body:JSON.stringify({symbol:'TEST',side:'buy',quantity:2,price:10,fees:0,tradeDate:'2025-12-20',note:''})}));assert.equal(saved.status,200);
 const before=await db().prepare("SELECT COUNT(*) AS n FROM raw_cache WHERE key='portfolio-history:v1:TEST'").first();
 setHistoryResult({history:[{date:'2026-01-01',close:10},{date:'2026-01-02',close:12}],splits:[],source:'TEST_PARTIAL_HISTORY',url:'https://example.test/history',availableAt:'2026-01-02T21:00:00Z',retrievedAt:new Date().toISOString()});
 try{
  const response=await portfolioHistoryGET(new Request('https://radar.test/api/portfolio-history',{headers:{cookie}}));assert.equal(response.status,200);
  const payload=await response.json();assert.deepEqual(payload.incompleteSymbols,['TEST']);assert.equal(payload.sources[0].source,'TEST_PARTIAL_HISTORY');
  assert.equal((await db().prepare("SELECT COUNT(*) AS n FROM raw_cache WHERE key='portfolio-history:v1:TEST'").first()).n,before.n);
  setHistoryResult(Error('Injected history outage'));
  const fallback=await portfolioHistoryGET(new Request('https://radar.test/api/portfolio-history',{headers:{cookie}}));assert.equal(fallback.status,200);
  const dated=await fallback.json();assert.deepEqual(dated.incompleteSymbols,['TEST']);assert.deepEqual(dated.staleSymbols,['TEST']);
 }finally{setHistoryResult(null);}
});
test('portfolio logo endpoint rejects malformed symbols before any provider call',async()=>{
 const response=await portfolioLogoGET(new Request('https://radar.test/api/portfolio-logo?symbol=BAD!'));assert.equal(response.status,400);assert.equal(await response.text(),'Invalid symbol');
});
test('scan report retains every scored listing and validates paging',async()=>{
 const url='https://radar.test/api/scan-report?runId=scan-test&strategy=opportunity';
 const response=await reportGET(new Request(url));assert.equal(response.status,200);
 const payload=await response.json();assert.equal(payload.counts.total,1);assert.equal(payload.rows[0].symbol,'TEST');assert(payload.blockers.length>0);assert.equal(payload.counts.passed,1);assert.equal(payload.page.hasMore,false);
 assert.equal((await reportGET(new Request(url+'&offset=-1'))).status,400);
 assert.equal((await reportGET(new Request(url.replace('opportunity','bounce')))).status,400);
 assert.equal((await reportGET(new Request(url.replace('scan-test','absent')))).status,404);
 assert.equal((await reportGET(new Request(url+'&offset=25'))).status,200);
});
test('historical scan report counts the same saved rubric states it displays',async()=>{
 const created='2026-01-01T00:00:00.000Z';
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,processed,stage,strategy_hash) VALUES('report-retired',?,?,'complete','retired full scan',2,2,13,'retired-rubric')").bind(created,created).run();
 await insertSnapshot('report-retired',{...base,symbol:'RETIRED-A'}).run();
 await insertSnapshot('report-retired',{...base,symbol:'RETIRED-B'}).run();
 const conflictRow=await db().prepare("SELECT payload FROM fundamental_snapshots WHERE run_id='report-retired' AND symbol='RETIRED-B'").first();
 const conflictSnapshot=JSON.parse(conflictRow.payload);conflictSnapshot.opportunityResearch={earnings:{conflicts:['competing revenue concepts']}};
 await db().prepare("UPDATE fundamental_snapshots SET payload=? WHERE run_id='report-retired' AND symbol='RETIRED-B'").bind(JSON.stringify(conflictSnapshot)).run();
 for(const [symbol,state] of [['RETIRED-A','needs-research'],['RETIRED-B','excluded']]){
  const row=await db().prepare('SELECT evaluation FROM fundamental_snapshots WHERE run_id=? AND symbol=?').bind('report-retired',symbol).first();
  const saved=JSON.parse(row.evaluation);saved.opportunity.hash='retired-rubric';saved.opportunity.state=state;
  await db().prepare('UPDATE fundamental_snapshots SET evaluation=? WHERE run_id=? AND symbol=?').bind(JSON.stringify(saved),'report-retired',symbol).run();
 }
 await finishEvaluation('report-retired');
 const response=await reportGET(new Request('https://radar.test/api/scan-report?runId=report-retired&strategy=opportunity'));
 assert.equal(response.status,200);const report=await response.json();
 // Changed (sector rating models): a fixture row without an SEC industry and
 // aligned SEC facts has under 60% of its obtainable inputs, so it is counted
 // as insufficient instead of rated. Counts still add up to the total.
 assert.deepEqual(report.counts,{total:2,passed:2,failed:0,unknown:0,withEvidence:0,stale:true,ratings:{rated:0,partial:0,insufficient:2,'not-rated':0}});
 assert.deepEqual(report.rows.map(row=>row.evaluation.state),['ranked','ranked']);
 assert.equal(report.blockers.find(blocker=>blocker.id==='sec-concept-conflict')?.count,1);
 await db().prepare("DELETE FROM fundamental_snapshots WHERE run_id='report-retired'").run();
 await db().prepare("DELETE FROM strategy_runs WHERE id='report-retired'").run();
 invalidateStateCache();
});
test('opportunity scan report ranks missing-factor models with explicit source gaps',async()=>{
 const response=await reportGET(new Request('https://radar.test/api/scan-report?runId=scan-test&strategy=opportunity'));
 assert.equal(response.status,200);const payload=await response.json();
 assert.equal(payload.counts.total,1);assert.equal(payload.counts.passed,1);assert.equal(payload.counts.unknown,0);
 assert.equal(payload.rows[0].evaluation.researchState,'needs-research');assert.equal(payload.rows[0].evaluation.sourceEligible,false);
 assert.equal(payload.blockers.filter(blocker=>!blocker.id.startsWith('eligibility-')&&!blocker.id.startsWith('evidence-')).length,8);
 assert(payload.blockers.every(blocker=>blocker.status==='UNKNOWN'&&blocker.count===1));
 assert.deepEqual(payload.blockers.filter(blocker=>blocker.id.startsWith('eligibility-')).map(blocker=>blocker.id).sort(),['eligibility-liquidity-unknown','eligibility-market-cap-unknown','eligibility-price-unknown','eligibility-security-unknown']);
});
test('client API parser translates HTML route failures instead of leaking JSON syntax errors',async()=>{
 const original=globalThis.fetch;
 try{
  globalThis.fetch=async()=>new Response('<!DOCTYPE html><title>error</title>',{status:503,headers:{'content-type':'text/html'}});
  await assert.rejects(apiJson('/api/test'),error=>/HTML بدل JSON/.test(error.message)&&!/Unexpected token/.test(error.message));
  globalThis.fetch=async()=>Response.json({ok:true});assert.deepEqual(await apiJson('/api/test'),{ok:true});
 }finally{globalThis.fetch=original;}
});
test('intraday chart API validates symbols, returns JSON and reuses its short cache',async()=>{
 assert.equal((await chartGET(new Request('https://radar.test/api/chart?symbol=BAD!'))).status,400);
 assert.equal((await chartGET(new Request('https://radar.test/api/chart?symbol=NONE'))).status,404);
 const first=await chartGET(new Request('https://radar.test/api/chart?symbol=TEST'));assert.equal(first.status,200);assert.equal((await first.json()).points.length,2);
 assert.equal(await db().prepare("SELECT key FROM raw_cache WHERE key='chart:v1:TEST:1D'").first(),null);
 setIntradayResult(Error('provider should not be called while cached'));
 try{const cached=await chartGET(new Request('https://radar.test/api/chart?symbol=TEST'));const payload=await cached.json();assert.equal(cached.status,200);assert.equal(payload.cached,true);}finally{setIntradayResult({points:[{t:1,c:10},{t:2,c:11}],baseline:9,changePct:2/9,baselineLabel:'TEST',source:'TEST_ONLY',availableAt:'2026-09-08T00:00:00Z'});}
});
test('live lease prevents a duplicate batch',async()=>{await db().prepare("UPDATE strategy_runs SET status='running',stage=10,offset=0,lease_until=? WHERE id='scan-test'").bind(Date.now()+60000).run();const r=await processScanBatch('scan-test');assert.equal(r.busy,true);assert.equal(r.done,false)});

test('provider outage finishes partial, preserves row and never manufactures history',async()=>{
 const company={ticker:'OUTAGE',name:'Synthetic outage fixture',cik:101,exchange:'Nasdaq',marketCap:100e6,price:10};
 await db().prepare('INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,universe,stage,strategy_hash) VALUES(?,?,?,?,?,?,?,?,?)').bind('outage','2026-09-10','2026-09-10','running','Bulk Quotes/SEC Frames v7 · full',1,JSON.stringify([company]),10,currentHash()).run();
 await insertSnapshot('outage',{...base,symbol:'OUTAGE',marketCap:100e6,price:10,return12m:-.5,low52w:5,ma30w:null,medianDollarVolume20d:null}).run();
 for(let attempt=0;attempt<2;attempt++){const retry=await processScanBatch('outage');assert.equal(retry.done,false);assert.equal(retry.run.retryPending,1);assert.equal(retry.run.failed,1);}
 const transition=await processScanBatch('outage');assert.equal(transition.run.stage,11);assert.equal(transition.done,false);
 const result=await processScanBatch('outage');assert.equal(result.run.status,'partial');assert.equal(result.run.failed,1);assert.equal(result.done,true);assert.equal(result.run.retryPending,0);
 const row=await db().prepare("SELECT payload,evaluation FROM fundamental_snapshots WHERE id='outage:OUTAGE'").first();
 assert.match(row.payload,/Injected provider outage/);assert.equal(JSON.parse(row.evaluation).opportunity.researchState,'needs-research');
});

test('local evaluation benchmarks at 2000, 10000 and 15000 synthetic companies',t=>{
 for(const size of [2000,10000,15000]){
  const start=performance.now();let count=0;
  for(let i=0;i<size;i++){const s={...base,symbol:`SYNTHETIC${i}`};if(evaluateStrategy('bounce',s).status)count++;}
  const elapsed=performance.now()-start;assert.equal(count,size);assert(elapsed<15000);t.diagnostic(`${size}: ${elapsed.toFixed(1)} ms (local engine only; excludes providers and browser)`);
 }
});
test('full history stage can qualify marketable candidates while unverified factors remain UNKNOWN',async()=>{
 const now=new Date().toISOString(),date=days=>new Date(Date.parse(now)-days*864e5).toISOString().slice(0,10);
 const history=[];
 for(let days=550;days>=1;days--){const day=date(days);const weekday=new Date(day).getUTCDay();if(weekday===0||weekday===6)continue;const close=days>250?26:days<5?12:8;history.push({date:day,close,open:close,high:close,low:close,volume:100000});}
 const latest=history.at(-1).date;
 const p={...base.provenance.price,availableAt:now,retrievedAt:now,periodEnd:latest};
 const shares={...p,source:'SEC reported share ratio; corporate actions unverified',url:'https://data.sec.gov/api/xbrl/companyfacts/CIK0000000001.json',periodStart:date(400),periodEnd:date(30)};
 const snapshot={...base,symbol:'REBOUND',asOf:now,marketCap:100e6,price:12,return12m:-.5,low52w:8,ma30w:null,medianDollarVolume20d:null,splitAdjusted:false,shareCountRatio:1.05,dilution:.05,deathSpiral:'unknown',riskEvidence:undefined,provenance:{...base.provenance,price:p,marketCap:p,dilution:shares,shareCountRatio:shares}};
 await db().prepare('INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,universe,stage,strategy_hash) VALUES(?,?,?,?,?,?,?,?,?)').bind('rebound-evidence',now,now,'running','Bulk Quotes/SEC Frames v9 · full',1,JSON.stringify([{ticker:'REBOUND'}]),10,currentHash()).run();
 await insertSnapshot('rebound-evidence',snapshot).run();
 setHistoryResult({history,splits:[],source:'Yahoo Finance chart API · split-adjusted daily history and split events',url:'https://query1.finance.yahoo.com/v8/finance/chart/REBOUND?events=div%2Csplits',retrievedAt:now,availableAt:now});
 try{
  const transition=await processScanBatch('rebound-evidence');assert.equal(transition.done,false);assert.equal(transition.run.stage,11);
  const result=await processScanBatch('rebound-evidence');assert.equal(result.done,true);
  const stored=sqlite.prepare("SELECT payload,evaluation FROM fundamental_snapshots WHERE run_id='rebound-evidence'").get();
  const e=JSON.parse(stored.evaluation);assert.equal(e.opportunity.researchState,'needs-research');assert(e.opportunity.factors.some(factor=>!factor.evidenced));
  assert.equal(JSON.parse(stored.payload).splitAdjusted,true);assert.equal(JSON.parse(stored.payload).history,undefined);
 }finally{setHistoryResult(null);}
});

test('history stage extends only the needed share interval and caches recent bars with full split coverage',async()=>{
 const now=new Date().toISOString(),date=days=>new Date(Date.parse(now)-days*864e5).toISOString().slice(0,10);
 const history=[];
 for(let days=710;days>=1;days--){const day=date(days),weekday=new Date(day).getUTCDay();if(weekday>0&&weekday<6)history.push({date:day,close:10,volume:100000});}
 const raw={source:'SEC reported share ratio; corporate actions unverified',url:'https://data.sec.gov/api/xbrl/companyfacts/CIK0001846832.json',periodStart:date(650),periodEnd:date(280),availableAt:now,retrievedAt:now,currency:'USD',confidence:'low'};
 const snapshot={...base,symbol:'LONG-SHARES',cik:1846832,asOf:now,marketCap:100e6,price:10,splitAdjusted:true,shareCountRatio:1.03,dilution:.03,provenance:{...base.provenance,dilution:raw,shareCountRatio:raw}};
 const company={ticker:snapshot.symbol,cik:snapshot.cik};
 await db().prepare('INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,universe,stage,strategy_hash) VALUES(?,?,?,?,?,?,?,?,?)').bind('long-share-interval',now,now,'running','Bulk Quotes/SEC Frames · full',1,JSON.stringify([company]),10,currentHash()).run();
 await insertSnapshot('long-share-interval',snapshot).run();
 const before=historyRequests.length;
 setHistoryResult({history,splits:[],source:'Yahoo Finance chart API · split-adjusted daily history and split events',url:'https://query1.finance.yahoo.com/v8/finance/chart/LONG-SHARES?events=div%2Csplits',retrievedAt:now,availableAt:now});
 try{
  const transition=await processScanBatch('long-share-interval');assert.equal(transition.run.stage,11);
  const requested=historyRequests.slice(before).find(([symbol])=>symbol==='LONG-SHARES');assert(requested);assert(requested[2]>=664&&requested[2]<=1100);
  const row=await db().prepare("SELECT payload FROM fundamental_snapshots WHERE run_id='long-share-interval' AND symbol='LONG-SHARES'").first();
  assert.equal(hasVerifiedShareRatio(JSON.parse(row.payload)),true);
  const cache=await db().prepare('SELECT payload FROM raw_cache WHERE key=?').bind(`scan-history:v3:LONG-SHARES:${now.slice(0,10)}`).first();
  const saved=await decodeHistoryCache(cache.payload);assert.equal(saved.splitReviewCoverageStart,history[0].date);assert(saved.history.length<history.length);assert(saved.history.every(bar=>Date.parse(bar.date)>=Date.parse(now)-550*864e5));
 }finally{setHistoryResult(null);}
});

test('history retries recover without double-counting failures or retaining stale errors',async()=>{
 const company={ticker:'OUTAGE',cik:101};
 await db().prepare("UPDATE strategy_runs SET stage=10,status='running',offset=1,failed=1,retry_queue=? WHERE id='outage'").bind(JSON.stringify([{company,attempt:1}])).run();
 const now=new Date().toISOString();
 setHistoryResult({history:[{date:now.slice(0,10),close:10,volume:100}],source:'TEST_ONLY',url:'https://example.test',availableAt:now,retrievedAt:now});
 try{
  const transition=await processScanBatch('outage');assert.equal(transition.run.stage,11);assert.equal(transition.done,false);
  const r=await processScanBatch('outage');assert.equal(r.done,true);assert.equal(r.run.failed,0);assert.equal(r.run.status,'complete');assert.equal(r.run.error,null);
  const row=await db().prepare("SELECT payload,evaluation FROM fundamental_snapshots WHERE id='outage:OUTAGE'").first();assert(!row.payload.includes('Injected provider outage'));assert.equal(JSON.parse(row.evaluation).opportunity.researchState,'needs-research');
 }finally{setHistoryResult(null);}
});
test('same-day empty history cache is refetched and cannot count as successful acquisition',async()=>{
 const now=new Date().toISOString(),company={ticker:'CACHE-BAD',cik:0};
 await db().prepare('INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,universe,stage,strategy_hash) VALUES(?,?,?,?,?,?,?,?,?)').bind('bad-history-cache',now,now,'running','Bulk Quotes/SEC Frames · full',1,JSON.stringify([company]),10,currentHash()).run();
 await insertSnapshot('bad-history-cache',{...base,symbol:company.ticker,cik:0,asOf:now,price:10,provenance:{...base.provenance}}).run();
 const key=`scan-history:v3:${company.ticker}:${now.slice(0,10)}`;
 await db().prepare('INSERT INTO raw_cache(key,source,retrieved_at,payload) VALUES(?,?,?,?)').bind(key,'corrupt test cache',now,JSON.stringify({history:[],source:'TEST_ONLY',url:'https://example.test',retrievedAt:now,availableAt:now})).run();
 const before=historyRequests.length;
 setHistoryResult({history:[{date:now.slice(0,10),close:11,volume:100}],splits:[],source:'TEST_ONLY',url:'https://example.test',retrievedAt:now,availableAt:now});
 try{
  const result=await processScanBatch('bad-history-cache');
  assert.equal(result.run.stage,11);assert.equal(result.run.failed,0);
  assert(historyRequests.slice(before).some(([symbol])=>symbol===company.ticker));
  const stored=await decodeHistoryCache((await db().prepare('SELECT payload FROM raw_cache WHERE key=?').bind(key).first()).payload);
  assert.equal(stored.history.length,1);
 }finally{setHistoryResult(null);}
});
test('terminal no-session instruments retain missing coverage without repeated history retries',async()=>{
 const now=new Date().toISOString(),company={ticker:'NO-SESSIONS',cik:0};
 await db().prepare('INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,universe,stage,strategy_hash) VALUES(?,?,?,?,?,?,?,?,?)').bind('terminal-history',now,now,'running','Bulk Quotes/SEC Frames · full',1,JSON.stringify([company]),10,currentHash()).run();
 await insertSnapshot('terminal-history',{...base,symbol:company.ticker,cik:0,asOf:now,price:10,provenance:{...base.provenance}}).run();
 setHistoryResult(new HistoricalSessionsUnavailableError(company.ticker));
 try{
  const before=historyRequests.length,result=await processScanBatch('terminal-history');
  assert.equal(result.run.stage,11);assert.equal(result.run.failed,1);assert.equal(result.run.retryPending,0);
  assert.equal(historyRequests.slice(before).filter(([symbol])=>symbol===company.ticker).length,1);
  const stored=(await db().prepare("SELECT payload FROM fundamental_snapshots WHERE run_id='terminal-history'").first()).payload;
  assert.match(stored,/no historical sessions returned/);
 }finally{setHistoryResult(null);}
});
test('Company Facts stage reads the active CIK batch and queues at most one retry per issuer',async()=>{
 const now=new Date().toISOString(),companies=[
  {ticker:'FACTS-A',cik:12345},{ticker:'FACTS-A-CLASS',cik:12345},{ticker:'FACTS-B',cik:67890}
 ];
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,universe,stage,offset,strategy_hash,retry_queue) VALUES(?,?,?,'running','Bulk Quotes/SEC Frames + Opportunity SEC v14 · full',3,'paged-v1',5,0,?,'[]')").bind('facts-batch-read',now,now,currentHash()).run();
 await db().prepare('INSERT INTO raw_cache(key,source,retrieved_at,payload) VALUES(?,?,?,?)').bind('universe:facts-batch-read:candidates:0','test',now,JSON.stringify(companies)).run();
 // An unrelated damaged row must not be read or parsed while processing this small batch.
 await db().prepare('INSERT INTO bulk_fundamentals(run_id,cik,payload) VALUES(?,?,?)').bind('facts-batch-read',99999,'not-json').run();
 const original=globalThis.fetch;let requests=0;
 globalThis.fetch=async()=>{requests++;return new Response('',{status:503});};
 try{
  const result=await processScanBatch('facts-batch-read');
  const saved=await db().prepare("SELECT retry_queue,sec_requests,sec_failed,fundamental_coverage,offset FROM strategy_runs WHERE id='facts-batch-read'").first();
  const retries=JSON.parse(saved.retry_queue);
  assert.equal(result.run.stage,5);assert.equal(saved.offset,3,JSON.stringify({run:result.run,busy:result.busy,pausedForCapacity:result.pausedForCapacity}));
  assert.equal(saved.sec_requests,2,'duplicate listings share one SEC request per CIK in this batch');
  assert.equal(saved.sec_failed,2);assert.equal(saved.fundamental_coverage,1,'coverage counts saved CIK rows without loading their payloads');
  assert.equal(requests,6,'two unique CIKs receive bounded three-attempt provider retries');
  assert.equal(retries.length,2);assert.deepEqual(retries.map(job=>job.company.cik).sort((a,b)=>a-b),[12345,67890]);
 }finally{globalThis.fetch=original;}
});
test('Company Facts cursor suppresses a repeated permanent issuer failure across batch boundaries',async()=>{
 const now=new Date().toISOString(),duplicateCik=50001,companies=[{ticker:'FACTS-404-FIRST',cik:duplicateCik},...Array.from({length:35},(_,i)=>({ticker:`FACTS-CACHED-${i}`,cik:50002+i})),{ticker:'FACTS-404-LATER',cik:duplicateCik}];
 const completeFacts=(cik)=>Object.fromEntries(['revenue','netIncome','ocf','capex','shares','priorShares','cash','debtTotal'].map(key=>[key,{cik,val:1,end:'2025-12-31'}]));
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,universe,stage,offset,strategy_hash,retry_queue) VALUES(?,?,?,'running','Bulk Quotes/SEC Frames + Opportunity SEC v14 · full',37,'paged-v1',5,0,?,'[]')").bind('facts-404-cross-batch',now,now,currentHash()).run();
 await db().prepare('INSERT INTO raw_cache(key,source,retrieved_at,payload) VALUES(?,?,?,?)').bind('universe:facts-404-cross-batch:candidates:0','test',now,JSON.stringify(companies)).run();
 for(const company of companies.slice(1,-1))await db().prepare('INSERT INTO bulk_fundamentals(run_id,cik,payload) VALUES(?,?,?)').bind('facts-404-cross-batch',company.cik,JSON.stringify(completeFacts(company.cik))).run();
 await db().prepare('INSERT INTO bulk_fundamentals(run_id,cik,payload) VALUES(?,?,?)').bind('facts-404-cross-batch',duplicateCik,'not-json').run();
 const original=globalThis.fetch;let requests=0;globalThis.fetch=async()=>{requests++;return new Response('',{status:404});};
 try{
  const first=await processScanBatch('facts-404-cross-batch');assert.equal(first.run.stage,5);assert.equal(first.run.offset,36);assert.equal(requests,1);
  const terminal=await db().prepare("SELECT state FROM company_facts_outcomes WHERE run_id='facts-404-cross-batch' AND cik=?").bind(duplicateCik).first();assert.equal(terminal.state,'permanent_failure');
  const second=await processScanBatch('facts-404-cross-batch');assert.equal(second.run.stage,9);assert.equal(requests,1,'the second listing alias must reuse the persisted terminal outcome');
  const saved=await db().prepare("SELECT sec_requests,sec_failed FROM strategy_runs WHERE id='facts-404-cross-batch'").first();assert.deepEqual([saved.sec_requests,saved.sec_failed],[1,1]);
 }finally{globalThis.fetch=original;}
});
test('Company Facts cursor leaves one cross-batch transient retry to its retry queue and caps the issuer at three calls',async()=>{
 const now=new Date().toISOString(),duplicateCik=61001,companies=[{ticker:'FACTS-503-FIRST',cik:duplicateCik},...Array.from({length:35},(_,i)=>({ticker:`FACTS-RETRY-CACHED-${i}`,cik:61002+i})),{ticker:'FACTS-503-LATER',cik:duplicateCik}];
 const completeFacts=(cik)=>Object.fromEntries(['revenue','netIncome','ocf','capex','shares','priorShares','cash','debtTotal'].map(key=>[key,{cik,val:1,end:'2025-12-31'}]));
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,universe,stage,offset,strategy_hash,retry_queue) VALUES(?,?,?,'running','Bulk Quotes/SEC Frames + Opportunity SEC v14 · full',37,'paged-v1',5,0,?,'[]')").bind('facts-503-cross-batch',now,now,currentHash()).run();
 await db().prepare('INSERT INTO raw_cache(key,source,retrieved_at,payload) VALUES(?,?,?,?)').bind('universe:facts-503-cross-batch:candidates:0','test',now,JSON.stringify(companies)).run();
 for(const company of companies.slice(1,-1))await db().prepare('INSERT INTO bulk_fundamentals(run_id,cik,payload) VALUES(?,?,?)').bind('facts-503-cross-batch',company.cik,JSON.stringify(completeFacts(company.cik))).run();
 const original=globalThis.fetch;let requests=0;globalThis.fetch=async()=>{requests++;return new Response('',{status:503});};
 try{
  const first=await processScanBatch('facts-503-cross-batch');assert.equal(first.run.offset,36);assert.equal(first.run.retryPending,1);assert.equal(requests,3,'the initial provider operation makes three bounded HTTP attempts');
  await db().prepare("DELETE FROM company_facts_outcomes WHERE run_id='facts-503-cross-batch' AND cik=?").bind(duplicateCik).run(); // Simulate a durable retry queue created by the previous deployed version.
  const duplicate=await processScanBatch('facts-503-cross-batch');assert.equal(duplicate.run.offset,37);assert.equal(duplicate.run.retryPending,1);assert.equal(requests,3,'the later alias must not bypass the queued retry');
  const retryOne=await processScanBatch('facts-503-cross-batch');assert.equal(retryOne.run.retryPending,1);assert.equal(requests,6);
  const retryTwo=await processScanBatch('facts-503-cross-batch');assert.equal(retryTwo.run.stage,9);assert.equal(retryTwo.run.retryPending,0);assert.equal(requests,9,'one issuer is capped at the intended three provider operations');
  const outcome=await db().prepare("SELECT state,attempt FROM company_facts_outcomes WHERE run_id='facts-503-cross-batch' AND cik=?").bind(duplicateCik).first();assert.deepEqual([outcome.state,outcome.attempt],['retry_exhausted',2]);
  const saved=await db().prepare("SELECT sec_requests,sec_failed FROM strategy_runs WHERE id='facts-503-cross-batch'").first();assert.deepEqual([saved.sec_requests,saved.sec_failed],[3,3]);
 }finally{globalThis.fetch=original;}
});
test('history completion queues all CIK-linked common stocks for SEC research and recovered SEC retries complete cleanly',async()=>{
 const now=new Date().toISOString(),companies=[
  {ticker:'SEC-ELIGIBLE',cik:1001},{ticker:'SEC-ALIAS',cik:1001},{ticker:'SEC-LOW-LIQUIDITY',cik:1002},{ticker:'SEC-NO-CIK'},{ticker:'SEC-NO-QUOTE',cik:1004}
 ];
 const snapshots=companies.map((company,index)=>({...base,symbol:company.ticker,cik:company.cik,asOf:now,securityType:index===3?'etf':'common',price:index===4?null:10,marketCap:index===4?null:50e6,medianDollarVolume20d:index===2?149_999:index===4?null:150_000,provenance:{...base.provenance}}));
 await db().prepare('INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,universe,stage,strategy_hash) VALUES(?,?,?,?,?,?,?,?,?)').bind('opportunity-queue','2026-09-20','2026-09-20','running','Bulk Quotes/SEC Frames + Opportunity SEC v12 · full',5,'paged-v1',10,currentHash()).run();
 await db().prepare('INSERT INTO raw_cache(key,source,retrieved_at,payload) VALUES(?,?,?,?)').bind('universe:opportunity-queue:history:0','test',now,JSON.stringify(companies)).run();
 const previousDay=new Date(Date.parse(now)-86_400_000).toISOString().slice(0,10);
 await db().prepare('INSERT INTO raw_cache(key,source,retrieved_at,payload) VALUES(?,?,?,?)').bind(`scan-history:v3:SEC-ELIGIBLE:${previousDay}`,'test',now,JSON.stringify({history:[]})).run();
 for(const snapshot of snapshots)await insertSnapshot('opportunity-queue',snapshot).run();
 setHistoryResult({history:[{date:now.slice(0,10),close:10,volume:100}],splits:[],source:'TEST_ONLY',url:'https://example.test',availableAt:now,retrievedAt:now});
 setOpportunityResearchResult(new Error('transient SEC outage'));resetOpportunityCalls();
 try{
  const prepared=await processScanBatch('opportunity-queue');assert.equal(prepared.run.stage,11);assert.equal(prepared.run.total,3);
  assert.equal(await db().prepare('SELECT key FROM raw_cache WHERE key=?').bind(`scan-history:v3:SEC-ELIGIBLE:${previousDay}`).first(),null);
  assert(await db().prepare('SELECT key FROM raw_cache WHERE key=?').bind(`scan-history:v3:SEC-ELIGIBLE:${now.slice(0,10)}`).first());
  const queue=await db().prepare("SELECT payload FROM raw_cache WHERE key='universe:opportunity-queue:opportunity:0'").first();assert.deepEqual(JSON.parse(queue.payload).map(row=>row.tickers),[['SEC-ALIAS','SEC-ELIGIBLE'],['SEC-LOW-LIQUIDITY'],['SEC-NO-QUOTE']]);
  const failedAttempt=await processScanBatch('opportunity-queue');assert.equal(failedAttempt.done,false);assert.equal(failedAttempt.run.retryPending,3);
  setOpportunityResearchResult({providerStatus:'retrieved',retryable:false});
  const recovered=await processScanBatch('opportunity-queue');assert.equal(recovered.done,true);assert.equal(recovered.run.status,'complete');assert.equal(recovered.run.retryPending,0);assert.equal(opportunityCalls,6);assert.equal(recovered.run.sec_requests,12,'each first attempt and retry performs Company Facts plus submissions metadata lookup');
  const alias=await db().prepare("SELECT payload FROM fundamental_snapshots WHERE run_id='opportunity-queue' AND symbol='SEC-ALIAS'").first();assert.equal(JSON.parse(alias.payload).opportunityResearch.earnings.providerStatus,'retrieved');
 }finally{setHistoryResult(null);setOpportunityResearchResult({providerStatus:'retrieved',retryable:false});}
});
test('stage11 fetches one SEC Company Facts response per issuer and persists it to each common-stock listing',async()=>{
 const now=new Date().toISOString(),snapshot={...base,symbol:'SEC-RESEARCH',cik:1855612,asOf:now,securityType:'common',price:10,marketCap:50e6,medianDollarVolume20d:500_000,provenance:{...base.provenance}};
 await db().prepare('INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,universe,stage,strategy_hash) VALUES(?,?,?,?,?,?,?,?,?)').bind('sec-research','2026-09-20','2026-09-20','running','Bulk Quotes/SEC Frames + Opportunity SEC v12 · full',1,'paged-v1',11,currentHash()).run();
 await db().prepare('INSERT INTO raw_cache(key,source,retrieved_at,payload) VALUES(?,?,?,?)').bind('universe:sec-research:opportunity:0','test',now,JSON.stringify([{ticker:snapshot.symbol,cik:snapshot.cik}])).run();
 await insertSnapshot('sec-research',snapshot).run();setOpportunityResearchResult({providerStatus:'retrieved',retryable:false});
 try{const result=await processScanBatch('sec-research');assert.equal(result.done,true);assert.equal(result.run.stage,13);assert.equal(result.run.sec_requests,2);const stored=sqlite.prepare("SELECT payload,evaluation FROM fundamental_snapshots WHERE run_id='sec-research'").get();const payload=JSON.parse(stored.payload);assert.equal(payload.opportunityResearch.earnings.providerStatus,'retrieved');assert.equal(payload.opportunityResearch.financialStrength.providerStatus,'retrieved');const evaluation=JSON.parse(stored.evaluation).opportunity;assert.equal(evaluation.researchState,'needs-research');assert.equal(evaluation.sourceEligible,false);assert(evaluation.factors.find(f=>f.id==='earningsQuality').rationale.includes('Synthetic runtime provider fixture'));}
 finally{setOpportunityResearchResult({providerStatus:'retrieved',retryable:false});}
});
test('SEC research stage resumes across eight-row pages and records a stable 403 without retrying',async()=>{
 const now=new Date().toISOString(),companies=Array.from({length:9},(_,index)=>({ticker:`SEC403${index}`,cik:2000+index}));
 await db().prepare('INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,universe,stage,strategy_hash) VALUES(?,?,?,?,?,?,?,?,?)').bind('sec-403-pages','2026-09-20','2026-09-20','running','Bulk Quotes/SEC Frames + Opportunity SEC v12 · full',companies.length,'paged-v1',11,currentHash()).run();
 await db().prepare('INSERT INTO raw_cache(key,source,retrieved_at,payload) VALUES(?,?,?,?)').bind('universe:sec-403-pages:opportunity:0','test',now,JSON.stringify(companies)).run();
 for(const company of companies)await insertSnapshot('sec-403-pages',{...base,symbol:company.ticker,cik:company.cik,asOf:now,securityType:'common',price:10,marketCap:50e6,medianDollarVolume20d:500_000,provenance:{...base.provenance}}).run();
 setOpportunityResearchResult({providerStatus:'unavailable',retryable:false,error:'HTTP 403'});resetOpportunityCalls();
 try{
  const first=await processScanBatch('sec-403-pages');assert.equal(first.done,false);assert.equal(first.run.offset,8);assert.equal(first.run.retryPending,0);assert.equal(first.run.sec_requests,16);assert.equal(opportunityCalls,8);
  const final=await processScanBatch('sec-403-pages');assert.equal(final.done,true);assert.equal(final.run.stage,13);assert.equal(final.run.status,'partial');assert.equal(final.run.retryPending,0);assert.equal(final.run.sec_failed,9);assert.equal(final.run.sec_requests,18);assert.equal(opportunityCalls,9);assert.match(final.run.error,/SEC/);
 }finally{setOpportunityResearchResult({providerStatus:'retrieved',retryable:false});}
});
test('terminal SEC failures from an earlier page remain visible in the final scan status',async()=>{
 const now=new Date().toISOString(),companies=Array.from({length:9},(_,index)=>({ticker:`SEC-MIXED-${index}`,cik:3000+index}));
 await db().prepare('INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,universe,stage,strategy_hash) VALUES(?,?,?,?,?,?,?,?,?)').bind('sec-mixed-pages',now,now,'running','Bulk Quotes/SEC Frames + Opportunity SEC v14 · full',companies.length,'paged-v1',11,currentHash()).run();
 await db().prepare('INSERT INTO raw_cache(key,source,retrieved_at,payload) VALUES(?,?,?,?)').bind('universe:sec-mixed-pages:opportunity:0','test',now,JSON.stringify(companies)).run();
 for(const company of companies)await insertSnapshot('sec-mixed-pages',{...base,symbol:company.ticker,cik:company.cik,asOf:now,securityType:'common',price:10,marketCap:50e6,medianDollarVolume20d:500_000,provenance:{...base.provenance}}).run();
 setOpportunityResearchResult([...Array.from({length:8},()=>({providerStatus:'unavailable',retryable:false,error:'HTTP 403'})),{providerStatus:'retrieved',retryable:false}]);
 try{
  const first=await processScanBatch('sec-mixed-pages');assert.equal(first.done,false);assert.equal(first.run.offset,8);assert.equal(first.run.failed,8);
  const final=await processScanBatch('sec-mixed-pages');assert.equal(final.done,true);assert.equal(final.run.status,'partial');assert.equal(final.run.failed,8);assert.equal(final.run.sec_failed,8);assert.match(final.run.error,/8/);
 }finally{setOpportunityResearchResult({providerStatus:'retrieved',retryable:false});}
});
test('SEC research stage records mismatched-issuer payloads as validation failures, not successful coverage',async()=>{
 const now=new Date().toISOString(),company={ticker:'SECIDENTITY',cik:2888};
 await db().prepare('INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,universe,stage,strategy_hash) VALUES(?,?,?,?,?,?,?,?,?)').bind('sec-invalid-identity','2026-09-20','2026-09-20','running','Bulk Quotes/SEC Frames + Opportunity SEC v12 · full',1,'paged-v1',11,currentHash()).run();
 await db().prepare('INSERT INTO raw_cache(key,source,retrieved_at,payload) VALUES(?,?,?,?)').bind('universe:sec-invalid-identity:opportunity:0','test',now,JSON.stringify([company])).run();
 await insertSnapshot('sec-invalid-identity',{...base,symbol:company.ticker,cik:company.cik,asOf:now,securityType:'common',price:10,marketCap:50e6,medianDollarVolume20d:500_000,provenance:{...base.provenance}}).run();
 setOpportunityResearchResult({providerStatus:'invalid',retryable:false,error:'SEC issuer CIK mismatch'});
 try{
  const result=await processScanBatch('sec-invalid-identity');
  assert.equal(result.done,true);assert.equal(result.run.status,'partial');assert.equal(result.run.sec_success,0);assert.equal(result.run.sec_failed,1);assert.match(result.run.error,/SEC/);
  const stored=await db().prepare("SELECT payload,evaluation FROM fundamental_snapshots WHERE run_id='sec-invalid-identity'").first();
  assert.equal(JSON.parse(stored.payload).opportunityResearch.earnings.providerStatus,'invalid');
  const evaluation=JSON.parse(stored.evaluation).opportunity;assert.equal(evaluation.researchState,'needs-research');assert.equal(evaluation.sourceEligible,false);
 }finally{setOpportunityResearchResult({providerStatus:'retrieved',retryable:false});}
});
test('concurrent quick/full starts share one durable run before any network call',async()=>{
  await db().prepare("UPDATE strategy_runs SET stage=13,status='complete',lease_until=0 WHERE status='running'").run();
 await db().prepare("UPDATE strategy_runs SET created_at='2000-01-01',updated_at='2000-01-01' WHERE status IN ('complete','partial')").run();
 const before=universeCalls;
 const results=await Promise.all([startScan('full'),startScan('quick'),startScan('full')]);
 assert.equal(new Set(results.map(r=>r.id)).size,1);assert.equal(results[0].stage,0);assert.equal(universeCalls,before);
 setUniverse([{ticker:'INIT',name:'Synthetic initialized company',price:10,marketCap:100e6,cik:123}]);
 try{
  const initialized=await processScanBatch(results[0].id);assert.equal(initialized.done,false);assert.equal(initialized.run.total,1);assert.equal(initialized.run.stage,1);
  let quoted=await processScanBatch(results[0].id),publicationTicks=0;
  while(quoted.ratingPublication&&!quoted.ratingPublication.done&&publicationTicks++<20)quoted=await processScanBatch(results[0].id);
  assert.equal(quoted.run.stage,4);assert.equal(quoted.run.total,1);
  await db().prepare("UPDATE strategy_runs SET stage=13,status='complete' WHERE id=?").bind(results[0].id).run();
 }finally{setUniverse([]);}
});
test('initialization outage retries after restart and terminates after three attempts',async()=>{
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,strategy_hash) VALUES('init-outage','2000-01-01','2000-01-01','running','Bulk Quotes/SEC Frames v7 · full',?)").bind(currentHash()).run();
 for(let i=0;i<3;i++){
  const r=await processScanBatch('init-outage');assert.equal(r.done,i===2);assert.equal(r.run.status,i===2?'failed':'running');assert.equal(r.run.stage,0);
 }
});
test('missing quote checkpoint terminates after bounded retries instead of sticking',async()=>{
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,universe,stage,strategy_hash) VALUES('missing-quotes','2030-01-01','2030-01-01','running','Bulk Quotes/SEC Frames v7 · full',1000,'paged-v1',1,?)").bind(currentHash()).run();
 for(let i=0;i<3;i++){const result=await processScanBatch('missing-quotes');assert.equal(result.done,i===2);assert.equal(result.run.status,i===2?'failed':'running');}
});
test('exhausted SEC checkpoint recovery resets score cursor before continuing',async()=>{
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,universe,stage,offset,strategy_hash) VALUES('missing-ciks','2030-01-02','2030-01-02','running','Bulk Quotes/SEC Frames v7 · full',1,'paged-v1',4,8,?)").bind(currentHash()).run();
 for(let i=0;i<3;i++){const result=await processScanBatch('missing-ciks');if(i===2){assert.equal(result.run.stage,9);assert.equal(result.run.offset,0);}}
});
test('status API ignores incompatible active runs from previous strategy hashes',async()=>{
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,universe,stage,strategy_hash) VALUES('old-hash-active','2031-01-01','2031-01-01','running','Bulk Quotes/SEC Frames v6 · full',1,'[]',4,'old-hash')").run();
 const payload=await (await GET(new Request('https://radar.test/api/radar?status=1'))).json();assert.notEqual(payload.run?.id,'old-hash-active');
});
test('status polling is compact and does not send snapshots or the universe',async()=>{
 const response=await GET(new Request('https://radar.test/api/radar?status=1'));const raw=await response.text(),data=JSON.parse(raw);
 assert.equal(response.status,200);assert(raw.length<2000);assert(!('snapshots'in data));assert(!('universe'in data.run));
});
test('company lookup query uses the symbol/date index',()=>{
 const plan=sqlite.prepare('EXPLAIN QUERY PLAN SELECT payload FROM fundamental_snapshots WHERE symbol=? ORDER BY as_of DESC LIMIT 1').all('TEST');
 assert(plan.some(row=>row.detail.includes('snapshot_symbol_date_idx')));
});
test('source reconciliation compares matching periods and preserves prior conflicts',()=>{
 const p=(period)=>({source:'TEST',periodEnd:period,availableAt:'2026-01-01',retrievedAt:'2026-01-02'});
 const current={...base,asOf:'2026-09-08',revenue:100,sourceConflicts:['existing issue'],provenance:{revenue:p('2025-12-31')}};
 const previous={...base,revenue:200,provenance:{revenue:p('2024-12-31')}};
 assert.deepEqual(reconcile(current,previous).sourceConflicts,['existing issue']);
 previous.provenance.revenue=p('2025-12-31');assert.equal(reconcile(current,previous).sourceConflicts.length,2);
 const missing={...current,revenue:null};previous.provenance.revenue.availableAt='2027-01-01';assert.equal(reconcile(missing,previous).revenue,null);
 previous.provenance.revenue.availableAt='2026-01-01';assert.equal(reconcile(missing,previous).revenue,200);assert.equal(missing.revenue,null);
});
test('RSS normalization excludes future news, unsafe links and duplicates, retaining CDATA text',()=>{
 const item=(date,link='https://news.example/article')=>`<item><title><![CDATA[Real &amp; sourced]]></title><link>${link}</link><pubDate>${date}</pubDate></item>`;
 const xml=item('Mon, 07 Sep 2026 14:00:00 GMT')+item('Mon, 07 Sep 2026 14:00:00 GMT')+item('Tue, 08 Sep 2026 14:00:00 GMT','https://news.example/future')+item('bad','https://news.example/bad')+item('Mon, 07 Sep 2026 14:00:00 GMT','javascript:alert(1)');
 const items=parseNews(xml,'2026-09-08T00:00:00Z');assert.equal(items.length,1);assert.equal(items[0].title,'Real & sourced');assert.equal(items[0].publishedAt,'2026-09-07T14:00:00.000Z');
});
test('long Retry-After is honored across calls without immediate provider hammering',async()=>{
 const original=globalThis.fetch;let calls=0;
 globalThis.fetch=async()=>{calls++;return new Response('',{status:429,headers:{'Retry-After':'120'}});};
 try{for(let i=0;i<2;i++)await assert.rejects(fetchJson('https://rate-limit.test/facts'),/rate limited/);assert.equal(calls,1);}finally{globalThis.fetch=original;}
});
test('push ownership, same-origin, key validation, delivery acceptance and expired cleanup',async()=>{
 const vapid=webpush.generateVAPIDKeys(),client=createECDH('prime256v1');client.generateKeys();
 const subscription={endpoint:'https://fcm.googleapis.com/fcm/send/test-only',keys:{p256dh:client.getPublicKey().toString('base64url'),auth:randomBytes(16).toString('base64url')}};
 assert(validPushSubscription(subscription));
 for(const endpoint of ['https://127.0.0.1/test','https://fcm.googleapis.com.attacker.test','http://fcm.googleapis.com/test','https://user@fcm.googleapis.com/test'])assert(!validPushSubscription({...subscription,endpoint}));
 assert(!validPushSubscription({...subscription,keys:{...subscription.keys,auth:'bad'}}));
 const env={VAPID_PUBLIC_KEY:vapid.publicKey,VAPID_PRIVATE_KEY:vapid.privateKey};
 const send=(path,payload,cookie,origin='https://radar.test')=>worker.fetch(new Request('https://radar.test'+path,{method:'POST',headers:{...(origin?{origin}:{}),...(cookie?{cookie}:{}),'content-type':'application/json'},body:JSON.stringify(payload)}),env,{waitUntil:()=>{}});
 assert.equal((await send('/api/push/subscribe',subscription,null,null)).status,403);
 const registered=await send('/api/push/subscribe',subscription);assert.equal(registered.status,200);const cookie=registered.headers.get('set-cookie').split(';')[0];
 assert.equal((await send('/api/push/subscribe',subscription)).status,403);
 const originalPrepare=runtimeEnv.DB.prepare;let hiddenPreflight=false;
 runtimeEnv.DB.prepare=sql=>String(sql).startsWith('SELECT owner FROM push_subscriptions WHERE endpoint=')&&!hiddenPreflight?(hiddenPreflight=true,{bind:()=>({first:async()=>null})}):originalPrepare(sql);
 try{const raced=await send('/api/push/subscribe',subscription,'radar-visitor=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');assert.equal(raced.status,403);}
 finally{runtimeEnv.DB.prepare=originalPrepare;}
 const quotaCookie='radar-visitor=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
 for(let index=0;index<11;index++){
  const endpointSubscription={...subscription,endpoint:`https://fcm.googleapis.com/fcm/send/quota-${index}`};
  const response=await send('/api/push/subscribe',endpointSubscription,quotaCookie);
  assert.equal(response.status,index<10?200:429);
 }
 await db().prepare('DELETE FROM push_subscriptions WHERE owner=?').bind('visitor:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb').run();
 assert.equal((await send('/api/push/test',{endpoint:subscription.endpoint})).status,404);
 const original=globalThis.fetch;let status=201,calls=0;
 globalThis.fetch=async(url,options)=>{calls++;assert.equal(options.redirect,'error');assert(options.body.length>0);return new Response('',{status});};
 try{
  assert.equal((await send('/api/push/test',{endpoint:subscription.endpoint},cookie)).status,200);
  status=410;assert.equal((await send('/api/push/test',{endpoint:subscription.endpoint},cookie)).status,410);
  assert.equal((await send('/api/push/test',{endpoint:subscription.endpoint},cookie)).status,404);assert.equal(calls,2);
 }finally{globalThis.fetch=original;}
});

test('SEC pages checkpoint and classify the optional boundary correctly',async()=>{
 const original=globalThis.fetch;let requests=0;
 globalThis.fetch=async()=>{requests++;return Response.json({data:[{cik:999999,end:'2025-12-31',val:100}]});};
 try{
  let initial=new Map(),offset=0,success=0,optional=0;
  for(let page=0;page<4;page++){
   const result=await fetchBulkFundamentals([999999],new Date('2026-09-08T00:00:00Z'),{offset,limit:4,initial});
   assert.equal(result.nextOffset,offset+4);assert.equal(result.done,page===3);initial=result.fundamentals;offset=result.nextOffset;success+=result.success;optional+=result.optionalSuccess;
  }
  assert.equal(requests,16);assert.equal(success,13);assert.equal(optional,3);assert(initial.has(999999));
 }finally{globalThis.fetch=original;}
});
test('import preserves share ratio and enrichment, rejecting unrecognized fields instead of silently dropping them',()=>{
 const value={...base,shareCountRatio:1.02,cash:1,debt:0,targetMean:12,news:[{title:'TEST ONLY',link:'https://example.test/story',publishedAt:base.asOf}]};
 const parsed=importSchema.parse([value])[0];assert.equal(parsed.shareCountRatio,1.02);assert.equal(parsed.cash,1);assert.equal(parsed.news[0].title,'TEST ONLY');
 assert.equal(importSchema.safeParse([{...value,unexpectedSecret:'TEST'}]).success,false);
});
test('15000 directory rows use bounded durable pages and resume quote progress',async()=>{
 const companies=Array.from({length:15000},(_,i)=>({ticker:`SYN${i}`,name:'Synthetic company only',cik:i+1,exchange:'NYSE',price:5,marketCap:100e6}));
 setUniverse(companies);await hideOtherLists();
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,strategy_hash) VALUES('large-directory','2000-01-01','2000-01-01','running','Bulk Quotes/SEC Frames v7 · full',?)").bind(currentHash()).run();
 try{
  const initialized=await processScanBatch('large-directory');assert.equal(initialized.run.total,15000);assert.equal(initialized.run.stage,1);
  const max=sqlite.prepare("SELECT MAX(length(payload)) AS bytes,COUNT(*) AS pages FROM raw_cache WHERE key LIKE 'universe:large-directory:quotes:%'").get();assert.equal(max.pages,150);assert(max.bytes<1_000_000);
  let ratingProgress;for(let chunk=0;chunk<188;chunk++)ratingProgress=await publishDirectoryRatings(initialized.run,100);let repairTicks=0,finalRankMs=0;while(!ratingProgress.done&&repairTicks++<1000){const publishing=ratingProgress.phase==='publish',started=Date.now();ratingProgress=await publishDirectoryRatings(initialized.run,100);if(publishing)finalRankMs=Date.now()-started;}assert.equal(ratingProgress.done,true);assert(finalRankMs<10_000,`15,000-row atomic rank publication took ${finalRankMs}ms`);console.log(`15,000-row atomic rank publication: ${finalRankMs}ms`);
  const pendingAggregates=await readState({runId:'large-directory:ratings-v6',limit:1});assert.equal(pendingAggregates.aggregatesReady,false);assert.equal(pendingAggregates.summary.opportunityRanked,null);assert.equal(pendingAggregates.coverage,null);
  const pendingReport=await reportGET(new Request('https://radar.test/api/scan-report?runId=large-directory:ratings-v6&strategy=opportunity&offset=0'));assert.equal(pendingReport.status,200);const pendingReportPayload=await pendingReport.json();assert.equal(pendingReportPayload.aggregatesReady,false);assert.equal(pendingReportPayload.counts,null);assert.deepEqual(pendingReportPayload.blockers,[]);
  let aggregates=await publishRunAggregatesBatch('large-directory:ratings-v6',100),aggregateTicks=1;while(!aggregates.done&&aggregateTicks++<200)aggregates=await publishRunAggregatesBatch('large-directory:ratings-v6',100);assert.equal(aggregates.done,true);const persistedAggregate=sqlite.prepare("SELECT complete,json_extract(summary_json,'$.summary.total') AS total,json_extract(summary_json,'$.summary.opportunityRanked') AS ranked,cursor_symbol FROM opportunity_run_aggregates WHERE run_id='large-directory:ratings-v6'").get();assert.equal(persistedAggregate.total,15000);assert.equal(persistedAggregate.ranked,15000,JSON.stringify(persistedAggregate));
  const ratings=await readState({runId:'large-directory:ratings-v6',limit:1});assert.equal(ratings.summary.total,15000);assert.equal(ratings.summary.opportunityRanked,15000);assert.equal(ratings.summary.missingFactorScores,0);assert.equal(ratings.summary.missingFinalGrades,0);assert.equal(ratings.storedEvaluations[0].opportunity.factors.length,8);assert.equal(ratings.rankPositions[0],1);assert.notEqual(ratings.run.id,ratings.dataRunId,'complete directory publication does not hide ongoing acquisition');
  for(let page=0;page<150;page++){const result=await processScanBatch('large-directory');assert.equal(result.run.stage,page===149?4:1);if(page<149)assert.equal(result.run.offset,(page+1)*100);}
  assert.equal(sqlite.prepare("SELECT universe FROM strategy_runs WHERE id='large-directory'").get().universe,'paged-v2');
  await db().prepare("UPDATE strategy_runs SET stage=9,offset=1200 WHERE id='large-directory'").run();
  const scored=await processScanBatch('large-directory');assert.equal(scored.run.offset,1400);assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM fundamental_snapshots WHERE run_id='large-directory'").get().n,200);
 }finally{setUniverse([]);await showOtherLists();}
});

test('unified opportunity pages keep incomplete companies in research and never rank them',async()=>{
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,processed,stage,strategy_hash) VALUES('ranked-order','2099-01-01','2099-01-01','complete','Bulk Quotes/SEC Frames v10 · full',7,7,13,?)").bind(currentHash()).run();
 // Changed (capture-span guard): every row of the run is captured on one day;
 // these were a month apart, which would refuse the run.
 await insertSnapshot('ranked-order',{...base,asOf:'2026-09-30T23:00:00Z',symbol:'RANK-HIGH',name:'High score fixture',marketCap:50e6,return12m:-.2,evSales:1,ps:1,revenueGrowth:.25,operatingMarginTrend:.12,insiderBuyValue:50000,cash:20e6,debt:1e6}).run();
 await insertSnapshot('ranked-order',{...base,asOf:'2026-09-30T23:00:00Z',symbol:'RANK-LOW',name:'Low score fixture',marketCap:1.8e9,return12m:-.6,evSales:9,ps:9,revenueGrowth:-.2,operatingMarginTrend:-.1,insiderBuyValue:0,cash:1e6,debt:50e6}).run();
 await insertSnapshot('ranked-order',{...base,asOf:'2026-09-30T23:00:00Z',symbol:'RANK-FAIL',name:'Failed gate fixture',marketCap:5e9,return12m:.4}).run();
 const asOf='2026-09-30T23:00:00Z';
 const annual=(year,revenue,income,cash,capex,rightsStatus='redistribution-permitted')=>{const end=`${year}-12-31`,source={source:'SEC Company Facts · runtime fixture',url:'https://data.sec.gov/api/xbrl/companyfacts/CIK0000000001.json',periodEnd:end,availableAt:`${Number(year)+1}-02-01T00:00:00Z`,retrievedAt:`${Number(year)+1}-02-02T00:00:00Z`,rightsStatus,confidence:'high'};const value=n=>({value:n,unit:'USD',source});return{start:`${year}-01-01`,end,metrics:{revenue:value(revenue),netIncome:value(income),operatingCashFlow:value(cash),capitalExpenditure:value(capex)}}};
 const researched=(symbol,values,rights='redistribution-permitted')=>insertSnapshot('ranked-order',{...base,symbol,asOf,opportunityResearch:{earnings:{providerStatus:'retrieved',coverage:{annualPeriodsFound:values.length,quarterlyPeriodsFound:0,selectedUnit:'USD'},annual:values.map((values,index)=>annual(String(2023+index),...values,rights)),quarterly:[],missing:[],conflicts:[],limitations:[],readyForScoring:false},financialStrength:{providerStatus:'retrieved',industryModel:'industrial-operating-company',metrics:{},missing:[],conflicts:[],limitations:[],readyForScoring:false}}});
 await researched('RANK-STRONG',[[100,10,14,4],[120,18,22,5],[150,30,40,8]]).run();
 await researched('RANK-GROWTH',[[100,20,24,8],[150,30,35,10],[225,45,55,15]]).run();
 await researched('RANK-LOSS',[[100,-5,0,3],[130,-4,2,3],[180,-2,4,4]]).run();
 await researched('RANK-UNVERIFIED',[[500,100,150,10],[600,120,180,10],[700,140,210,10]],'unknown').run();
 await finishEvaluation('ranked-order');
 const ranked=await readState({strategy:'opportunity',opportunityState:'ranked',limit:10});assert.equal(ranked.summary.total,7);assert.equal(ranked.summary.opportunityRanked,7);assert.equal(ranked.snapshots.length,7);
 const first=await readState({strategy:'opportunity',opportunityState:'needs-research',limit:1});assert.equal(first.summary.opportunityRanked,7);assert.equal(first.snapshots.length,1);assert.equal(first.page.hasMore,true);
 const second=await readState({strategy:'opportunity',opportunityState:'needs-research',limit:10,offset:1});assert.equal(second.snapshots.length,6);
 const all=await readState({strategy:'opportunity',opportunityState:'needs-research',limit:10});assert.equal(all.snapshots.length,7);assert(all.snapshots.some(s=>s.symbol==='RANK-FAIL'));
 assert.deepEqual([...first.snapshots,...second.snapshots].map(s=>s.symbol),all.snapshots.map(s=>s.symbol));
 assert.ok(all.storedEvaluations.every((row,index)=>index===0||all.storedEvaluations[index-1].opportunity.score>=row.opportunity.score));
 assert.deepEqual(all.rankPositions,[1,2,3,4,5,6,7]);
});

test('research-fit pages retain canonical scores and ranks while requiring current operating evidence',async()=>{
 const runId='research-fit-pages',asOf='2026-10-10T20:00:00.000Z',marketDay='2026-10-09';
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,processed,stage,strategy_hash) VALUES(?,?,?,'complete','Research fit · full',8,8,13,?)").bind(runId,'2100-01-01','2100-01-01',currentHash()).run();
 const market={source:'Market fixture with unresolved reuse rights',url:'https://example.com/market',periodEnd:marketDay,availableAt:'2026-10-09T21:00:00.000Z',retrievedAt:'2026-10-10T18:00:00.000Z',rightsStatus:'unknown',confidence:'high',currency:'USD'};
 const official={source:'Official listing fixture',url:'https://www.nasdaqtrader.com/symbol-directory',periodEnd:marketDay,availableAt:'2026-10-09T21:00:00.000Z',retrievedAt:'2026-10-10T18:00:00.000Z',rightsStatus:'public-domain',confidence:'high'};
 const sec={source:'SEC Company Facts fixture',url:'https://data.sec.gov/api/xbrl/companyfacts/CIK0000000001.json',periodStart:'2025-01-01',periodEnd:'2025-12-31',availableAt:'2026-02-01T00:00:00.000Z',retrievedAt:'2026-10-10T18:00:00.000Z',rightsStatus:'redistribution-permitted',confidence:'high',currency:'USD',scope:'consolidated'};
 const balance={...sec,periodStart:undefined};
 const annualMetric=value=>({value,unit:'USD',source:sec});
 const researched={earnings:{providerStatus:'retrieved',coverage:{annualPeriodsFound:1,quarterlyPeriodsFound:0,selectedUnit:'USD'},annual:[{start:'2025-01-01',end:'2025-12-31',metrics:{revenue:annualMetric(100_000_000)}}],quarterly:[],missing:[],conflicts:[],limitations:[],readyForScoring:false},financialStrength:{providerStatus:'retrieved',industryModel:'industrial-operating-company',metrics:{},missing:[],conflicts:[],limitations:[],readyForScoring:false}};
 const make=(symbol,overrides={})=>({...base,symbol,asOf,cik:1,listingStatus:'current',securityType:'common',exchange:'Nasdaq',price:10,marketCap:100_000_000,medianDollarVolume20d:250_000,revenue:100_000_000,netIncome:10_000_000,fcf:12_000_000,cash:30_000_000,debt:1_000_000,ps:1,evSales:1,dilution:0,splitAdjusted:true,opportunityResearch:researched,provenance:{...base.provenance,securityType:official,exchange:official,price:market,marketCap:market,medianDollarVolume20d:market,revenue:sec,netIncome:sec,fcf:sec,cash:balance,debt:balance,ps:market,evSales:market,dilution:market},...overrides});
 const wrongIssuerResearch=structuredClone(researched);
 wrongIssuerResearch.earnings.annual[0].metrics.revenue.source.url='https://data.sec.gov/api/xbrl/companyfacts/CIK0000000002.json';
 // FIT-MICRO is a $25M micro-cap: at the $5M floor the market-risk cap sets valuation to 0, which leaves research fit by design.
 const cases=[make('FIT-A'),make('FIT-MICRO',{marketCap:25_000_000}),make('FIT-B',{marketCap:4_500_000_000}),make('FIT-MEGA',{marketCap:5_000_000_001}),make('FIT-WARRANT',{securityType:'warrant'}),make('FIT-RISK',{debt:300_000_000}),make('FIT-LIQUIDITY',{medianDollarVolume20d:100_000}),make('FIT-ISSUER',{opportunityResearch:wrongIssuerResearch})];
 for(const snapshot of cases)await insertSnapshot(runId,snapshot).run();
 invalidateStateCache();
 await finishEvaluation(runId);
 const full=await readState({runId,limit:20});
 const fullBySymbol=new Map(full.snapshots.map((row,index)=>[row.symbol,{rank:full.rankPositions[index],score:full.storedEvaluations[index].opportunity.score}]));
 assert.equal(await db().prepare('SELECT run_id FROM opportunity_rank_projection_versions WHERE run_id=?').bind(runId).first(),null,'ordinary ranked reads do not start a full research-fit backfill');
 await assert.rejects(readState({runId,researchFit:true,limit:20}),error=>error.status===409);
 const concurrent=await Promise.all([publishResearchFitRankProjectionBatch(runId,2),publishResearchFitRankProjectionBatch(runId,2)]);
 assert(concurrent.every(result=>result.processed<=2));
 let published=concurrent.find(result=>result.done)||concurrent[0],processed=concurrent.reduce((sum,result)=>sum+result.processed,0),ticks=0;
 while(!published.done&&ticks++<10){published=await publishResearchFitRankProjectionBatch(runId,2);processed+=published.processed;}
 assert(published.done);assert.equal(processed,8,'concurrent and resumed slices process each ranking row once');
 const projection=await db().prepare('SELECT revision,rubric_hash,projection_version,cursor_rank_position,complete FROM opportunity_rank_projection_versions WHERE run_id=?').bind(runId).first();
 assert.equal(projection.revision,full.release.revision);assert.equal(projection.rubric_hash,full.release.rubricHash);assert.equal(projection.projection_version,'research-fit-v1');
 assert.equal(projection.complete,1);assert.equal(projection.cursor_rank_position,8);
 const projected=(await db().prepare('SELECT symbol,research_fit,research_fit_financing_pass,rank_position FROM opportunity_rankings WHERE run_id=? ORDER BY rank_position').bind(runId).all()).results;
 const eligible=new Set(['FIT-A','FIT-B','FIT-MICRO']);
 assert.deepEqual(projected.filter(row=>row.research_fit===1).map(row=>row.symbol).sort(),[...eligible].sort());
 for(const row of projected){const evaluation=full.storedEvaluations[full.snapshots.findIndex(snapshot=>snapshot.symbol===row.symbol)].opportunity;assert.equal(row.research_fit_financing_pass===1,evaluation.checks.some(check=>check.id==='thesis-financing'&&check.status==='PASS'));}
 const projectedPlan=sqlite.prepare('EXPLAIN QUERY PLAN SELECT s.payload,s.evaluation,r.rank_position FROM opportunity_rankings r INDEXED BY opportunity_research_fit_idx JOIN fundamental_snapshots s ON s.run_id=r.run_id AND s.symbol=r.symbol WHERE r.run_id=? AND r.research_fit=1 ORDER BY r.research_fit_financing_pass DESC,r.rank_position LIMIT ? OFFSET ?').all(runId,40,0);
 assert(projectedPlan.some(row=>row.detail.includes('opportunity_research_fit_idx')));assert(!projectedPlan.some(row=>row.detail.includes('TEMP B-TREE')));
 const firstResponse=await GET(new Request('https://radar.test/api/radar?fit=research&limit=1'));
 assert.equal(firstResponse.status,200);const first=await firstResponse.json();
 assert.equal(first.page.hasMore,true);assert.equal(first.snapshots.length,1);
 assert.equal(first.storedEvaluations[0].opportunity.checks.find(check=>check.id==='market-cap').status,'UNKNOWN','a provisional research result must retain the unresolved market-rights badge');
 const pin=`runId=${encodeURIComponent(first.release.runId)}&release=${encodeURIComponent(first.release.token)}`;
 const secondResponse=await GET(new Request(`https://radar.test/api/radar?fit=research&limit=1&offset=1&${pin}`));
 assert.equal(secondResponse.status,200);const second=await secondResponse.json();
 const third=await (await GET(new Request(`https://radar.test/api/radar?fit=research&limit=1&offset=2&${pin}`))).json();
 const rows=[...first.snapshots,...second.snapshots,...third.snapshots];
 // Deliberate change: this view keeps the original order; financing review no longer jumps the queue.
 assert.deepEqual(rows.map(row=>row.symbol),[...eligible].map(symbol=>({symbol,...fullBySymbol.get(symbol)})).sort((left,right)=>left.rank-right.rank).map(row=>row.symbol));
 assert.equal(third.page.hasMore,false);
 for(const page of [first,second,third]){
  assert.equal(page.summary.total,8);
  const symbol=page.snapshots[0].symbol,original=fullBySymbol.get(symbol);
  assert.equal(page.rankPositions[0],original.rank);
  assert.equal(page.storedEvaluations[0].opportunity.score,original.score);
  assert.equal(page.release.token,full.release.token);
 }
 const searched=await (await GET(new Request(`https://radar.test/api/radar?fit=research&q=FIT-MICRO&${pin}`))).json();
 assert.deepEqual(searched.snapshots.map(row=>row.symbol),['FIT-MICRO']);
 assert.equal(searched.rankPositions[0],fullBySymbol.get('FIT-MICRO').rank);
 // Simulate a previous projection format and concurrent isolates observing a
 // current rating release. They may claim separate slices, but every slice is
 // bounded, cursor progress is durable, and no row is skipped or repeated.
 await db().prepare("UPDATE opportunity_rank_projection_versions SET projection_version='research-fit-v0' WHERE run_id=?").bind(runId).run();
 await db().prepare('UPDATE opportunity_rankings SET research_fit=0,research_fit_financing_pass=0 WHERE run_id=?').bind(runId).run();
 const [storageA,storageB]=await Promise.all([
  import(`../../.test-build/storage.mjs?projection-isolate-a=${Date.now()}`),
  import(`../../.test-build/storage.mjs?projection-isolate-b=${Date.now()}`),
 ]);
 const oldVersionBatches=await Promise.all([storageA.publishResearchFitRankProjectionBatch(runId,2),storageB.publishResearchFitRankProjectionBatch(runId,2)]);
 assert(oldVersionBatches.every(result=>result.processed<=2));
 published=oldVersionBatches.find(result=>result.done)||oldVersionBatches[0];processed=oldVersionBatches.reduce((sum,result)=>sum+result.processed,0);ticks=0;
 while(!published.done&&ticks++<10){published=await storageA.publishResearchFitRankProjectionBatch(runId,2);processed+=published.processed;}
 assert(published.done);assert.equal(processed,8);assert.equal((await db().prepare('SELECT projection_version FROM opportunity_rank_projection_versions WHERE run_id=?').bind(runId).first()).projection_version,'research-fit-v1');
 invalidateStateCache();
 const idempotent=await storageA.publishResearchFitRankProjectionBatch(runId,2);assert.equal(idempotent.done,true);assert.equal(idempotent.processed,0);
 const normal=await readState({runId,researchFit:false,opportunityState:'ranked',limit:20});
 assert.deepEqual(normal.rankPositions,full.rankPositions);assert.deepEqual(normal.snapshots.map(row=>row.symbol),full.snapshots.map(row=>row.symbol));
 await db().prepare('UPDATE opportunity_rating_versions SET revision=revision+1 WHERE run_id=?').bind(runId).run();
 await assert.rejects(publishResearchFitRankProjectionBatch(runId,2),error=>error.status===409,'stale rank release revisions cannot publish a projection batch');
 await assert.rejects(readState({runId,researchFit:true,limit:20}),error=>error.status===409,'a stale projection remains unavailable after the rating release changes');
 await db().prepare('DELETE FROM fundamental_snapshots WHERE run_id=?').bind(runId).run();
 await db().prepare('DELETE FROM opportunity_rankings WHERE run_id=?').bind(runId).run();
 await db().prepare('DELETE FROM opportunity_rank_versions WHERE run_id=?').bind(runId).run();
 await db().prepare('DELETE FROM opportunity_rank_projection_versions WHERE run_id=?').bind(runId).run();
 await db().prepare('DELETE FROM opportunity_rank_projection_leases WHERE run_id=?').bind(runId).run();
 await db().prepare('DELETE FROM strategy_runs WHERE id=?').bind(runId).run();invalidateStateCache();
});


test('radar preserves canonical scored quotes when a deep cache is newer',async()=>{
 const now='2101-01-01T00:00:00.000Z',symbols=Array.from({length:20},(_,index)=>`PAGE${index}`);
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,processed,stage,strategy_hash) VALUES('large-radar-page',? ,?,'complete','Bulk Quotes/SEC Frames v10 · full',20,20,13,?)").bind(now,now,currentHash()).run();
 for(const symbol of symbols)await insertSnapshot('large-radar-page',{...base,symbol,name:`Synthetic ${symbol}`}).run();
 const quote={price:17,dailyChange:.125,provenance:{price:{source:'test',periodEnd:'2026-09-30',tag:'last completed session close'},dailyChange:{source:'test',periodEnd:'2026-09-30',tag:'previous completed close'}}};
 await db().prepare('INSERT INTO raw_cache(key,source,retrieved_at,payload) VALUES(?,?,?,?)').bind('deep:v11:PAGE0','test',now,JSON.stringify({...quote,symbol:'PAGE0'})).run();
 await finishEvaluation('large-radar-page');
 const result=await readState({strategy:'opportunity',opportunityState:'needs-research',limit:20});
 assert.equal(result.snapshots.length,20);assert.equal(result.snapshots.find(snapshot=>snapshot.symbol==='PAGE0').dailyChange,base.dailyChange);assert.equal(result.snapshots.find(snapshot=>snapshot.symbol==='PAGE0').price,base.price);
});

test('latest scan report uses the same recomputed factor coverage as opportunity ranking',async()=>{
 const now=new Date().toISOString();
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,processed,stage,strategy_hash) VALUES('report-current',? ,?,'complete','Bulk Quotes/SEC Frames v10 · full',1,1,13,?)").bind('9999-12-31T00:00:00.000Z',now,currentHash()).run();
 const factSource={source:'SEC fixture',url:'https://data.sec.gov/api/xbrl/companyfacts/CIK0000000001.json',periodStart:'2025-07-01',periodEnd:'2026-06-30',availableAt:now,retrievedAt:now,currency:'USD',confidence:'high',rightsStatus:'redistribution-permitted'};
 await insertSnapshot('report-current',{...base,asOf:now,securityType:'common',symbol:'REPORT-CURRENT',name:'Synthetic report fixture',ps:2,price:10,marketCap:200,revenue:100,fcf:10,provenance:{marketCap:{...factSource,periodStart:undefined,periodEnd:now.slice(0,10)},ps:factSource,revenue:factSource,fcf:factSource,price:{...factSource,periodStart:undefined,periodEnd:now.slice(0,10)}}}).run();
 const stored=await db().prepare("SELECT evaluation FROM fundamental_snapshots WHERE run_id='report-current' AND symbol='REPORT-CURRENT'").first();
 const evaluation=JSON.parse(stored.evaluation),partial=evaluation.opportunity.factors[0];
 partial.evidenced=true;partial.complete=false;partial.score=7;partial.coveragePct=70;partial.points=partial.weight*.7;partial.sources=[{source:'SEC Company Facts · regression fixture',url:'https://data.sec.gov/api/xbrl/companyfacts/CIK0000000001.json',availableAt:now,periodEnd:now.slice(0,10),retrievedAt:now,rightsStatus:'redistribution-permitted'}];
 evaluation.opportunity.score=partial.points;evaluation.opportunity.coveragePct=partial.weight*.7;
 await db().prepare("UPDATE fundamental_snapshots SET evaluation=? WHERE run_id='report-current' AND symbol='REPORT-CURRENT'").bind(JSON.stringify(evaluation)).run();
 invalidateStateCache();
 await finishEvaluation('report-current');
 const response=await reportGET(new Request('https://radar.test/api/scan-report?runId=report-current&strategy=opportunity'));
 assert.equal(response.status,200);const payload=await response.json();
 assert.equal(payload.run.id,'report-current');assert.equal(payload.counts.total,1);assert.equal(payload.counts.withEvidence,0);
 assert.equal(payload.rows[0].symbol,'REPORT-CURRENT');assert.equal(payload.blockers.filter(blocker=>!blocker.id.startsWith('eligibility-')&&!blocker.id.startsWith('evidence-')).length,8);
 const eligibility=payload.blockers.filter(blocker=>blocker.id.startsWith('eligibility-'));
 assert.equal(eligibility.length,payload.rows[0].evaluation.checks.filter(check=>check.role==='eligibility'&&check.status!=='PASS').length);assert(eligibility.every(blocker=>blocker.count===1&&blocker.status==='UNKNOWN'));
 for(const factor of payload.rows[0].evaluation.factors)assert.equal(payload.blockers.find(blocker=>blocker.id===factor.id)?.count,factor.complete?0:1);
 assert.equal(payload.rows[0].evaluation.factors[0].evidenced,false);assert.equal(payload.rows[0].evaluation.factors[0].complete,false);
 assert.equal(payload.rows[0].evaluation.coveragePct,0);
 assert(payload.rows[0].evaluation.modelInputCoveragePct>=0&&payload.rows[0].evaluation.modelInputCoveragePct<=100);
});

test('all listings retain canonical saved grades, full-universe ranks, reports and profiles across reloads',async()=>{
 const id='acceptance-complete-universe',created='9999-12-31T23:59:59.999Z';
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,processed,stage,strategy_hash) VALUES(?,?,?,'complete','Acceptance · full',260,260,13,'old-rubric')").bind(id,created,created).run();
 const types=['common','adr','unit','warrant','right','unknown','preferred','fund','debt'];
 for(let index=0;index<260;index++){
  const symbol=`COMPLETE-${String(index).padStart(4,'0')}`;
  const snapshot={symbol,name:symbol,asOf:'2026-09-30T00:00:00Z',securityType:types[index%types.length],provenance:{}};
  if(index===1)snapshot.opportunityResearch={earnings:{conflicts:['Partial malformed historical section']}};
  await db().prepare('INSERT INTO fundamental_snapshots(id,run_id,symbol,as_of,payload,evaluation) VALUES(?,?,?,?,?,?)').bind(`${id}:${symbol}`,id,symbol,snapshot.asOf,JSON.stringify(snapshot),'{}').run();
 }
 await finishEvaluation(id);await readState({runId:id,limit:1});let releaseAggregate=await publishRunAggregatesBatch(id,100),releaseAggregateTicks=1;while(!releaseAggregate.done&&releaseAggregateTicks++<10)releaseAggregate=await publishRunAggregatesBatch(id,100);assert.equal(releaseAggregate.done,true);
 invalidateStateCache();const symbols=[],evaluations=new Map();
 for(let offset=0;offset<260;offset+=37){
  const response=await GET(new Request(`https://radar.test/api/radar?limit=37&offset=${offset}`));assert.equal(response.status,200);const page=await response.json();
  assert.equal(page.summary.opportunityRanked,260);assert.equal(page.summary.opportunityNeedsResearch,0);assert.equal(page.summary.opportunityExcluded,0);
  page.snapshots.forEach((snapshot,index)=>{const evaluation=page.storedEvaluations[index].opportunity;assert.equal(evaluation.score,0);assert.equal(evaluation.factors.filter(factor=>typeof factor.score==='number').length,8);assert.equal(page.rankPositions[index],offset+index+1);symbols.push(snapshot.symbol);evaluations.set(snapshot.symbol,evaluation);});
 }
 // Changed (rating status contract): the full-universe order is compareRatings,
 // so with equal zero scores rows are grouped by standing (insufficient before
 // not-rated) and then by symbol; every listing still has exactly one rank.
 const tier={rated:0,partial:1,insufficient:2,'not-rated':3};
 assert.equal(new Set(symbols).size,260);assert.deepEqual(symbols,[...symbols].sort((a,b)=>tier[evaluations.get(a).ratingStatus]-tier[evaluations.get(b).ratingStatus]||(a<b?-1:a>b?1:0)));
 for(const symbol of symbols){const response=await companyGET(new Request(`https://radar.test/api/company?symbol=${symbol}`));assert.equal(response.status,200);const company=await response.json();assert.deepEqual(company.evaluation,evaluations.get(symbol));assert.equal(company.ranking.position,symbols.indexOf(symbol)+1);}
 for(let offset=0;offset<260;offset+=25){const response=await reportGET(new Request(`https://radar.test/api/scan-report?runId=${id}&offset=${offset}`));assert.equal(response.status,200);const report=await response.json();assert.equal(report.counts.passed,260);report.rows.forEach((row,index)=>{assert.equal(row.rank,offset+index+1);assert.deepEqual(row.evaluation,evaluations.get(row.symbol));});}
 // Repair a current-version row with a null factor, and rebuild stable ranks.
 const corrupted=structuredClone(evaluations.get(symbols[100]));corrupted.factors[0].score=null;
 await db().prepare('UPDATE fundamental_snapshots SET evaluation=? WHERE run_id=? AND symbol=?').bind(JSON.stringify({opportunity:corrupted}),id,symbols[100]).run();
 invalidateStateCache();await assert.rejects(readState({limit:1}),error=>error.code==='evaluation_pending');await finishEvaluation(id);const repaired=await GET(new Request('https://radar.test/api/radar?limit=250'));const page=await repaired.json();assert.equal(page.summary.opportunityRanked,260);assert.deepEqual(page.storedEvaluations[100].opportunity,evaluations.get(symbols[100]));
 const searched=await GET(new Request(`https://radar.test/api/radar?q=${symbols[259]}`));const search=await searched.json();assert.equal(search.rankPositions[0],260);
 invalidateStateCache();const reload=await GET(new Request('https://radar.test/api/radar?limit=37'));assert.deepEqual((await reload.json()).storedEvaluations,page.storedEvaluations.slice(0,37));
 await db().prepare('INSERT INTO personal_watchlist(owner,symbol,created_at,payload) VALUES(?,?,?,?)').bind('complete-rating-owner',symbols[5],created,JSON.stringify({...base,symbol:symbols[5]})).run();
 invalidateStateCache();const favorites=await readState({strategy:'favorites',owner:'complete-rating-owner'});assert.deepEqual(favorites.storedEvaluations[0].opportunity,evaluations.get(symbols[5]));assert.equal(favorites.rankPositions[0],6);assert.equal(favorites.snapshots[0].asOf,'2026-09-30T00:00:00Z');
});

test('report conflict count avoids repeated full payload scans and follows snapshot mutations',async()=>{
 const runId='conflict-count-cache',now='2020-01-01T00:00:00.000Z';
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,processed,stage,strategy_hash) VALUES(?,?,?,'complete','Synthetic report cache · full',1,1,13,?)").bind(runId,now,now,currentHash()).run();
 await insertSnapshot(runId,{...base,symbol:'CONFLICT-CACHE'}).run();
 assert.equal(await readResearchConflictCount(runId),0);
 const originalPrepare=runtimeEnv.DB.prepare;
 runtimeEnv.DB.prepare=sql=>{if(sql.includes("json_array_length(payload,'$.opportunityResearch.earnings.conflicts')"))throw Error('report re-scanned cached full source payloads');return originalPrepare(sql);};
 try{assert.equal(await readResearchConflictCount(runId),0)}finally{runtimeEnv.DB.prepare=originalPrepare}
 await db().prepare('UPDATE fundamental_snapshots SET payload=? WHERE run_id=?').bind(JSON.stringify({...base,symbol:'CONFLICT-CACHE',opportunityResearch:{earnings:{conflicts:['conflicting revenue concepts']}}}),runId).run();
 assert.equal(await readResearchConflictCount(runId),1);
 await db().prepare('DELETE FROM fundamental_snapshots WHERE run_id=?').bind(runId).run();
 assert.equal(await readResearchConflictCount(runId),0);
});

test('publication pins pages, profiles, reports and complete export; rejects mutated releases',async()=>{
 const prior=await readState({limit:1});assert(prior.release);
 const pin=`runId=${prior.release.runId}&release=${prior.release.token}`;
 await db().prepare("UPDATE strategy_runs SET created_at='9998-12-31T23:59:59.999Z',updated_at='9998-12-31T23:59:59.999Z' WHERE id=?").bind(prior.dataRunId).run();
 const now='9999-12-31T23:59:59.999Z',id='release-new-full';
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,processed,stage,strategy_hash) VALUES(?,?,?,'complete','Release · full',1,1,13,?)").bind(id,now,now,currentHash()).run();
 await insertSnapshot(id,{...base,symbol:'NEW-RELEASE'}).run();await finishEvaluation(id);invalidateStateCache();
 assert.equal((await readState({limit:1})).dataRunId,id);
 const pinned=await (await GET(new Request(`https://radar.test/api/radar?${pin}`))).json();assert.equal(pinned.dataRunId,prior.dataRunId);
 const symbol=prior.snapshots[0].symbol;
 const company=await (await companyGET(new Request(`https://radar.test/api/company?symbol=${symbol}&${pin}`))).json();
 assert.deepEqual(company.evaluation,prior.storedEvaluations[0].opportunity);assert.deepEqual(company.release,prior.release);
 const report=await (await reportGET(new Request(`https://radar.test/api/scan-report?${pin}`))).json();assert.deepEqual(report.release,prior.release);
 const response=await exportGET(new Request(`https://radar.test/api/export?kind=data&${pin}`));assert.equal(response.status,200);
 const exported=await response.json();assert.equal(exported.results.length,prior.summary.total);assert.equal(exported.results.length,260);
 exported.results.forEach((row,index)=>{assert.equal(row.rank,index+1);assert.equal(row.evaluation.score,0);});
 const plans=sqlite.prepare("EXPLAIN QUERY PLAN SELECT s.payload FROM (SELECT run_id,symbol,rank_position FROM opportunity_rankings INDEXED BY opportunity_rank_position_idx WHERE run_id=? ORDER BY rank_position LIMIT 25 OFFSET 100) r JOIN fundamental_snapshots s ON s.run_id=r.run_id AND s.symbol=r.symbol ORDER BY r.rank_position").all(prior.dataRunId);
 assert(plans.some(row=>row.detail.includes('opportunity_rank_position_idx')));assert(plans.some(row=>row.detail.includes('CO-ROUTINE r')));
 // Changed (capture-span guard): the mutated row keeps its run's capture day;
 // a row a month older would refuse the whole run instead of re-rating it.
 await db().prepare('UPDATE fundamental_snapshots SET payload=? WHERE run_id=? AND symbol=?').bind(JSON.stringify({...base,symbol,asOf:'2026-09-30T00:00:00Z'}),prior.dataRunId,symbol).run();
 assert.equal((await GET(new Request(`https://radar.test/api/radar?${pin}`))).status,409);
 assert.equal((await companyGET(new Request(`https://radar.test/api/company?symbol=${symbol}&${pin}`))).status,409);
 assert.equal((await reportGET(new Request(`https://radar.test/api/scan-report?${pin}`))).status,409);
 assert.equal((await GET(new Request('https://radar.test/api/radar?release=unbound'))).status,400);
 await finishEvaluation(String(prior.dataRunId));
 await db().prepare('DELETE FROM fundamental_snapshots WHERE run_id=?').bind(id).run();await db().prepare('DELETE FROM strategy_runs WHERE id=?').bind(id).run();invalidateStateCache();
});

test('compact cards preserve canonical score identity while removing raw research payloads',async()=>{
 const complete=await readState({limit:10}),compact=await readState({limit:10,view:'compact'});
 assert.deepEqual(compact.release,complete.release);assert.deepEqual(compact.rankPositions,complete.rankPositions);
 for(let index=0;index<complete.snapshots.length;index++){
  assert.equal(compact.snapshots[index].opportunityResearch,undefined);assert.equal(compact.snapshots[index].operatingSignals,undefined,'cards send only what they show');
  const left=compact.storedEvaluations[index].opportunity,right=complete.storedEvaluations[index].opportunity;
  assert.equal(left.score,right.score);assert.equal(left.evaluationHash,right.evaluationHash);assert.equal(left.snapshotHash,right.snapshotHash);
  assert.deepEqual(left.factors.map(f=>[f.id,f.score,f.points]),right.factors.map(f=>[f.id,f.score,f.points]));
 }
});

test('shared provider reservations serialize independent callers and persist across module reloads',async()=>{
 const now=10000;const slots=await Promise.all(Array.from({length:12},()=>reserveProviderRequest('TEST-SEC',125,now)));
 assert.deepEqual([...slots].sort((a,b)=>a-b),Array.from({length:12},(_,i)=>i*125));
 const reloaded=await import('../../.test-build/provider-quota.mjs?restarted=1');assert.equal(await reloaded.reserveProviderRequest('TEST-SEC',125,now),1500);
});

test('unattended scan resumes a durable scoring cursor after a lease expires',async()=>{
 const id='scheduled-resume',created='9999-12-31T23:59:59.999Z';
 const companies=[{ticker:'AUTO-COMMON',cik:1,name:'Auto common',securityType:'common',price:10,marketCap:1000},{ticker:'AUTO-WARRANT',cik:1,name:'Auto warrant',securityType:'warrant',price:1,marketCap:100}];
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,stage,offset,universe,strategy_hash,lease_until) VALUES(?,?,?,'running','Bulk Quotes/Scheduled · full',2,9,0,?,?,?)").bind(id,created,created,JSON.stringify(companies),currentHash(),Date.now()+60000).run();
 const busy=await scheduledScanTick();assert.equal(busy.busy,true);assert.equal(busy.run.offset,0);
 await db().prepare('UPDATE strategy_runs SET lease_until=0 WHERE id=?').bind(id).run();
 const tick=await scheduledScanTick();assert.equal(tick.run.id,id);assert.equal(tick.run.stage,10);
 const rows=(await db().prepare('SELECT evaluation FROM fundamental_snapshots WHERE run_id=?').bind(id).all()).results;assert.equal(rows.length,2);assert(rows.every(row=>JSON.parse(row.evaluation).opportunity.factors.every(f=>Number.isFinite(f.score))));
 const unauthorized=await worker.fetch(new Request('https://radar.test/__radar-scheduled',{method:'POST'}),{}, {waitUntil:()=>{}});assert.equal(unauthorized.status,401);
 await db().prepare('DELETE FROM fundamental_snapshots WHERE run_id=?').bind(id).run();await db().prepare('DELETE FROM strategy_runs WHERE id=?').bind(id).run();
});

test('compressed history restores exact source/evaluation bytes and preserves report/profile parity',async()=>{
 const id='archive-acceptance',now='2020-01-01T00:00:00.000Z';
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,processed,stage,strategy_hash) VALUES(?,?,?,'complete','Historical · full',1,1,13,?)").bind(id,now,now,currentHash()).run();
 await insertSnapshot(id,{...base,symbol:'ARCHIVED',cik:400}).run();await finishEvaluation(id);const original=await readState({runId:id,limit:1});
 const row=await db().prepare('SELECT id,payload,evaluation FROM fundamental_snapshots WHERE run_id=?').bind(id).first();
 const userCounts=await db().prepare('SELECT (SELECT COUNT(*) FROM personal_watchlist) AS favorites,(SELECT COUNT(*) FROM portfolio_transactions) AS transactions').first();
 await db().batch(await archivedWriteStatements(row.id,row.payload,row.evaluation,undefined,true));
 const inline=await db().prepare('SELECT id,payload,evaluation FROM fundamental_snapshots WHERE run_id=?').bind(id).first();assert(JSON.parse(inline.payload).__archiveId);
 const restored=await restoreArchivedRow(inline);assert.equal(restored.payload,row.payload);assert.equal(restored.evaluation,row.evaluation);
 invalidateStateCache();const after=await readState({runId:id,limit:1});assert.deepEqual(after.storedEvaluations,original.storedEvaluations);
 const company=await (await companyGET(new Request(`https://radar.test/api/company?symbol=ARCHIVED&runId=${id}`))).json();assert.deepEqual(company.evaluation,original.storedEvaluations[0].opportunity);
 const report=await (await reportGET(new Request(`https://radar.test/api/scan-report?runId=${id}`))).json();assert.deepEqual(report.rows[0].evaluation,company.evaluation);
 assert.deepEqual(await db().prepare('SELECT (SELECT COUNT(*) FROM personal_watchlist) AS favorites,(SELECT COUNT(*) FROM portfolio_transactions) AS transactions').first(),userCounts);
 await db().prepare('DELETE FROM fundamental_snapshots WHERE run_id=?').bind(id).run();await db().prepare('DELETE FROM strategy_runs WHERE id=?').bind(id).run();invalidateStateCache();
});

test('a source mutation during publication cannot publish a mixed revision or erase the prior ranks',async()=>{
 const id='publication-race',now='2020-01-01T00:00:00.000Z';
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,processed,stage,strategy_hash) VALUES(?,?,?,'complete','Race · full',1,1,13,?)").bind(id,now,now,currentHash()).run();
 await insertSnapshot(id,{...base,symbol:'RACE',cik:990}).run();await finishEvaluation(id);const before=await readState({runId:id});
 await db().prepare("UPDATE fundamental_snapshots SET evaluation='{}' WHERE run_id=?").bind(id).run();
 let progress=await advanceRunEvaluationsBatch(id,80);while(!progress.done&&progress.phase!=='publish')progress=await advanceRunEvaluationsBatch(id,80);
 assert.equal(progress.phase,'publish');
 const originalPrepare=runtimeEnv.DB.prepare;let mutated=false;
 runtimeEnv.DB.prepare=sql=>{
  if(!mutated&&sql.startsWith('INSERT INTO opportunity_rankings')){mutated=true;sqlite.prepare('UPDATE fundamental_snapshots SET payload=? WHERE run_id=?').run(JSON.stringify({...base,symbol:'RACE',cik:990,price:20}),id);}
  return originalPrepare(sql);
 };
 try{invalidateStateCache();progress=await advanceRunEvaluationsBatch(id,80);}finally{runtimeEnv.DB.prepare=originalPrepare;}
 assert(mutated);assert.equal(progress.phase,'restart');assert.equal((await db().prepare('SELECT COUNT(*) AS n FROM opportunity_rankings WHERE run_id=?').bind(id).first()).n,1,'the failed final CAS keeps the prior rank rows intact');
 await finishEvaluation(id);
 invalidateStateCache();const repaired=await readState({runId:id});assert.notEqual(repaired.storedEvaluations[0].opportunity.snapshotHash,before.storedEvaluations[0].opportunity.snapshotHash);assert.equal(repaired.rankPositions[0],1);
 await db().prepare('DELETE FROM fundamental_snapshots WHERE run_id=?').bind(id).run();await db().prepare('DELETE FROM strategy_runs WHERE id=?').bind(id).run();invalidateStateCache();
});

test('production scheduler requires native capacity and never queries prohibited D1 PRAGMAs',async()=>{
 assert.throws(()=>db().prepare('PRAGMA freelist_count'),/not authorized/);
 const missing=await worker.fetch(new Request('https://radar.test/__radar-scheduled',{method:'POST',headers:{'X-Radar-Background':'capacity-secret'}}),{BACKGROUND_SCAN_SECRET:'capacity-secret',RAILWAY_VOLUME_MOUNT_PATH:'/app/data'},{waitUntil:()=>{}});assert.equal(missing.status,503);
 const malformed=await worker.fetch(new Request('https://radar.test/__radar-scheduled',{method:'POST',headers:{'X-Radar-Background':'capacity-secret','X-Radar-Reusable-Bytes':'-1','X-Radar-Filesystem-Free-Bytes':'Infinity'}}),{BACKGROUND_SCAN_SECRET:'capacity-secret',RAILWAY_VOLUME_MOUNT_PATH:'/app/data'},{waitUntil:()=>{}});assert.equal(malformed.status,503);
});

test('low physical storage pauses the scheduler before archive maintenance writes',async()=>{
 const originalPrepare=runtimeEnv.DB.prepare;let archiveQueries=0;
 runtimeEnv.DB.prepare=sql=>{if(String(sql).includes('snapshot_archives'))archiveQueries++;return originalPrepare(sql)};
 try{
  const result=await scheduledScanTick(Date.now(),{reusableBytes:2*1024**3,filesystemFreeBytes:128*1024**2});
  assert.equal(result.pausedForCapacity,true);assert.equal(archiveQueries,0);
 }finally{runtimeEnv.DB.prepare=originalPrepare;}
});


test('directory publication preserves dated issuer facts, retains missing CIKs and resumes an immutable full release',async()=>{
 const priorId='directory-prior',runId='directory-next',date=new Date(Date.now()-3600000).toISOString();
 await db().prepare("UPDATE strategy_runs SET created_at='2000-01-01',updated_at='2000-01-01'").run();invalidateStateCache();
 const old={...base,symbol:'KEEP-DATED',cik:777,securityType:'common',price:10,marketCap:100e6,provenance:{...base.provenance,price:{...base.provenance.price,source:'Nasdaq screener live',url:undefined},marketCap:{...base.provenance.marketCap,source:'Nasdaq screener live',url:undefined}}};
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,stage,strategy_hash) VALUES(?,?,?,'complete','Directory fixture · full',3,13,?)").bind(priorId,new Date(Date.now()-10800000).toISOString(),date,currentHash()).run();await insertSnapshot(priorId,old).run();await insertSnapshot(priorId,{...old,symbol:'CHANGED-ISSUER',cik:888,revenue:123}).run();await insertSnapshot(priorId,{...old,symbol:'NEW-NO-CIK',cik:undefined,securityType:'unknown',revenue:123}).run();
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,universe_total,stage,strategy_hash) VALUES(?,?,?,'running','Bulk Quotes/SEC Frames · full',3,3,1,?)").bind(runId,date,date,currentHash()).run();
 const olderFinished='directory-older-finished';await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,stage,strategy_hash) VALUES(?,?,?,'partial','Directory ratings · full',1,13,?)").bind(olderFinished,new Date(Date.now()-7200000).toISOString(),new Date(Date.now()-5400000).toISOString(),currentHash()).run();await insertSnapshot(olderFinished,{...old,revenue:123}).run();
 for(const repairId of [priorId,olderFinished]){let repair=await advanceRunEvaluationsBatch(repairId,80),ticks=0;while(!repair.done&&ticks++<20)repair=await advanceRunEvaluationsBatch(repairId,80);assert.equal(repair.done,true);}
 const directory=[{ticker:old.symbol,name:'same issuer',cik:777,securityType:'common',exchange:'NYSE',price:10,marketCap:100e6,priceSource:'Nasdaq screener live',priceAvailableAt:old.provenance.price.availableAt,marketCapSource:'Nasdaq screener live',marketCapAvailableAt:old.provenance.marketCap.availableAt},{ticker:'NEW-NO-CIK',name:'missing CIK',securityType:'unknown'},{ticker:'CHANGED-ISSUER',name:'another issuer',cik:999,securityType:'common'}];
 await db().prepare("INSERT INTO raw_cache(key,source,retrieved_at,payload) VALUES(?,?,?,?)").bind(`universe:${runId}:quotes:0`,'fixture',date,JSON.stringify(directory)).run();
 const first=await publishDirectoryRatings({id:runId,strategy_hash:currentHash(),universe_total:3},1000,1);assert.equal(first.offset,1);assert.equal(first.done,false);
 assert.equal((await readState({limit:1})).dataRunId,priorId,'unfinished publication cannot replace the published release');
 const saved=JSON.parse((await db().prepare('SELECT payload FROM fundamental_snapshots WHERE run_id=? AND symbol=?').bind(first.id,old.symbol).first()).payload);
 assert.equal(saved.provenance.price.url,'https://api.nasdaq.com/api/screener/stocks?tableonly=true&limit=10000&download=true');assert.equal(saved.provenance.marketCap.url,saved.provenance.price.url);assert.equal(saved.provenance.price.availableAt,old.provenance.price.availableAt,'repairing a source URL must not invent a newer quote date');
 assert.equal(saved.revenue,old.revenue);assert.deepEqual(saved.provenance.revenue,old.provenance.revenue);assert.notEqual(saved.asOf,old.asOf,'rating cut advances while factual dates remain unchanged');
 let finished=await publishDirectoryRatings({id:runId,strategy_hash:currentHash(),universe_total:3},1000,2),publicationTicks=0;while(!finished.done&&publicationTicks++<20)finished=await publishDirectoryRatings({id:runId,strategy_hash:currentHash(),universe_total:3},1000,2);assert.equal(finished.done,true);
 const state=await readState({runId:first.id,limit:10});assert.equal(state.summary.total,3);assert.equal(state.summary.opportunityRanked,3);assert.deepEqual(new Set(state.snapshots.map(row=>row.symbol)),new Set(directory.map(row=>row.ticker)));
 for(const stored of state.storedEvaluations){assert.equal(stored.opportunity.factors.length,8);assert.ok(Number.isFinite(stored.opportunity.score));}
 for(const symbol of ['CHANGED-ISSUER','NEW-NO-CIK']){const snapshot=JSON.parse((await db().prepare('SELECT payload FROM fundamental_snapshots WHERE run_id=? AND symbol=?').bind(first.id,symbol).first()).payload);assert.equal(snapshot.revenue,undefined,'unmatched or missing CIK must not inherit issuer financials');}
 const pin='runId='+encodeURIComponent(first.id)+'&release='+encodeURIComponent(state.release.token);
 const response=await GET(new Request('https://radar.test/api/radar?'+pin+'&limit=2'));assert.equal(response.status,200);const page=await response.json();assert.equal(page.release.token,state.release.token);assert.equal(page.snapshots.length,2);
 const nextResponse=await GET(new Request('https://radar.test/api/radar?'+pin+'&offset=2'));assert.equal(nextResponse.status,200);const next=await nextResponse.json();assert.equal(next.snapshots.length,1);assert.equal(next.rankPositions[0],3);
 const companyResponse=await companyGET(new Request('https://radar.test/api/company?'+pin+'&symbol='+encodeURIComponent(page.snapshots[0].symbol)));assert.equal(companyResponse.status,200);assert.deepEqual((await companyResponse.json()).evaluation,page.storedEvaluations[0].opportunity);
 const reportResponse=await reportGET(new Request('https://radar.test/api/scan-report?'+pin));assert.equal(reportResponse.status,200);assert.equal((await reportResponse.json()).rows.length,3);
 const exportResponse=await exportGET(new Request('https://radar.test/api/export?'+pin));assert.equal(exportResponse.status,200);assert.equal((await exportResponse.json()).results.length,3);
 const status=await(await GET(new Request('https://radar.test/api/radar?status=1'))).json();assert.equal(status.run.id,state.run.id);assert.notEqual(status.run.id,first.id,'status polling preserves ongoing acquisition and loaded pages');
 const revision=state.release.revision;await publishDirectoryRatings({id:runId,strategy_hash:currentHash(),universe_total:3});assert.equal((await readState({runId:first.id})).release.revision,revision,'completed directory publication never mutates under acquisition ticks');
});


test('legacy quote checkpoints convert without dropping listings and long source URLs fit actual D1 bounds',async()=>{
 const id='long-quote-directory',now=new Date().toISOString(),companies=Array.from({length:1000},(_,index)=>({ticker:'LONG'+index,name:'TEST ONLY',cik:index+1,securityType:'common'}));
 const sourceUrl='https://query1.finance.yahoo.com/v7/finance/quote?symbols='+Array.from({length:250},(_,index)=>'SYMBOL'+String(index).padStart(12,'0')).join('%2C');
 assert.throws(()=>db().prepare('SELECT ?').bind('x'.repeat(2_000_001)),/SQLITE_TOOBIG/);
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,universe_total,universe,stage,strategy_hash) VALUES(?,?,?,'running','Bulk Quotes/SEC Frames · full',1000,1000,'paged-v1',1,?)").bind(id,now,now,currentHash()).run();
 await db().prepare('INSERT INTO raw_cache(key,source,retrieved_at,payload) VALUES(?,?,?,?)').bind(`universe:${id}:quotes:0`,'test',now,JSON.stringify(companies)).run();
 setBulkQuoteTransform(rows=>rows.map(row=>({...row,price:10,priceUrl:sourceUrl,priceAvailableAt:now,marketCap:100e6,marketCapUrl:sourceUrl,marketCapAvailableAt:now})));
 try{
  const migrated=await processScanBatch(id);assert.equal((await db().prepare('SELECT universe FROM strategy_runs WHERE id=?').bind(id).first()).universe,'paged-v2');assert.equal(migrated.run.offset,0);
  let ratingProgress;for(let offset=0;offset<1000;offset+=80)ratingProgress=await publishDirectoryRatings(migrated.run,100);let ratingTicks=0;while(!ratingProgress.done&&ratingTicks++<100)ratingProgress=await publishDirectoryRatings(migrated.run,100);assert.equal(ratingProgress.done,true);
  for(let page=0;page<10;page++){const result=await processScanBatch(id);assert.equal(result.run.offset,page===9?0:(page+1)*100);assert.equal(result.run.stage,page===9?4:1);}
  const pages=(await db().prepare('SELECT payload FROM raw_cache WHERE key LIKE ? ORDER BY key').bind(`universe:${id}:quotes:%`).all()).results;
  assert.equal(pages.length,10);const records=pages.flatMap(row=>{assert.ok(Buffer.byteLength(row.payload)<2_000_000);return JSON.parse(row.payload);});assert.equal(records.length,1000);assert.equal(new Set(records.map(row=>row.ticker)).size,1000);assert.ok(records.every(row=>row.priceUrl===sourceUrl&&row.marketCapUrl===sourceUrl));
 }finally{setBulkQuoteTransform(null);}
});


test('finished enrichment supersedes its directory publication despite an earlier scan start',async()=>{
 const root='finish-after-directory',baseline=root+':ratings',cut='9999-12-31T23:59:59.999Z';
 await db().prepare("UPDATE strategy_runs SET updated_at='2000-01-01'").run();invalidateStateCache();
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,stage,strategy_hash) VALUES(?,'2001-01-01',?,'partial','Directory ratings · full',1,13,?)").bind(baseline,'9999-12-30',currentHash()).run();await insertSnapshot(baseline,{...base,symbol:'NEW-DIRECTORY'}).run();
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,stage,strategy_hash) VALUES(?,'2000-01-01',?,'complete','Bulk Quotes/SEC Frames · full',1,13,?)").bind(root,cut,currentHash()).run();await insertSnapshot(root,{...base,symbol:'ENRICHED-LATER'}).run();await finishEvaluation(root);
 const current=await readState({limit:10});assert.equal(current.dataRunId,root);assert.equal(current.snapshots[0].symbol,'ENRICHED-LATER');const profile=await(await companyGET(new Request('https://radar.test/api/company?symbol=ENRICHED-LATER'))).json();assert.equal(profile.ranking.runId,root);assert.deepEqual(profile.evaluation,current.storedEvaluations[0].opportunity);
});


test('compatible pricing migration preserves active acquisition progress without accepting unknown strategies',async()=>{
 const id='compatible-acquisition',now=new Date().toISOString();
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,stage,offset,strategy_hash,retry_queue) VALUES(?,?,?,'running','Bulk Quotes/SEC Frames + Opportunity SEC v13 · full',7093,5,2256,'UNIFIED_OPPORTUNITY:ba63f113',?)").bind(id,now,now,JSON.stringify([{attempt:1}])).run();
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,strategy_hash) VALUES('incompatible-acquisition',?,?,'running','Bulk Quotes/SEC Frames + Opportunity SEC v13 · full','unknown-rubric')").bind(now,now).run();
 await migrateCompatibleAcquisitionRuns();const run=await db().prepare('SELECT * FROM strategy_runs WHERE id=?').bind(id).first();assert.equal(run.strategy_hash,currentHash());assert.equal(run.status,'running');assert.equal(run.stage,5);assert.equal(run.offset,2256);assert.equal(run.updated_at,now);assert.equal(run.retry_queue,'[{"attempt":1}]');
 assert.equal((await db().prepare("SELECT strategy_hash FROM strategy_runs WHERE id='incompatible-acquisition'").first()).strategy_hash,'unknown-rubric');
});


test('directory cache survives reload with original dates and rejects damaged bytes',async()=>{
 const {saveCompleteDirectory,readCompleteDirectory,completeDirectoryFiles}=await import('../../.test-build/directory-cache.mjs');
 const value={retrievedAt:'2026-10-06T01:00:00Z',rows:[{ticker:'CACHE',name:'Synthetic only',cik:0,exchange:'Texas Stock Exchange',securityType:'common',securityName:'Common Stock',directoryUrl:'https://www.nasdaqtrader.com/dynamic/SymDir/otherlisted.txt'}]};
 await saveCompleteDirectory(value);const {readCompleteDirectory:reloaded}=await import('../../.test-build/directory-cache.mjs?reload');assert.deepEqual(await reloaded(),value);
 assert.equal(completeDirectoryFiles('Symbol|Security Name|\nAAA|Common Stock\nFile Creation Time: 10062026|','ACT Symbol|Security Name|\nBBB|Common Stock\nFile Creation Time: 10062026|'),true);
 assert.equal(completeDirectoryFiles('Symbol|Security Name|\nAAA|Common Stock',''),false);
 await db().prepare("UPDATE listing_directory_cache SET content_hash='damaged'").run();assert.equal(await readCompleteDirectory(),null);
});

test('active inventory repair appends listings without losing provider cursor, retries or quotes',async()=>{
 const {reconcileAcquisitionDirectory}=await import('../../.test-build/directory-reconcile.mjs');
 const id='complete-membership-repair',now=new Date().toISOString(),old=[{ticker:'KEEP',name:'Synthetic common',cik:1,exchange:'NYSE',securityType:'common',price:3,priceAvailableAt:'2026-10-01T00:00:00Z'},{ticker:'ABSENT',name:'Synthetic absent',cik:2,exchange:'Nasdaq',securityType:'common'}];
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,universe_total,stage,offset,universe,strategy_hash,retry_queue) VALUES(?,?,?,'running','Bulk Quotes/SEC Frames + Opportunity SEC v13 · full',2,2,5,1,'paged-v2',?,'[{\"attempt\":2}]')").bind(id,now,now,currentHash()).run();
 for(const kind of ['quotes','candidates'])await db().prepare('INSERT INTO raw_cache(key,source,retrieved_at,payload) VALUES(?,?,?,?)').bind(`universe:${id}:${kind}:0`,'fixture',now,JSON.stringify(old)).run();
 await db().prepare('INSERT INTO bulk_fundamentals(run_id,cik,payload) VALUES(?,?,?)').bind(id,1,'{"revenue":123}').run();
 setUniverse([{...old[0],exchange:'Texas Stock Exchange',price:9,directoryAvailableAt:now,listingStatus:'current'},{ticker:'ADDED',name:'Synthetic preferred',cik:0,exchange:'NYSE',securityType:'preferred',listingStatus:'current'}]);
 try{
  const original=await db().prepare('SELECT * FROM strategy_runs WHERE id=?').bind(id).first();assert.equal(await reconcileAcquisitionDirectory(original),true);
  const run=await db().prepare('SELECT * FROM strategy_runs WHERE id=?').bind(id).first();assert.equal(run.total,3);assert.equal(run.stage,5);assert.equal(run.offset,1);assert.equal(run.directory_version,1);assert.equal(run.retry_queue,original.retry_queue);
  const quote=JSON.parse((await db().prepare('SELECT payload FROM raw_cache WHERE key=?').bind(`universe:${id}:quotes:0`).first()).payload);assert.deepEqual(quote.map(row=>row.ticker),['KEEP','ABSENT','ADDED']);assert.equal(quote[0].price,3);assert.equal(quote[0].priceAvailableAt,old[0].priceAvailableAt);assert.equal(quote[0].exchange,'Texas Stock Exchange');assert.equal(quote[1].listingStatus,'not-confirmed-current');
  assert.equal((await db().prepare('SELECT payload FROM bulk_fundamentals WHERE run_id=? AND cik=1').bind(id).first()).payload,'{"revenue":123}');assert.equal(await reconcileAcquisitionDirectory(run),false);
  let published=await publishDirectoryRatings(run,100,80),ticks=0;while(!published.done&&ticks++<20)published=await publishDirectoryRatings(run,100,80);assert.equal(published.done,true);const ranked=await readState({runId:id+':ratings-v6',limit:10});assert.equal(ranked.summary.total,3);assert.equal(ranked.summary.opportunityRanked,3);assert.equal(ranked.storedEvaluations.find((_,index)=>ranked.snapshots[index].symbol==='ABSENT').opportunity.score,0);
 }finally{setUniverse([]);}
});


test('history-phase inventory repair preserves its cursor and seeds appended numeric evaluations',async()=>{
 const {reconcileAcquisitionDirectory}=await import('../../.test-build/directory-reconcile.mjs');const id='history-membership-repair',now=new Date().toISOString(),company={ticker:'HISTORY-KEEP',name:'Synthetic only',cik:1,exchange:'NYSE',securityType:'common'};
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,universe_total,stage,offset,universe,strategy_hash,retry_queue) VALUES(?,?,?,'running','Bulk Quotes/SEC Frames + Opportunity SEC v13 · full',1,1,10,1,'paged-v2',?,'[]')").bind(id,now,now,currentHash()).run();
 await db().prepare('INSERT INTO raw_cache(key,source,retrieved_at,payload) VALUES(?,?,?,?)').bind(`universe:${id}:quotes:0`,'fixture',now,JSON.stringify([company])).run();await insertSnapshot(id,{...base,symbol:company.ticker,cik:1}).run();
 setUniverse([{...company,listingStatus:'current'},{ticker:'HISTORY-NEW',name:'Synthetic new',cik:0,exchange:'NYSE',securityType:'preferred',listingStatus:'current'}]);
 try{const run=await db().prepare('SELECT * FROM strategy_runs WHERE id=?').bind(id).first();assert.equal(await reconcileAcquisitionDirectory(run),true);const updated=await db().prepare('SELECT * FROM strategy_runs WHERE id=?').bind(id).first();assert.equal(updated.stage,10);assert.equal(updated.offset,1);assert.equal(updated.total,2);assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM fundamental_snapshots WHERE run_id=?').get(id).n,2);const newRow=JSON.parse(sqlite.prepare('SELECT evaluation FROM fundamental_snapshots WHERE run_id=? AND symbol=?').get(id,'HISTORY-NEW').evaluation).opportunity;assert.equal(newRow.factors.length,8);assert.equal(typeof newRow.score,'number');}
 finally{setUniverse([]);}
});

test('recoverable failed acquisitions retain source checkpoints during historical maintenance',async()=>{
 const {maintainHistoricalStorage}=await import('../../.test-build/snapshot-archive.mjs'),id=crypto.randomUUID(),now=new Date().toISOString();
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,stage,strategy_hash) VALUES(?,?,?,'failed','Bulk Quotes/SEC Frames + Opportunity SEC v14 · full',1,9,?)").bind(id,now,now,currentHash()).run();
 await db().prepare('INSERT INTO raw_cache(key,source,retrieved_at,payload) VALUES(?,?,?,?)').bind(`universe:${id}:quotes:0`,'fixture',now,'[]').run();await db().prepare('INSERT INTO bulk_fundamentals(run_id,cik,payload) VALUES(?,?,?)').bind(id,1,'{"revenue":123}').run();await insertSnapshot(id,{...base,symbol:'RECOVERABLE'}).run();
 await maintainHistoricalStorage(10);
 assert.equal((await db().prepare('SELECT payload FROM raw_cache WHERE key=?').bind(`universe:${id}:quotes:0`).first()).payload,'[]');assert.equal((await db().prepare('SELECT payload FROM bulk_fundamentals WHERE run_id=?').bind(id).first()).payload,'{"revenue":123}');assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM snapshot_archives WHERE id=?').get(id+':RECOVERABLE').n,0);
});

test('a stale rank revision does not abort the scheduled scan tick',async()=>{
 const runId='stale-rank-projection-scheduler',now=new Date().toISOString();
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,stage,strategy_hash) VALUES(?,?,?,'complete','Bulk Quotes/SEC Frames · full',0,13,?)").bind(runId,now,now,currentHash()).run();
 await db().prepare('INSERT INTO opportunity_rank_versions(run_id,revision,rubric_hash) VALUES(?,1,?)').bind(runId,opportunitySpecHash()).run();
 await db().prepare('INSERT INTO opportunity_rating_versions(run_id,revision) VALUES(?,2)').bind(runId).run();
 try{const tick=await scheduledScanTick(Date.now(),{reusableBytes:1024**3,filesystemFreeBytes:1024**3});assert.equal(tick.error,undefined,'a stale projection must not throw before scheduler can handle other current work');}
 finally{await db().prepare('DELETE FROM opportunity_rank_versions WHERE run_id=?').bind(runId).run();await db().prepare('DELETE FROM opportunity_rating_versions WHERE run_id=?').bind(runId).run();await db().prepare('DELETE FROM strategy_runs WHERE id=?').bind(runId).run();}
});

test('historical maintenance archives issuers in bounded multi-row transactions',async()=>{
 const {maintainHistoricalStorage}=await import('../../.test-build/snapshot-archive.mjs'),id='0000-archive-batch-fixture',now=new Date().toISOString();
 await db().prepare("INSERT OR REPLACE INTO strategy_runs(id,created_at,updated_at,status,source,total,stage,strategy_hash) VALUES(?,?,?,'complete','archive batch fixture',12,13,?)").bind(id,now,now,currentHash()).run();
 for(let index=0;index<12;index++)await insertSnapshot(id,{...base,symbol:`ARCHIVE-BATCH-${String(index).padStart(2,'0')}`}).run();
 const original=runtimeEnv.DB.batch.bind(runtimeEnv.DB),sizes=[];runtimeEnv.DB.batch=statements=>{sizes.push(statements.length);return original(statements);};
 try{await maintainHistoricalStorage(12);}finally{runtimeEnv.DB.batch=original;}
 assert(sizes.includes(40),'first archive group should batch ten payload/evaluation pairs with two revision-guard statements each');assert(sizes.includes(8),'final archive group should batch the remaining two pairs');
 assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM snapshot_archives WHERE id LIKE ?').get(`${id}:%`).n,12);
});

test('orphaned evaluation staging cleanup removes thousands of bounded rows per maintenance tick',async()=>{
 const {maintainHistoricalStorage}=await import('../../.test-build/snapshot-archive.mjs'),runId='orphan-evaluation-staging',generation='old-generation',count=2001;
 for(let start=0;start<count;start+=100){const writes=[];for(let index=start;index<Math.min(count,start+100);index++)writes.push(db().prepare('INSERT INTO opportunity_peer_candidates(run_id,generation,symbol,cik,payload) VALUES(?,?,?,?,?)').bind(runId,generation,`ORPHAN-${String(index).padStart(5,'0')}`,index+1,'{}'));await db().batch(writes);}
 await db().prepare("INSERT INTO opportunity_evaluation_jobs(run_id,generation,input_revision,expected_revision,rubric_hash,phase) VALUES(?,?,0,0,'invalid-rubric','failed')").bind(runId,generation).run();
 // Industry rows of the failed job are orphans too; a complete job keeps its distributions.
 await db().prepare("INSERT INTO opportunity_industry_issuers(run_id,generation,cik,partition,payload) VALUES(?,?,1,'operating:2:35','{}')").bind(runId,generation).run();
 await db().prepare("INSERT INTO opportunity_industry_distributions(run_id,generation,key,payload) VALUES(?,?,'operating:2:35','{}')").bind(runId,generation).run();
 await db().prepare("INSERT INTO opportunity_evaluation_jobs(run_id,generation,input_revision,expected_revision,rubric_hash,phase) VALUES(?,?,0,0,'x','complete')").bind(runId+'-done','current').run();
 await db().prepare("INSERT INTO opportunity_industry_distributions(run_id,generation,key,payload) VALUES(?,?,'operating:2:35','{}')").bind(runId+'-done','current').run();
 const seeded=Number((await db().prepare('SELECT COUNT(*) AS n FROM opportunity_peer_candidates WHERE run_id=?').bind(runId).first()).n),before=Number((await db().prepare('SELECT COUNT(*) AS n FROM opportunity_peer_candidates').first()).n),result=await maintainHistoricalStorage(25),after=Number((await db().prepare('SELECT COUNT(*) AS n FROM opportunity_peer_candidates').first()).n);
 assert.equal(seeded,2001);assert.equal(before-after,2000);assert(result.peerRowsPruned>=2000,'cleanup drains a multi-thousand bounded slice instead of ten rows per table');assert.equal(result.more,true);
 const industry=sql=>Number(sqlite.prepare(sql).get().n);
 assert.equal(industry(`SELECT COUNT(*) n FROM opportunity_industry_issuers WHERE run_id='${runId}'`),0);assert.equal(industry(`SELECT COUNT(*) n FROM opportunity_industry_distributions WHERE run_id='${runId}'`),0);
 assert.equal(industry(`SELECT COUNT(*) n FROM opportunity_industry_distributions WHERE run_id='${runId}-done'`),1,'the published generation keeps its distributions');
 for(const id of [runId,runId+'-done'])for(const table of ['opportunity_peer_candidates','opportunity_evaluation_jobs','opportunity_industry_distributions'])await db().prepare(`DELETE FROM ${table} WHERE run_id=?`).bind(id).run();
});

test('historical maintenance checkpoints archive keys and bounds terminal cache cleanup',async()=>{
 const {maintainHistoricalStorage}=await import('../../.test-build/snapshot-archive.mjs'),id='zzzz-archive-cursor-fixture',now=new Date(Date.now()+1000).toISOString();
 await db().prepare("INSERT OR REPLACE INTO strategy_runs(id,created_at,updated_at,status,source,total,stage,strategy_hash) VALUES(?,?,?,'complete','archive cursor fixture',12,13,?)").bind(id,now,now,currentHash()).run();
 for(let index=0;index<12;index++)await insertSnapshot(id,{...base,symbol:`CURSOR-${String(index).padStart(2,'0')}`}).run();
 const cleanupRun='00000000-0000-4000-8000-000000000123';
 await db().prepare("INSERT OR REPLACE INTO strategy_runs(id,created_at,updated_at,status,source,total,stage,strategy_hash) VALUES(?,?,?,'complete','bounded cleanup fixture',12,13,?)").bind(cleanupRun,now,now,currentHash()).run();
 for(let index=0;index<12;index++){
  await db().prepare('INSERT OR REPLACE INTO bulk_fundamentals(run_id,cik,payload) VALUES(?,?,?)').bind(cleanupRun,1000+index,'{}').run();
  await db().prepare('INSERT OR REPLACE INTO company_facts_outcomes(run_id,cik,state,attempt,last_error,updated_at) VALUES(?,?,?,0,NULL,?)').bind(cleanupRun,1000+index,'complete',now).run();
  await db().prepare('INSERT OR REPLACE INTO raw_cache(key,source,retrieved_at,payload) VALUES(?,?,?,?)').bind(`universe:${cleanupRun}:${String(index).padStart(2,'0')}`,'test',now,'synthetic').run();
 }
 const firstResult=await maintainHistoricalStorage(5),first=JSON.parse((await db().prepare("SELECT payload FROM raw_cache WHERE key='maintenance:archive-candidate-v1'").first()).payload),firstCleanup=JSON.parse((await db().prepare("SELECT payload FROM raw_cache WHERE key='maintenance:terminal-cache-cleanup-v2'").first()).payload);
 const secondResult=await maintainHistoricalStorage(5),second=JSON.parse((await db().prepare("SELECT payload FROM raw_cache WHERE key='maintenance:archive-candidate-v1'").first()).payload),secondCleanup=JSON.parse((await db().prepare("SELECT payload FROM raw_cache WHERE key='maintenance:terminal-cache-cleanup-v2'").first()).payload);
 assert.equal(first.fingerprint,second.fingerprint);assert.notEqual(second.cursor,first.cursor,'archive cursor resumes after the prior id');
 assert(firstResult.cleaned<=15&&secondResult.cleaned<=15,'one maintenance call deletes at most the configured number from each cache');
 assert.notEqual(secondCleanup.tables.bulk.cik,firstCleanup.tables.bulk.cik,'fundamental cleanup cursor advances across calls');assert.notEqual(secondCleanup.tables.outcomes.cik,firstCleanup.tables.outcomes.cik,'outcome cleanup cursor advances across calls');assert.notEqual(secondCleanup.tables.universe.key,firstCleanup.tables.universe.key,'universe-cache cleanup cursor advances across calls');
 const lateId='0000-late-terminal-fixture',lateAt=new Date(Date.now()+2000).toISOString();
 await db().prepare("INSERT OR REPLACE INTO strategy_runs(id,created_at,updated_at,status,source,total,stage,strategy_hash) VALUES(?,?,?,'complete','late terminal cursor fixture',2,13,?)").bind(lateId,lateAt,lateAt,currentHash()).run();
 for(let index=0;index<2;index++)await insertSnapshot(lateId,{...base,symbol:`LATE-${String(index).padStart(2,'0')}`}).run();
 await maintainHistoricalStorage(100);
 assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM snapshot_archives WHERE id LIKE ?').get(`${lateId}:%`).n,2,'a new terminal run invalidates the UUID keyset, including rows before its prior cursor');
 const invalidLimit=await maintainHistoricalStorage(-1);assert(invalidLimit.archived<=1&&invalidLimit.cleaned<=3,'negative limits cannot turn bounded cleanup into unbounded work');
});

test('historical maintenance prunes diagnostic logs in bounded batches after retention',async()=>{
 const {maintainHistoricalStorage}=await import('../../.test-build/snapshot-archive.mjs'),runId='diagnostic-retention-fixture',createdAt='2020-01-01T00:00:00.000Z';
 const plan=sqlite.prepare("EXPLAIN QUERY PLAN SELECT rowid FROM diag WHERE created_at<? ORDER BY created_at,rowid LIMIT ?").all('2026-01-01T00:00:00.000Z',10).map(row=>String(row.detail)).join(' ');assert.match(plan,/idx_diag_created_at/);
 for(let index=0;index<15;index++)await db().prepare('INSERT INTO diag(id,run_id,stage,created_at,message) VALUES(?,?,?,?,?)').bind(`diagnostic-retention-${String(index).padStart(2,'0')}`,runId,'test',createdAt,`old test message ${index}`).run();
 const first=await maintainHistoricalStorage(100);assert.equal(first.diagnosticsPruned,10);assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM diag WHERE run_id=?').get(runId).n,5);
 const second=await maintainHistoricalStorage(100);assert.equal(second.diagnosticsPruned,5);assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM diag WHERE run_id=?').get(runId).n,0);
});

test('verified inventory recovery resumes failed initialization without a new scan or retry delay',async()=>{
 const {saveCompleteDirectory}=await import('../../.test-build/directory-cache.mjs'),id='directory-outage-recovered',now=new Date().toISOString(),company={ticker:'RECOVERY-LISTED',name:'Synthetic only',cik:0,exchange:'Nasdaq',securityType:'common',securityName:'Common Stock',directoryUrl:'https://www.nasdaqtrader.com/dynamic/SymDir/nasdaqlisted.txt'};
 await saveCompleteDirectory({retrievedAt:now,rows:[company]});
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,stage,strategy_hash,error) VALUES(?,?,?,'failed','Bulk Quotes/SEC Frames + Opportunity SEC v14 · full',0,?,'Complete official listing inventory unavailable: injected outage')").bind(id,now,now,currentHash()).run();
 setUniverse([company]);
 try{const result=await scheduledScanTick(Date.now(),{reusableBytes:1024**3,filesystemFreeBytes:1024**3});assert.equal(result.run.id,id);assert.equal(result.run.status,'running');assert.equal(result.run.stage,1);assert.equal(result.run.total,1);assert.equal(result.run.retryPending,0);}finally{setUniverse([]);}
});


test('snapshot import preserves legitimate ten-digit SEC peer identifiers and rejects invalid identifiers',()=>{
 const value={...base,peerContext:{version:'sec-sic-size-period-v1',asOf:base.asOf,method:'Synthetic comparable SEC issuer only',grade:null,peers:[{symbol:'SYN-PEER',cik:1700000,sic:2834,end:'2025-12-31',revenue:100,grossMargin:.3,sources:[]}],gaps:[]}};
 const parsed=importSchema.parse([value]);assert.equal(parsed[0].peerContext.peers[0].cik,1700000);
 for(const cik of [0,1.5,10_000_000_000])assert.equal(importSchema.safeParse([{...value,peerContext:{...value.peerContext,peers:[{...value.peerContext.peers[0],cik}]}}]).success,false);
});

test('evaluation repair resumes bounded phases, keeps the prior rank release, and publishes deterministic ranks once',async()=>{
 const id='resumable-evaluation-repair',now='2026-10-01T00:00:00.000Z',symbols=Array.from({length:21},(_,index)=>`REPAIR-${String(index).padStart(2,'0')}`);
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,processed,stage,strategy_hash) VALUES(?,?,?,'complete','Repair fixture · full',21,21,13,?)").bind(id,now,now,currentHash()).run();
 for(const symbol of symbols)await insertSnapshot(id,{...base,symbol,cik:undefined}).run();
 const revision=Number((await db().prepare('SELECT revision FROM opportunity_rating_versions WHERE run_id=?').bind(id).first()).revision);
 await db().prepare('INSERT INTO opportunity_rankings(run_id,symbol,score,evaluation_hash,rank_position,rubric_hash) SELECT ?,symbol,999,\'prior\',ROW_NUMBER() OVER(ORDER BY symbol),? FROM fundamental_snapshots WHERE run_id=?').bind(id,opportunitySpecHash(),id).run();
 await db().prepare('INSERT INTO opportunity_rank_versions(run_id,revision,rubric_hash) VALUES(?,?,?)').bind(id,revision,opportunitySpecHash()).run();
 await db().prepare("UPDATE fundamental_snapshots SET evaluation='{}' WHERE run_id=?").bind(id).run();invalidateStateCache();
 const priorVersion=await db().prepare('SELECT revision,rubric_hash FROM opportunity_rank_versions WHERE run_id=?').bind(id).first();
 await assert.rejects(readState({runId:id,limit:1}),error=>error.status===409&&error.code==='evaluation_pending','ordinary reads return a stable retryable pending result without advancing repair');
 assert.equal(await db().prepare('SELECT run_id FROM opportunity_evaluation_jobs WHERE run_id=?').bind(id).first(),null,'the reader does not create a repair job');
 let result=await advanceRunEvaluationsBatch(id,8);assert.equal(result.done,false);assert.equal(result.phase,'peers');
 assert.equal((await db().prepare('SELECT COUNT(*) AS n FROM opportunity_rankings WHERE run_id=? AND score=999').bind(id).first()).n,21,'the previous immutable rank rows stay in place during repair');
 assert.deepEqual(await db().prepare('SELECT revision,rubric_hash FROM opportunity_rank_versions WHERE run_id=?').bind(id).first(),priorVersion);
 await db().prepare('UPDATE opportunity_evaluation_jobs SET lease_until=? WHERE run_id=?').bind(Date.now()+60000,id).run();
 const busy=await advanceRunEvaluationsBatch(id,8);assert.equal(busy.busy,true,'a live lease prevents a concurrent worker from advancing the cursor');
 await db().prepare('UPDATE opportunity_evaluation_jobs SET lease_until=0 WHERE run_id=?').bind(id).run();
 const oldGeneration=(await db().prepare('SELECT generation FROM opportunity_evaluation_jobs WHERE run_id=?').bind(id).first()).generation;
 const firstSnapshot=JSON.parse((await db().prepare('SELECT payload FROM fundamental_snapshots WHERE run_id=? ORDER BY symbol LIMIT 1').bind(id).first()).payload);firstSnapshot.price=firstSnapshot.price===null?1:firstSnapshot.price+1;
 await db().prepare('UPDATE fundamental_snapshots SET payload=? WHERE run_id=? AND symbol=?').bind(JSON.stringify(firstSnapshot),id,symbols[0]).run();
 result=await advanceRunEvaluationsBatch(id,8);assert.notEqual((await db().prepare('SELECT generation FROM opportunity_evaluation_jobs WHERE run_id=?').bind(id).first()).generation,oldGeneration,'a source revision change restarts staged peer/count/evaluation work');
 // Changed (industry distributions): the gross-margin json_each peer lookup
 // is gone; the bind limit is now checked on every statement of the repair.
 let maxBinds=0,ticks=0;const originalPrepare=runtimeEnv.DB.prepare;
 runtimeEnv.DB.prepare=sql=>{const statement=originalPrepare(sql);const bind=statement.bind.bind(statement);statement.bind=(...values)=>{maxBinds=Math.max(maxBinds,values.length);return bind(...values);};return statement;};
 try{while(!result.done&&ticks++<40){result=await advanceRunEvaluationsBatch(id,8);assert.notEqual(result.phase,'restart');}}finally{runtimeEnv.DB.prepare=originalPrepare;}
 assert.ok(maxBinds>0&&maxBinds<100,`every repair statement stays below D1’s 100-bind limit (max ${maxBinds})`);
 assert.equal(result.done,true);assert(ticks>3,'peers, canonical, distributions, listing counts, evaluation and publication resume on separate bounded calls');
 const ranks=(await db().prepare('SELECT r.symbol,r.rank_position,r.score FROM opportunity_rankings r WHERE r.run_id=? ORDER BY r.rank_position').bind(id).all()).results;
 assert.deepEqual(ranks.map(row=>row.symbol),[...symbols].sort(),'equal scores use the existing binary symbol tie-break');
 assert.deepEqual(ranks.map(row=>row.rank_position),symbols.map((_,index)=>index+1));
 assert.equal((await db().prepare('SELECT COUNT(*) AS n FROM opportunity_rankings WHERE run_id=? AND score=999').bind(id).first()).n,0);
 const release=await db().prepare('SELECT revision,rubric_hash FROM opportunity_rank_versions WHERE run_id=?').bind(id).first();
 assert.equal(Number(release.revision),Number((await db().prepare('SELECT revision FROM opportunity_rating_versions WHERE run_id=?').bind(id).first()).revision));
 const stored=(await db().prepare('SELECT symbol,evaluation FROM fundamental_snapshots WHERE run_id=? ORDER BY symbol').bind(id).all()).results;
 assert(stored.every(row=>JSON.parse(row.evaluation).opportunity?.evaluationHash),'every published rank has a current evaluation');
 const savedSnapshots=(await db().prepare('SELECT payload FROM fundamental_snapshots WHERE run_id=?').bind(id).all()).results.map(row=>JSON.parse(row.payload));
 // Changed: issuers without an SEC industry and facts get no industry position.
 assert(savedSnapshots.every(snapshot=>snapshot.industryContext===undefined),'ineligible issuers are never given an industry position');
 await db().prepare('DELETE FROM fundamental_snapshots WHERE run_id=?').bind(id).run();await db().prepare('DELETE FROM strategy_runs WHERE id=?').bind(id).run();invalidateStateCache();
});

test('peer context canonicalization and rank ties retain the existing peer/rank semantics',()=>{
 const sources=[{source:'one',url:'https://example.com/1'},{source:'two',url:'https://example.com/2'}],basePeer={cik:100,sic:2834,end:'2025-12-31',revenue:100,grossMargin:.3,sources};
 const peers=uniqueIssuerPeers([{...basePeer,symbol:'A',end:'2024-12-31',revenue:90},{...basePeer,symbol:'B'},{...basePeer,symbol:'C',cik:101,revenue:120}]);
 assert.deepEqual(peers.map(peer=>peer.symbol),['B','C'],'latest issuer period wins and distinct issuers remain separate');
 assert.deepEqual(uniqueIssuerPeers([{...basePeer,symbol:'B'},{...basePeer,symbol:'AMBIGUOUS',revenue:120}]),[],'conflicting current-period alternate listings invalidate the issuer');
 const context=peerContext({...base,cik:200,symbol:'TARGET'},[{...basePeer,symbol:'PEER'}]);
 assert.deepEqual(context.peers,[]);assert.equal(context.grade,null,'an ineligible target cannot claim a peer grade');
});

test('missing archive inputs terminate evaluation repair instead of pinning the cursor',async()=>{
 const id='missing-evaluation-archive',now='2026-10-02T00:00:00.000Z';
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,processed,stage,strategy_hash) VALUES(?,?,?,'complete','Archive recovery · full',1,1,13,?)").bind(id,now,now,currentHash()).run();
 await insertSnapshot(id,{...base,symbol:'MISSING-ARCHIVE'}).run();await finishEvaluation(id);
 const version=Number((await db().prepare('SELECT revision FROM opportunity_rating_versions WHERE run_id=?').bind(id).first()).revision),row=await db().prepare('SELECT id,payload,evaluation FROM fundamental_snapshots WHERE run_id=?').bind(id).first();
 await db().batch(await archivedWriteStatements(row.id,row.payload,row.evaluation,undefined,true));
 assert.equal(Number((await db().prepare('SELECT revision FROM opportunity_rating_versions WHERE run_id=?').bind(id).first()).revision),version,'archive compaction preserves the semantic rating revision');
 await db().prepare('DELETE FROM snapshot_archives WHERE id=?').bind(row.id).run();await db().prepare("UPDATE fundamental_snapshots SET evaluation='{}' WHERE id=?").bind(row.id).run();
 // Changed (run cutoff): the first slice now only reads the row clocks for the
 // run cutoff; the archive is opened, and found missing, in the next slice.
 let failed=await advanceRunEvaluationsBatch(id,80);assert.equal(failed.phase,'peers');
 failed=await advanceRunEvaluationsBatch(id,80);assert.equal(failed.failed,true);assert.equal(failed.phase,'failed');
 const job=await db().prepare('SELECT error,phase FROM opportunity_evaluation_jobs WHERE run_id=?').bind(id).first();assert.equal(job.phase,'failed');assert.equal(job.error,'Source snapshot or archive is malformed or unavailable');
 await assert.rejects(readState({runId:id}),error=>error.status===503&&error.code==='evaluation_failed');
 assert.equal((await advanceRunEvaluationsBatch(id,80)).failed,true,'a terminal input error is stable and is not retried on every tick');
 await db().prepare('DELETE FROM fundamental_snapshots WHERE run_id=?').bind(id).run();await db().prepare('DELETE FROM strategy_runs WHERE id=?').bind(id).run();invalidateStateCache();
});

// Replaced (sector rating models): the gross-margin peer lookup no longer
// grades anything. Storage now builds per-industry distributions in passes;
// this checks the staged result against the in-memory implementation, issuer
// dedupe across listings, and that a saved rating is reproducible from its
// saved snapshot alone.
test('staged industry distributions match the in-memory grading and saved ratings reproduce from the snapshot',async()=>{
 const id='industry-staging-parity',now='2026-10-01T00:00:00.000Z';
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,processed,stage,strategy_hash) VALUES(?,?,?,'complete','Industry staging · full',13,13,13,?)").bind(id,now,now,currentHash()).run();
 const make=(symbol,cik,margin)=>{const url=`https://data.sec.gov/api/xbrl/companyfacts/CIK${String(cik).padStart(10,'0')}.json`,evidence={source:'SEC test facts',url,periodEnd:'2026-06-30',availableAt:'2026-08-01T00:00:00Z',retrievedAt:'2026-08-02T00:00:00Z',currency:'USD',rightsStatus:'redistribution-permitted',confidence:'high'};
  return {symbol,name:symbol,cik,asOf:now,securityType:'common',exchange:'Nasdaq',listingStatus:'current',provenance:{industryModel:{...evidence,source:'SEC EDGAR submissions · issuer SIC classification',tag:'SIC 2834: synthetic'},securityType:{...evidence,periodEnd:'2026-09-30'},exchange:{...evidence,periodEnd:'2026-09-30'}},
   opportunityResearch:{earnings:{providerStatus:'retrieved',coverage:{annualPeriodsFound:0,quarterlyPeriodsFound:0,selectedUnit:'USD'},annual:[],quarterly:[],missing:[],conflicts:[],limitations:[],readyForScoring:false},
    modelFacts:{version:'sec-model-facts-v1',cik,unit:'USD',basis:'annual',start:'2025-07-01',end:'2026-06-30',priorEnd:'2025-06-30',availableAt:'2026-08-01T23:59:59Z',retrievedAt:'2026-08-02T00:00:00Z',current:{revenue:100,grossProfit:60,netIncome:100*margin,operatingIncome:120*margin,operatingCashFlow:110*margin,capex:2,assets:300,equity:200,cash:50,liabilities:100},prior:{revenue:90,netIncome:80*margin},tags:{},annualNetIncome:[],conflicts:[]}}};};
 const snapshots=Array.from({length:12},(_,index)=>make(`IND-${String(index).padStart(2,'0')}`,800+index,(index-2)/40));
 snapshots.push({...make('IND-00B',800,-.05)});
 // One shared run cutoff: IND-00 was acquired two hours before the last row,
 // and a carried-forward peer holds filings published after the cutoff.
 snapshots[0].asOf='2026-09-30T22:00:00.000Z';
 const late=make('IND-LATE',900,.5);late.opportunityResearch.modelFacts={...late.opportunityResearch.modelFacts,availableAt:'2026-10-01T05:00:00Z',retrievedAt:'2026-10-01T05:00:00Z'};snapshots.push(late);
 for(const snapshot of snapshots)await insertSnapshot(id,snapshot).run();await finishEvaluation(id,80);
 assert.equal((await db().prepare('SELECT cutoff FROM opportunity_evaluation_jobs WHERE run_id=?').bind(id).first()).cutoff,now,'the run cutoff is the latest row clock, saved on the job');
 const persisted=(await db().prepare('SELECT payload,evaluation FROM fundamental_snapshots WHERE run_id=? ORDER BY symbol').bind(id).all()).results.map(row=>({snapshot:JSON.parse(row.payload),saved:JSON.parse(row.evaluation).opportunity}));
 assert.ok(persisted.every(item=>item.snapshot.asOf===now&&item.saved.asOf===now),'every row is rated at the run cutoff');
 assert.equal(persisted.find(item=>item.snapshot.symbol==='IND-00').snapshot.acquiredAt,'2026-09-30T22:00:00.000Z','the row keeps its own acquisition time');
 assert.equal(persisted.find(item=>item.snapshot.symbol==='IND-LATE').snapshot.industryContext,undefined,'evidence after the cutoff gives the late row no position');
 const plain=persisted.map(item=>{const copy=structuredClone(item.snapshot);delete copy.industryContext;return copy;});
 const observations=plain.map(industryObservation).filter(Boolean),distributions=buildIndustryDistributions(observations);
 assert.equal(distributions.find(item=>item.key==='operating:4:2834').issuers,12,'two listings of one issuer vote once, and the peer with evidence after the cutoff does not vote');
 for(const [index,item] of persisted.entries()){
  const expected=buildIndustryContext(industryObservation(plain[index]),distributions);
  assert.deepEqual(item.snapshot.industryContext,expected,`${item.snapshot.symbol}: staged and in-memory positions agree`);
  const again=evaluateOpportunityDossier(item.snapshot,opportunityDossierFromSnapshot(item.snapshot));
  assert.deepEqual([again.score,again.evaluationHash,again.ratingStatus],[item.saved.score,item.saved.evaluationHash,item.saved.ratingStatus],'the saved snapshot reproduces the saved rating');
 }
 assert.ok(persisted.some(item=>item.saved.factors.some(factor=>factor.calculation.inputs.some(input=>input.name.endsWith(':peer-count')&&input.value===12))),'industry peers graded the ratings');
 const kept=(await db().prepare('SELECT COUNT(*) AS n FROM opportunity_industry_distributions WHERE run_id=?').bind(id).first()).n,left=(await db().prepare('SELECT COUNT(*) AS n FROM opportunity_industry_issuers WHERE run_id=?').bind(id).first()).n;
 assert.ok(kept>0,'the distributions behind the published ratings are saved');assert.equal(left,0,'per-issuer staging rows are dropped once distributions exist');
 await db().prepare('DELETE FROM fundamental_snapshots WHERE run_id=?').bind(id).run();await db().prepare('DELETE FROM strategy_runs WHERE id=?').bind(id).run();invalidateStateCache();
});
test('snapshot import preserves full official preferred-share names without truncation',()=>{
 const name='Kimco Realty Corporation Class L Depositary Shares, each of which represents a one-one thousandth fractional interest in a share of 5.125% Class L Cumulative Redeemable Preferred Stock, liquidation preference $25,000.00 per share';
 const value={...base,symbol:'KIM-L',name,securityType:'preferred'};
 assert.equal(importSchema.parse([value])[0].name,name);
 assert.equal(importSchema.safeParse([{...value,name:'x'.repeat(1001)}]).success,false);
});


test('stable-identity migration retains active v14 acquisition progress and dated checkpoints',async()=>{
 const id='v14-stable-identity',now=new Date().toISOString();
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,stage,offset,strategy_hash,retry_queue) VALUES(?,?,?,'running','Bulk Quotes/SEC Frames + Opportunity SEC v14 · full',7506,5,1104,'UNIFIED_OPPORTUNITY:f7c5745f','[]')").bind(id,now,now).run();
 await migrateCompatibleAcquisitionRuns();const run=await db().prepare('SELECT * FROM strategy_runs WHERE id=?').bind(id).first();assert.equal(run.strategy_hash,currentHash());assert.equal(run.status,'running');assert.equal(run.stage,5);assert.equal(run.offset,1104);assert.equal(run.updated_at,now);
});


test('low or stale filesystem capacity pauses active scans and batons without changing source checkpoints',async()=>{
 const {recordScanCapacity}=await import('../../.test-build/scan-capacity.mjs');const id=crypto.randomUUID(),now=Date.now();
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,stage,offset,strategy_hash,retry_queue) VALUES(?,?,?,'running','Bulk Quotes/SEC Frames + Opportunity SEC v14 · full',7506,5,1104,?,'[]')").bind(id,new Date(now).toISOString(),new Date(now).toISOString(),currentHash()).run();
 const before=await db().prepare('SELECT * FROM strategy_runs WHERE id=?').bind(id).first();runtimeEnv.RAILWAY_VOLUME_MOUNT_PATH='/synthetic';
 try{
  await recordScanCapacity({reusableBytes:2*1024**3,filesystemFreeBytes:128*1024**2},now);
  const result=await processScanBatch(id);assert.equal(result.pausedForCapacity,true);assert.equal(result.done,false);assert.deepEqual(await db().prepare('SELECT * FROM strategy_runs WHERE id=?').bind(id).first(),before);
  const pending=[];const originalFetch=globalThis.fetch;let forwarded=0;
  globalThis.fetch=async()=>{forwarded++;throw Error('A paused scan must not schedule another baton');};
  try{
   const response=await worker.fetch(new Request('https://radar.test/__radar-background',{method:'POST',headers:{'X-Radar-Background':'capacity-secret','Content-Type':'application/json'},body:JSON.stringify({runId:id})}),{BACKGROUND_SCAN_SECRET:'capacity-secret',RAILWAY_VOLUME_MOUNT_PATH:'/app/data'},{waitUntil:promise=>pending.push(promise)});
   assert.equal(response.status,202);await Promise.all(pending);assert.equal(forwarded,0);
   assert.equal((await db().prepare('SELECT COUNT(*) AS n FROM diag WHERE run_id=? AND stage=?').bind(id,'background').first()).n,0);
  }finally{globalThis.fetch=originalFetch;}
  await recordScanCapacity({reusableBytes:2*1024**3,filesystemFreeBytes:1024**3},now-6*60_000);assert.equal((await processScanBatch(id)).pausedForCapacity,true);
  await recordScanCapacity({reusableBytes:2*1024**3,filesystemFreeBytes:1024**3},now);const {scanCapacityPaused}=await import('../../.test-build/scan-capacity.mjs');assert.equal(await scanCapacityPaused(now),false);
  await db().prepare('UPDATE strategy_runs SET lease_until=? WHERE id=?').bind(now+60_000,id).run();
  const nativePending=[];const nativeResponse=await worker.fetch(new Request('https://radar.test/__radar-background',{method:'POST',headers:{'X-Radar-Background':'capacity-secret','Content-Type':'application/json'},body:JSON.stringify({runId:id})}),{BACKGROUND_SCAN_SECRET:'capacity-secret',RAILWAY_VOLUME_MOUNT_PATH:'/app/data'},{waitUntil:promise=>nativePending.push(promise)});
  assert.equal(nativeResponse.status,202);await Promise.all(nativePending);assert.equal((await db().prepare('SELECT COUNT(*) AS n FROM diag WHERE run_id=? AND stage=?').bind(id,'background').first()).n,0);
 }finally{delete runtimeEnv.RAILWAY_VOLUME_MOUNT_PATH;await db().prepare('DELETE FROM strategy_runs WHERE id=?').bind(id).run();}
});


test('stage 10 resumes its saved cursor and retry queue after physical capacity is restored',async()=>{
 const {recordScanCapacity}=await import('../../.test-build/scan-capacity.mjs');
 const id='history-capacity-resume',now=Date.now(),date=new Date(now).toISOString();
 const displayDate='9999-12-31T23:59:59.999Z';
 const first={ticker:'CAPACITY-RETRY',cik:0},second={ticker:'CAPACITY-NEXT',cik:0};
 const queue=JSON.stringify([{company:first,attempt:1}]);
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,processed,failed,stage,offset,universe,strategy_hash,retry_queue) VALUES(?,?,?,'running','Bulk Quotes/SEC Frames + Opportunity SEC v14 · full',2,2,1,10,1,?,?,?)").bind(id,displayDate,displayDate,JSON.stringify([first,second]),currentHash(),queue).run();
 for(const company of [first,second])await insertSnapshot(id,{...base,symbol:company.ticker,cik:0,asOf:date,price:10,provenance:{...base.provenance}}).run();
 runtimeEnv.RAILWAY_VOLUME_MOUNT_PATH='/synthetic';
 try{
  await recordScanCapacity({reusableBytes:2*1024**3,filesystemFreeBytes:255*1024**2},now);
  const before=await db().prepare('SELECT * FROM strategy_runs WHERE id=?').bind(id).first();
  const paused=await processScanBatch(id);
  assert.equal(paused.pausedForCapacity,true);
  assert.deepEqual(await db().prepare('SELECT * FROM strategy_runs WHERE id=?').bind(id).first(),before);
  const pausedStatus=await (await GET(new Request('https://radar.test/api/radar?status=1'))).json();
  assert.equal(pausedStatus.run.id,id);
  assert.equal(pausedStatus.pausedForCapacity,true);

  await recordScanCapacity({reusableBytes:0,filesystemFreeBytes:1024**3},Date.now());
  const resumedStatus=await (await GET(new Request('https://radar.test/api/radar?status=1'))).json();
  assert.equal(resumedStatus.run.id,id);
  assert.equal(resumedStatus.pausedForCapacity,false);
  setHistoryResult(new HistoricalSessionsUnavailableError(second.ticker));
  const resumed=await processScanBatch(id);
  assert.equal(resumed.pausedForCapacity,undefined);
  assert.equal(resumed.run.stage,10);
  assert.equal(resumed.run.offset,2);
  assert.equal(resumed.run.retryPending,1);
  assert.equal(resumed.run.failed,2);

  const recent=new Date().toISOString();
  setHistoryResult({history:[{date:recent.slice(0,10),close:10,volume:100}],splits:[],source:'TEST_ONLY',url:'https://example.test',retrievedAt:recent,availableAt:recent});
  const replayed=await processScanBatch(id);
  assert.equal(replayed.run.stage,11);
  assert.equal(replayed.run.retryPending,0);
  assert.equal(replayed.run.failed,1);
 }finally{
  setHistoryResult(null);
  delete runtimeEnv.RAILWAY_VOLUME_MOUNT_PATH;
  await db().prepare('DELETE FROM fundamental_snapshots WHERE run_id=?').bind(id).run();
  await db().prepare('DELETE FROM strategy_runs WHERE id=?').bind(id).run();
 }
});

test('archive summaries bound duplicate trace storage while restoring exact evidence and grades',async()=>{
 const id='archive-rich-summary',snapshot={...base,symbol:'ARCHIVE-RICH',description:'source description '.repeat(1000)},value={opportunity:{...(await import('../../.test-build/opportunity-dossier.mjs')).evaluateOpportunityDossier(snapshot,{asOf:snapshot.asOf})}};
 for(const f of value.opportunity.factors)f.rationale='Synthetic detailed audit rationale '.repeat(1000);
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,stage,strategy_hash) VALUES(?,'2000-01-01','2000-01-01','complete','Archive fixture · full',1,13,?)").bind(id,currentHash()).run();await insertSnapshot(id,snapshot).run();
 const rowId=id+':'+snapshot.symbol,payload=JSON.stringify(snapshot),evaluation=JSON.stringify(value);await db().batch(await archivedWriteStatements(rowId,payload,evaluation,undefined,true));
 const row=await db().prepare('SELECT id,payload,evaluation FROM fundamental_snapshots WHERE id=?').bind(rowId).first();assert(Buffer.byteLength(row.payload)+Buffer.byteLength(row.evaluation)<7000);assert.equal(JSON.parse(row.payload).__archiveSummaryVersion,2);
 const restored=await restoreArchivedRow(row);assert.equal(restored.payload,payload);assert.equal(restored.evaluation,evaluation);assert.deepEqual(JSON.parse(row.evaluation).opportunity.factors.map(f=>f.score),value.opportunity.factors.map(f=>f.score));assert.equal(JSON.parse(row.evaluation).opportunity.evaluationHash,value.opportunity.evaluationHash);
 const inlineGrade=JSON.parse(row.evaluation).opportunity;
 assert.equal(inlineGrade.modelInputCoveragePct,value.opportunity.modelInputCoveragePct);
 assert.deepEqual(inlineGrade.factors.map(f=>f.modelInputCoveragePct),value.opportunity.factors.map(f=>f.modelInputCoveragePct));
 assert.equal((await import('../../.test-build/opportunity-engine.mjs')).isCurrentOpportunityEvaluation(inlineGrade),true);
});

test('old scans are removed only when enabled, in batches, and keep the last record of a missing stock',async()=>{
 const {pruneOldScans}=await import('../../.test-build/snapshot-archive.mjs');
 const runs=[],count=async(sql,...bindings)=>Number((await db().prepare(sql).bind(...bindings).first()).n);
 const add=async(id,days,symbols,source='Bulk Quotes/retention fixture · full')=>{
  const at=new Date(Date.now()+30*864e5-days*864e5).toISOString();runs.push(id);
  await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,stage,strategy_hash) VALUES(?,?,?,'complete',?,?,13,?)").bind(id,at,at,source,symbols.length,currentHash()).run();
  for(const symbol of symbols)await insertSnapshot(id,{...base,symbol}).run();
  await db().prepare("INSERT INTO opportunity_rankings(run_id,symbol,score,evaluation_hash,rank_position,rubric_hash) VALUES(?,?,1,'x',1,'x')").bind(id,symbols[0]).run();
  await db().prepare("INSERT INTO opportunity_industry_distributions(run_id,generation,key,payload) VALUES(?,'g','operating:2:35','{}')").bind(id).run();
  await db().prepare("INSERT INTO opportunity_industry_issuers(run_id,generation,cik,partition,payload) VALUES(?,'g',1,'operating:2:35','{}')").bind(id).run();
 };
 for(let day=0;day<7;day++)await add(`retain-${day}`,day,['KEEP-A','KEEP-B','KEEP-C']);
 await add('retain-old-week',20,['KEEP-A']);
 await add('retain-old-week:ratings-v5',20,['KEEP-A','KEEP-B','KEEP-C','GONE-STOCK']);
 await add('retain-backup',21,['KEEP-A'],'recovered backup');
 const archivedId='retain-old-week:ratings-v5:KEEP-A';
 await db().prepare("INSERT OR REPLACE INTO snapshot_archives(id,payload_gzip,evaluation_gzip,archived_at) VALUES(?,x'00',x'00','now')").bind(archivedId).run();
 const others=await count("SELECT COUNT(*) AS n FROM strategy_runs WHERE id NOT LIKE 'retain-%'"),previous=runtimeEnv.RADAR_SCAN_RETENTION;
 // Other fixtures share this database; hide them from the planner for this test.
 await db().prepare("UPDATE strategy_runs SET source='import-hidden:'||source WHERE id NOT LIKE 'retain-%'").run();
 try{
  delete runtimeEnv.RADAR_SCAN_RETENTION;
  assert.deepEqual(await pruneOldScans(2),{prunedRows:0,more:false},'nothing is removed unless it is switched on');
  assert.equal(await count("SELECT COUNT(*) AS n FROM strategy_runs WHERE status LIKE 'prun%'"),0);
  runtimeEnv.RADAR_SCAN_RETENTION='on';
  assert.deepEqual(await pruneOldScans(2),{prunedRows:2,more:true});
  assert.equal((await db().prepare('SELECT status FROM strategy_runs WHERE id=?').bind('retain-old-week:ratings-v5').first()).status,'pruning','readers stop offering the scan before its rows go');
  assert.deepEqual(await pruneOldScans(2),{prunedRows:1,more:false});
  assert.deepEqual((await db().prepare('SELECT symbol FROM fundamental_snapshots WHERE run_id=?').bind('retain-old-week:ratings-v5').all()).results.map(row=>row.symbol),['GONE-STOCK']);
  assert.equal(await count('SELECT COUNT(*) AS n FROM snapshot_archives WHERE id=?',archivedId),0);
  assert.equal(await count('SELECT COUNT(*) AS n FROM opportunity_rankings WHERE run_id=?','retain-old-week:ratings-v5'),0);
  for(const table of ['opportunity_industry_distributions','opportunity_industry_issuers'])assert.equal(await count(`SELECT COUNT(*) AS n FROM ${table} WHERE run_id=?`,'retain-old-week:ratings-v5'),0,`${table} goes with the pruned scan`);
  assert.equal(await count('SELECT COUNT(*) AS n FROM opportunity_industry_distributions WHERE run_id=?','retain-0'),1,'a kept scan keeps its distributions');
  assert.equal((await db().prepare('SELECT status FROM strategy_runs WHERE id=?').bind('retain-old-week:ratings-v5').first()).status,'pruned');
  for(const id of ['retain-0','retain-6','retain-old-week','retain-backup'])assert(await count('SELECT COUNT(*) AS n FROM fundamental_snapshots WHERE run_id=?',id)>0,id);
  assert.deepEqual(await pruneOldScans(2),{prunedRows:0,more:false},'finished work is not repeated');
 }finally{
  if(previous===undefined)delete runtimeEnv.RADAR_SCAN_RETENTION;else runtimeEnv.RADAR_SCAN_RETENTION=previous;
  await db().prepare("UPDATE strategy_runs SET source=substr(source,15) WHERE source LIKE 'import-hidden:%'").run();
  for(const id of runs)for(const table of ['opportunity_rankings','opportunity_rating_versions','fundamental_snapshots','opportunity_industry_distributions','opportunity_industry_issuers'])await db().prepare(`DELETE FROM ${table} WHERE run_id=?`).bind(id).run();
  await db().prepare("DELETE FROM strategy_runs WHERE id LIKE 'retain-%'").run();invalidateStateCache();
 }
 assert.equal(await count('SELECT COUNT(*) AS n FROM strategy_runs'),others);
});

test('shekel amounts use the official rate of each trade date and survive provider failures',async()=>{
 const {usdIlsRates,parseBoiUsdIls}=await import('../../.test-build/usd-ils.mjs');
 const previous=globalThis.fetch,requests=[];let failing=false;
 const published=[['2026-08-31',2.988],['2026-09-01',3.012],['2026-11-02',3.136],['2026-12-15','']];
 globalThis.fetch=async input=>{const url=String(input?.url??input);requests.push(url);if(failing||!url.includes('edge.boi.gov.il'))throw Error('offline');const from=new URL(url).searchParams.get('startperiod');return new Response(boiCsv(published.filter(([date])=>date>=from)));};
 const clear=()=>db().prepare("DELETE FROM raw_cache WHERE key LIKE 'fx:usd-ils:%'").run();
 try{
  await clear();const now=Date.parse('2026-11-03T12:00:00Z');
  const rates=await usdIlsRates(['2026-09-01','2026-09-06','2026-11-02'],now);
  assert.equal(rates['2026-09-01'].rate,3.012);assert.deepEqual([rates['2026-09-06'].rate,rates['2026-09-06'].rateDate],[3.012,'2026-09-01'],'a closed day uses the last published rate before it');
  assert.equal(rates['2026-11-02'].rate,3.136);assert.equal(requests.length,1);
  assert.deepEqual(await usdIlsRates(['2026-09-01','2026-11-02'],now+36e5),rates['2026-09-06']?{'2026-09-01':rates['2026-09-01'],'2026-11-02':rates['2026-11-02']}:{});
  assert.equal(requests.length,1,'known historical rates are not requested again');
  failing=true;
  const offline=await usdIlsRates(['2020-01-02','2026-09-01'],now+72e5);
  assert.equal(offline['2020-01-02'],undefined,'an unknown rate stays missing instead of borrowing another date');assert.equal(offline['2026-09-01'].rate,3.012);
  const asked=requests.length;await usdIlsRates(['2020-01-02'],now+72e5+1000);assert.equal(requests.length,asked,'a failing source is not asked again on every save');
  assert.equal(parseBoiUsdIls('<html>blocked</html>'),null);assert.equal(parseBoiUsdIls(boiCsv([['2026-09-01',3]]).replace('USD,ILS','EUR,ILS')),null);
  assert.deepEqual(parseBoiUsdIls(boiCsv(published))['2026-12-15'],undefined,'an empty day is not a zero rate');
 }finally{globalThis.fetch=previous;await clear();}
});

test('a scheduler tick that never finishes stops blocking later ticks after five minutes',async()=>{
 const env={BACKGROUND_SCAN_SECRET:'tick-secret'},realNow=Date.now,originalPrepare=runtimeEnv.DB.prepare,started=realNow();let entered;
 const tick=()=>worker.fetch(new Request('https://radar.test/__radar-scheduled',{method:'POST',headers:{'X-Radar-Background':'tick-secret'}}),env,{waitUntil:()=>{}});
 const reached=new Promise(resolve=>{entered=resolve});const never=new Promise(()=>{});
 const hung={bind:()=>hung,first:()=>{entered();return never},all:()=>{entered();return never},run:()=>{entered();return never}};
 try{
  runtimeEnv.DB.prepare=()=>hung;void tick();await reached;
  assert.deepEqual([(await tick()).status,(await (await tick()).json()).busy],[202,true]);
  // The stuck tick is still pending; only time has passed.
  runtimeEnv.DB.prepare=()=>{throw Error('second tick ran')};
  Date.now=()=>started+6*60_000;
  const later=await tick();assert.equal(later.status,503);assert.equal((await later.json()).error,'second tick ran');
 }finally{Date.now=realNow;runtimeEnv.DB.prepare=originalPrepare;}
});

test('a new scan neither freezes the finished scan ratings nor hides the last published list',async()=>{
 const ids=['overlap-published','overlap-finished','overlap-active'],at=second=>`9999-12-31T23:58:0${second}.000Z`,hold=Date.now()+60*60_000;
 const run=(id,second,status,stage,lease=0)=>db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,processed,stage,strategy_hash,lease_until) VALUES(?,?,?,?,'Bulk Quotes/Overlap · full',1,1,?,?,?)").bind(id,at(second),at(second),status,stage,currentHash(),lease).run();
 const row=id=>db().prepare('INSERT INTO fundamental_snapshots(id,run_id,symbol,as_of,payload,evaluation) VALUES(?,?,?,?,?,?)').bind(`${id}-row`,id,'OVERLAP','2026-12-01',JSON.stringify({symbol:'OVERLAP',name:'Overlap',securityType:'common',listingStatus:'current',price:10,asOf:'2026-12-01T00:00:00.000Z'}),'{}').run();
 try{
  // Earlier tests leave far-future scans behind; this one needs to own the newest.
  await db().prepare("UPDATE strategy_runs SET created_at='2000-01-01T00:00:00.000Z',updated_at='2000-01-01T00:00:00.000Z' WHERE updated_at>='9999'").run();
  await run(ids[0],1,'complete',13);await row(ids[0]);await finishEvaluation(ids[0]);
  await run(ids[1],2,'partial',13);await row(ids[1]);await run(ids[2],3,'running',11,hold);
  invalidateStateCache();assert.equal((await readState({limit:1})).dataRun.id,ids[0],'the published list stays available');
  let ticks=0,result;do{result=await scheduledScanTick();}while(!result.evaluationRepair?.done&&ticks++<20);
  assert.equal(result.evaluationRepair.runId,ids[1]);assert.equal(result.evaluationRepair.done,true,'ratings finish while another scan is active');
  invalidateStateCache();assert.equal((await readState({limit:1})).dataRun.id,ids[1]);
  const next=await scheduledScanTick();assert.deepEqual([next.busy,next.run.id],[true,ids[2]],'the active scan continues afterwards');
 }finally{for(const id of ids){await db().prepare('DELETE FROM fundamental_snapshots WHERE run_id=?').bind(id).run();await db().prepare('DELETE FROM opportunity_rank_versions WHERE run_id=?').bind(id).run();await db().prepare('DELETE FROM strategy_runs WHERE id=?').bind(id).run();}invalidateStateCache();}
});

test('a run captured over more than a week is refused, logged, and readers keep the previous list',async()=>{
 const older='capture-span-previous',refused='capture-span-refused',stamp=(id,at)=>db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,processed,stage,strategy_hash) VALUES(?,?,?,'complete','Capture span · full',2,2,13,?)").bind(id,at,at,currentHash()).run();
 await stamp(older,'2099-02-01T00:00:00.000Z');
 for(const symbol of ['SPAN-A','SPAN-B'])await insertSnapshot(older,{...base,symbol}).run();
 await finishEvaluation(older);
 await stamp(refused,'2099-02-02T00:00:00.000Z');
 await insertSnapshot(refused,{...base,symbol:'SPAN-A',asOf:'2026-10-01T00:00:00.000Z'}).run();
 await insertSnapshot(refused,{...base,symbol:'SPAN-B',asOf:'2026-10-09T12:00:00.000Z'}).run();
 invalidateStateCache();
 const result=await advanceRunEvaluationsBatch(refused,80);
 assert.equal(result.failed,true);assert.equal(result.phase,'failed');
 const job=await db().prepare('SELECT phase,error,cutoff FROM opportunity_evaluation_jobs WHERE run_id=?').bind(refused).first();
 assert.match(job.error,/^capture-span: rows were captured 8\.5 days apart/);assert.equal(job.cutoff,'','no cutoff, so nothing can be graded or published');
 assert.equal(await db().prepare('SELECT 1 FROM opportunity_rank_versions WHERE run_id=?').bind(refused).first(),null,'the refused run is never published');
 assert.ok(await db().prepare("SELECT 1 FROM diag WHERE run_id=? AND message LIKE 'Not published: capture-span:%'").bind(refused).first(),'the reason is logged with the run');
 const again=await advanceRunEvaluationsBatch(refused,80);assert.equal(again.failed,true,'it stays refused until its rows change');
 const shown=await readState({limit:5});assert.equal(shown.dataRunId,older,'readers keep the previous published list');
 await assert.rejects(readState({runId:refused,limit:5}),error=>error.status===409&&error.code==='evaluation_refused'&&/8\.5 يومًا/.test(error.message),'the scan report of the refused run says why');
 for(const id of [older,refused]){for(const table of ['fundamental_snapshots','opportunity_rankings','opportunity_rank_versions','opportunity_evaluation_jobs','opportunity_rating_versions','diag'])await db().prepare(`DELETE FROM ${table} WHERE run_id=?`).bind(id).run();await db().prepare('DELETE FROM strategy_runs WHERE id=?').bind(id).run();}
 invalidateStateCache();
});

const dropRuns=async ids=>{for(const id of ids){for(const table of ['fundamental_snapshots','opportunity_rankings','opportunity_rank_versions','opportunity_evaluation_jobs','opportunity_rating_versions','opportunity_run_aggregates','opportunity_rank_projection_versions','diag'])await db().prepare(`DELETE FROM ${table} WHERE run_id=?`).bind(id).run();await db().prepare('DELETE FROM strategy_runs WHERE id=?').bind(id).run();}invalidateStateCache();};

test('a market-size run whose prices are much older than its cutoff is refused even when its rows share one clock',async()=>{
 const id='price-span-refused',at='2099-03-01T00:00:00.000Z';
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,processed,stage,strategy_hash) VALUES(?,?,?,'complete','Price span · full',2,2,13,?)").bind(id,at,at,currentHash()).run();
 try{
  // Every row captured on 20 September; the fixture's price closed 31 August.
  for(let start=0;start<500;start+=100)await db().batch(Array.from({length:100},(_,offset)=>insertSnapshot(id,{...base,symbol:`PRICE-${String(start+offset).padStart(3,'0')}`,asOf:'2026-09-20T00:00:00.000Z'})));
  const result=await advanceRunEvaluationsBatch(id,80);assert.equal(result.failed,true);
  const job=await db().prepare('SELECT error FROM opportunity_evaluation_jobs WHERE run_id=?').bind(id).first();
  assert.match(job.error,/^price-span: price dates of 500 rows run from 2026-08-31/);assert.match(job.error,/the newest is 20\.\d days before the cutoff/);
  assert.equal(await db().prepare('SELECT 1 FROM opportunity_rank_versions WHERE run_id=?').bind(id).first(),null,'never published');
  await assert.rejects(readState({runId:id,limit:5}),error=>error.status===409&&error.code==='evaluation_refused'&&/تواريخ أسعار/.test(error.message));
 }finally{await dropRuns([id]);}
});

test('a market-size run that leaves most priced common operating companies unrated is refused at publication',async()=>{
 const kept='rating-floor-kept',id='rating-floor-refused',sample='rating-floor-sample',count=500;
 const stamp=(run,at,rows)=>db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,processed,stage,strategy_hash) VALUES(?,?,?,'complete','Rating floor · full',?,?,13,?)").bind(run,at,at,rows,rows,currentHash()).run();
 // Operating companies with a fresh price but no revenue, earnings or cash flow.
 const quote={source:'Yahoo Finance quote',url:'https://query1.finance.yahoo.com/v7/finance/quote?symbols=FLOOR',periodEnd:'2026-08-31',availableAt:'2026-08-31T21:00:00.000Z',retrievedAt:'2026-08-31T22:00:00.000Z',confidence:'high',currency:'USD'};
 const bare={...base,revenue:undefined,netIncome:undefined,fcf:undefined,evSales:undefined,provenance:{...base.provenance,price:quote},opportunityResearch:{financialStrength:{providerStatus:'retrieved',industryModel:'industrial-operating-company',metrics:{},missing:[],conflicts:[],limitations:[],readyForScoring:false}}};
 const fill=async(run,rows)=>{for(let start=0;start<rows;start+=100)await db().batch(Array.from({length:Math.min(100,rows-start)},(_,offset)=>insertSnapshot(run,{...bare,symbol:`FLOOR-${String(start+offset).padStart(3,'0')}`})));};
 try{
  await stamp(kept,'2099-03-01T00:00:00.000Z',1);await insertSnapshot(kept,{...base,symbol:'FLOOR-KEPT'}).run();await finishEvaluation(kept);
  await stamp(id,'2099-03-02T00:00:00.000Z',count);await fill(id,count);
  let result=await advanceRunEvaluationsBatch(id,500),ticks=0;while(!result.done&&!result.failed&&ticks++<200)result=await advanceRunEvaluationsBatch(id,500);
  const job=await db().prepare('SELECT phase,error FROM opportunity_evaluation_jobs WHERE run_id=?').bind(id).first();
  assert.equal(job.phase,'failed');assert.match(job.error,/^rating-floor: rated 0\.0% \(0 of 500\) of common operating companies with a fresh price; the floor is 50%/);
  assert.equal(await db().prepare('SELECT 1 FROM opportunity_rank_versions WHERE run_id=?').bind(id).first(),null,'never published');
  assert.ok(await db().prepare("SELECT 1 FROM diag WHERE run_id=? AND message LIKE 'Not published: rating-floor:%'").bind(id).first());
  invalidateStateCache();assert.equal((await readState({limit:5})).dataRunId,kept,'readers keep the previous list');
  await assert.rejects(readState({runId:id,limit:5}),error=>error.status===409&&error.code==='evaluation_refused'&&/50%/.test(error.message));
  // A small sample is not held to the market floor.
  await stamp(sample,'2099-03-03T00:00:00.000Z',10);await fill(sample,10);await finishEvaluation(sample);
 }finally{await dropRuns([kept,id,sample]);}
});

test('with no published list to keep, a market-size run is published even below the floor',async()=>{
 const id='rating-floor-first',count=500;
 await hideOtherLists();
 try{
  await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,processed,stage,strategy_hash) VALUES(?,?,?,'complete','Rating floor · full',?,?,13,?)").bind(id,'2099-03-04T00:00:00.000Z','2099-03-04T00:00:00.000Z',count,count,currentHash()).run();
  for(let start=0;start<count;start+=100)await db().batch(Array.from({length:100},(_,offset)=>insertSnapshot(id,{...base,symbol:`FIRST-${String(start+offset).padStart(3,'0')}`,revenue:undefined,netIncome:undefined,fcf:undefined,evSales:undefined})));
  await finishEvaluation(id,500);
  assert.ok(await db().prepare('SELECT 1 FROM opportunity_rank_versions WHERE run_id=?').bind(id).first(),'something to show beats nothing');
 }finally{await showOtherLists();await dropRuns([id]);}
});

test('after a rubric change the last list stays on show marked previous method until a current list is published',async()=>{
 const old='previous-method-run',fresh='current-method-run',oldAt='2099-04-01T00:00:00.000Z',freshAt='2099-04-02T00:00:00.000Z';
 await hideOtherLists();
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,processed,stage,strategy_hash) VALUES(?,?,?,'complete','Bulk Quotes/older method · full',1,1,13,?)").bind(old,oldAt,oldAt,currentHash()).run();
 try{
  await insertSnapshot(old,{...base,symbol:'PREV-A'}).run();
  await finishEvaluation(old);
  // Pretend the run and its release were made under an earlier rubric.
  await db().prepare("UPDATE strategy_runs SET strategy_hash='opportunity:older-hash' WHERE id=?").bind(old).run();
  await db().prepare("UPDATE opportunity_rank_versions SET rubric_hash='older-hash' WHERE run_id=?").bind(old).run();
  await db().prepare("UPDATE opportunity_run_aggregates SET rubric_hash='older-hash' WHERE run_id=?").bind(old).run();
  invalidateStateCache();
  const shown=await readState({limit:5});
  assert.equal(shown.dataRunId,old);assert.equal(shown.release.previousMethod,true);assert.equal(shown.release.rubricHash,'older-hash');
  const again=await readState({runId:old,releaseToken:shown.release.token,limit:5});assert.equal(again.release.previousMethod,true,'its pages stay readable with its own token');
  const tick=await scheduledScanTick(Date.now(),{reusableBytes:0,filesystemFreeBytes:0});
  assert.notEqual(tick.evaluationRepair?.runId,old,'an older-method run is never re-rated into an empty list');
  await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,processed,stage,strategy_hash) VALUES(?,?,?,'complete','Bulk Quotes/current method · full',1,1,13,?)").bind(fresh,freshAt,freshAt,currentHash()).run();
  await insertSnapshot(fresh,{...base,symbol:'CURR-A'}).run();invalidateStateCache();
  const pending=await readState({limit:5});assert.equal(pending.dataRunId,old,'the previous list stays until the new one is published');
  await finishEvaluation(fresh);invalidateStateCache();
  const current=await readState({limit:5});assert.equal(current.dataRunId,fresh);assert.equal(current.release.previousMethod,false);
  await assert.rejects(readState({runId:old,releaseToken:shown.release.token,limit:5}),error=>error.status===409,'the older list is no longer offered once replaced');
 }finally{await showOtherLists();await dropRuns([old,fresh]);}
});

test('a rubric change starts one fresh full scan at once; the new scan then restores the daily wait',async()=>{
 const old='rubric-change-old-scan',recent=new Date(Date.now()-60*60_000).toISOString();
 let created='';
 await db().prepare("UPDATE strategy_runs SET source='import-hidden:'||source").run();
 try{
  await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,processed,stage,strategy_hash) VALUES(?,?,?,'complete','Bulk Quotes/SEC Frames · full',1,1,13,'opportunity:older-hash')").bind(old,recent,recent).run();
  const roomy={reusableBytes:1024**3,filesystemFreeBytes:1024**3};
  const started=await scheduledScanTick(Date.now(),roomy);
  assert.notEqual(started.idle,true,'a recent scan under an older method does not hold the new one back');
  assert.ok(started.run?.id&&started.run.id!==old,'a new full scan starts');
  created=String(started.run.id);
  await db().prepare("UPDATE strategy_runs SET status='complete',stage=13,updated_at=? WHERE id=?").bind(recent,created).run();
  const next=await scheduledScanTick(Date.now(),roomy);
  assert.equal(next.idle,true,'no loop: the current-method scan restores the 24 h wait');assert.ok(next.nextDueAt);
 }finally{
  await db().prepare("UPDATE strategy_runs SET source=substr(source,15) WHERE source LIKE 'import-hidden:%'").run();
  await dropRuns([old,...(created?[created]:[])]);
 }
});

test('an unreadable row clock fails the evaluation job with a clear error instead of an endless pending',async()=>{
 const id='bad-row-clock',now='2026-10-02T00:00:00.000Z';
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,processed,stage,strategy_hash) VALUES(?,?,?,'complete','Bad clock · full',1,1,13,?)").bind(id,now,now,currentHash()).run();
 await insertSnapshot(id,{...base,symbol:'BAD-CLOCK'}).run();
 await db().prepare("UPDATE fundamental_snapshots SET payload=json_set(payload,'$.asOf','not a time') WHERE run_id=?").bind(id).run();
 const result=await advanceRunEvaluationsBatch(id,80);assert.equal(result.failed,true);assert.equal(result.phase,'failed');
 const job=await db().prepare('SELECT phase,error FROM opportunity_evaluation_jobs WHERE run_id=?').bind(id).first();
 assert.equal(job.phase,'failed');assert.match(job.error,/^Run clock invalid: 1 row\(s\) have no valid clock/);
 await assert.rejects(readState({runId:id}),error=>error.status===503&&error.code==='evaluation_failed');
 for(const table of ['fundamental_snapshots','opportunity_evaluation_jobs','opportunity_rating_versions','diag'])await db().prepare(`DELETE FROM ${table} WHERE run_id=?`).bind(id).run();
 await db().prepare('DELETE FROM strategy_runs WHERE id=?').bind(id).run();invalidateStateCache();
});

test('capture time: a written row and a quote refresh carry their own capture clock, never an old rating cutoff',async()=>{
 const {applyNewerQuotes}=await import('../../.test-build/quote-refresh.mjs');
 const id='capture-clock',cutoff='2026-10-05T00:00:00.000Z',captured='2026-10-01T00:00:00.000Z';
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,processed,stage,strategy_hash) VALUES(?,'1999-01-01','1999-01-01','running','Capture clock',1,0,0,?)").bind(id,currentHash()).run();
 await insertSnapshot(id,{...base,symbol:'CAPTURED',asOf:cutoff,acquiredAt:captured}).run();
 const row=JSON.parse((await db().prepare('SELECT payload FROM fundamental_snapshots WHERE run_id=?').bind(id).first()).payload);
 assert.equal(row.asOf,captured,'a row written to a run is dated when its data was captured');assert.equal(row.acquiredAt,undefined);
 const observedAt=new Date().toISOString(),refreshed=applyNewerQuotes({...base,asOf:cutoff,acquiredAt:captured},{ticker:base.symbol,cik:base.cik,price:base.price},observedAt);
 assert.equal(refreshed.asOf,observedAt);assert.ok(!('acquiredAt' in refreshed),'a quote refresh is a new capture');
 const {compactRadarSnapshot}=await import('../../.test-build/compact-radar.mjs');
 assert.equal(compactRadarSnapshot({...base,asOf:cutoff,acquiredAt:captured}).acquiredAt,captured,'list cards carry the capture date beside the cutoff');
 await db().prepare('DELETE FROM fundamental_snapshots WHERE run_id=?').bind(id).run();await db().prepare('DELETE FROM strategy_runs WHERE id=?').bind(id).run();invalidateStateCache();
});
