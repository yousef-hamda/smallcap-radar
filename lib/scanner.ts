import {scanCapacityPaused} from './scan-capacity';
import {reconcileAcquisitionDirectory} from './directory-reconcile';
import {advanceDirectoryPublication} from './directory-rating';
import {abandonQuoteRefresh,directoryRatingId,finishedQuotesTooStale,refreshStaleQuotes} from './quote-refresh';
import { currentHash, db, ensureSchema, insertSnapshot, log } from './storage';
import { companySnapshot, consumeProviderIssues, enrichSnapshotsWithSecOpportunity, historicalMarketData, HistoricalSessionsUnavailableError, quickSymbols, universe,yahooBulkQuotes } from './providers';
import { fetchBulkFundamentals, fetchCompanyFactsFallback, needsCompanyFacts, preliminarySnapshot, type BulkFundamentals } from './bulk';
import { opportunityHistoryMetrics, completedSessionQuote, reviewShareSplits, scanEvidenceAsOf, shareReviewHistoryDays } from './research';
import { applyFinancingRisk } from './financing-risk';
import {secBulkEnabled,secBulkPresent} from './sec-bulk-client';
import {decodeHistoryCache,encodeHistoryCache,incrementalHistoryDays,mergeRecentHistory} from './history-cache';

const BATCH_SIZE = 1;
// The two-second scheduler pause between ticks is paid per batch, so a wider
// batch halves the idle time. Provider concurrency is unchanged, and no new
// wave starts after the budget, which keeps slow providers inside the lease.
const HISTORY_BATCH_SIZE = 36;
const HISTORY_WAVE_BUDGET_MS = 25_000;
const PROVIDER_CONCURRENCY = 6;
const SCORE_BATCH_SIZE = 200;
// This stage was paying a full scheduler round trip for every 12 issuers.
// Keep SEC fetch concurrency bounded in bulk.ts, while advancing a wider
// durable cursor per tick to reduce scheduler/D1 overhead between fetch waves.
const COMPANY_FACTS_BATCH_SIZE = 36;
const OPPORTUNITY_BATCH_SIZE = 8;
// With the bulk copy an issuer needs no metadata request, and its archived
// filing documents none either; most of a batch finishes from local data.
// Later waves start only within the budget, so slow live requests still end
// well inside the 90-second lease. Live SEC traffic stays under the shared
// 8 requests/second slot queue whatever the batch size.
const COMPANY_FACTS_BULK_BATCH_SIZE = 90;
const OPPORTUNITY_BULK_BATCH_SIZE = 24;
const SEC_WAVE_BUDGET_MS = 20_000;
// The durable SEC request queue caps aggregate traffic at 8 requests/sec,
// below SEC's 10 requests/sec fair-access ceiling. Use its full bounded batch
// concurrently rather than waiting through two groups of four issuer lookups.
const OPPORTUNITY_PROVIDER_CONCURRENCY = 8;

export const SCAN_SOURCE_VERSION = 'Bulk Quotes/SEC Frames + Opportunity SEC v14';
const UNIVERSE_PAGE=100;
const universePageSize=(run:any)=>run.universe==='paged-v2'?UNIVERSE_PAGE:1000;
function parseStoredBulkFundamentals(cik:number,payload:string):BulkFundamentals|null {
  try {
    const value=JSON.parse(payload);
    if(!value||typeof value!=='object'||Array.isArray(value))return null;
    for(const [key,fact] of Object.entries(value)){
      if(key==='conflicts'||key==='warnings'){if(!Array.isArray(fact))return null;continue;}
      if(!fact||typeof fact!=='object'||Number((fact as any).cik)!==cik||!Number.isFinite(Number((fact as any).val)))return null;
    }
    return value as BulkFundamentals;
  }catch{return null;}
}
async function cachedMarketHistory(payload:string):Promise<Awaited<ReturnType<typeof historicalMarketData>>|null>{
 try{
  const value:any=await decodeHistoryCache(payload);
  const validBar=(bar:any)=>{
   const date=typeof bar?.date==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(bar.date)?new Date(`${bar.date}T00:00:00Z`):null;
   const positive=(n:any)=>n==null||(typeof n==='number'&&Number.isFinite(n)&&n>0);
   if(!date||!Number.isFinite(date.getTime())||date.toISOString().slice(0,10)!==bar.date||!Number.isFinite(bar.close)||bar.close<=0
    ||!positive(bar.open)||!positive(bar.high)||!positive(bar.low)||(bar.volume!=null&&(!Number.isFinite(bar.volume)||bar.volume<0)))return false;
   return (bar.high==null||bar.high>=Math.max(bar.close,bar.open??bar.close,bar.low??bar.close))
    &&(bar.low==null||bar.low<=Math.min(bar.close,bar.open??bar.close,bar.high??bar.close));
  };
  if(!value||typeof value.source!=='string'||typeof value.url!=='string'||typeof value.retrievedAt!=='string'||typeof value.availableAt!=='string'
    ||!Array.isArray(value.history)||!value.history.length
    ||!value.history.every(validBar))return null;
  return value;
 }catch{return null;}
}
async function latestScanHistory(ticker:string){
 const prefix=`scan-history:v3:${ticker}:`;
 // `raw_cache.key` is the primary key. A LIKE prefix plus retrieved_at sort
 // scans the multi-gigabyte cache; the bounded key range narrows the lookup
 // through that index while preserving the existing retrieved_at ordering.
 return db().prepare('SELECT payload FROM raw_cache WHERE key>=? AND key<? ORDER BY retrieved_at DESC LIMIT 1').bind(prefix,`${prefix}\uffff`).first() as Promise<any>;
}
async function saveUniverse(runId:string,companies:any[],kind='candidates',pageSize=UNIVERSE_PAGE){
 const statements=[];
 for(let offset=0;offset<companies.length;offset+=pageSize)statements.push(db().prepare('INSERT OR REPLACE INTO raw_cache(key,source,retrieved_at,payload) VALUES(?,?,?,?)').bind(`universe:${runId}:${kind}:${offset/pageSize}`,'scan directory checkpoint',new Date().toISOString(),JSON.stringify(companies.slice(offset,offset+pageSize))));
 if(statements.length)await db().batch(statements);
}
async function universePage(runId:string,kind:string,index:number){const row=await db().prepare('SELECT payload FROM raw_cache WHERE key=?').bind(`universe:${runId}:${kind}:${index}`).first() as any;return row?JSON.parse(row.payload):[];}
async function runCompanies(run:any){
 if(!['paged-v1','paged-v2'].includes(run.universe))return JSON.parse(run.universe||'[]');
 if(run.stage===4){const row=await db().prepare('SELECT payload FROM raw_cache WHERE key=?').bind(`universe:${run.id}:ciks`).first() as any;return JSON.parse(row?.payload||'[]').map((cik:number)=>({cik}));}
 const count=run.stage===9?SCORE_BATCH_SIZE:run.stage===5?COMPANY_FACTS_BULK_BATCH_SIZE:run.stage===11?OPPORTUNITY_BULK_BATCH_SIZE:run.source.includes('quick')?BATCH_SIZE:HISTORY_BATCH_SIZE;
 const kind=run.stage===10?'history':run.stage===11?'opportunity':'candidates';
 const companies:any[]=[];
 const pageSize=universePageSize(run),start=Math.floor(run.offset/pageSize),end=Math.floor(Math.min(run.total-1,run.offset+count-1)/pageSize);
 for(let index=start;index<=end;index++){const page=await universePage(run.id,kind,index);for(let j=0;j<page.length;j++)companies[index*pageSize+j]=page[j];}
 return companies;
}

export function preliminaryCandidates(companies: any[]) {
  return companies.filter((company) => {
    // Do not erase a listed issuer because the quote provider omitted a price
    // or market cap. Keep it in the audit/research set; the Opportunity
    // evaluator will leave its safety status UNKNOWN until verified evidence
    // arrives. Identity, rather than a retired strategy's cap/price bands,
    // defines scan inclusion.
    return typeof company.ticker === 'string' && company.ticker.trim().length > 0;
  });
}

export function historyCandidate(snapshot: any) {
  // Fetch history for every listed scan candidate, including rows whose exact
  // security class is unresolved. Data acquisition must not silently narrow
  // the universe; the evaluator controls eligibility after identity review.
  return typeof snapshot?.symbol === 'string' && !!snapshot.symbol.trim();
}

const NOT_RATED_TYPES:Record<string,string>={warrant:'ورقة شراء (warrant)',right:'حق اكتتاب',unit:'وحدة مركبة',preferred:'سهم ممتاز'};
const HISTORY_SKIPPED='لم يُطلب تاريخ الأسعار: ';
/** Listed issues that are never rated need no price history. They stay in the
 * list with this reason; an unresolved type is still fetched. */
export const historySkipReason=(snapshot:any):string|null=>{const type=NOT_RATED_TYPES[String(snapshot?.securityType)];return type?`${HISTORY_SKIPPED}${type} لا يدخل في التقييم.`:null;};

/** Request only the missing recent bars when the cached ones still agree. */
async function scanHistory(ticker:string,now:string,lookbackDays:number):Promise<Awaited<ReturnType<typeof historicalMarketData>>>{
  const row=await latestScanHistory(ticker),cached=row?await cachedMarketHistory(row.payload):null;
  const days=cached?incrementalHistoryDays(cached,now,lookbackDays):null;
  if(days!=null&&days<lookbackDays){
    const merged=mergeRecentHistory(cached!,await historicalMarketData(ticker,now,days),now);
    if(merged)return merged;
  }
  return historicalMarketData(ticker,now,lookbackDays);
}

export const publicRun = (run: any) => ({
  ...run,
  universe: undefined,
  retry_queue: undefined,
  retryPending: JSON.parse(run.retry_queue || '[]').length,
});

export async function startScan(modeInput: unknown) {
  await ensureSchema();
  if (modeInput != null && modeInput !== 'quick' && modeInput !== 'full') throw Object.assign(new Error('نوع الفحص غير صالح'), {status:400});
  const mode = modeInput === 'quick' ? 'quick' : 'full';
  const source = `${SCAN_SOURCE_VERSION} · ${mode}`;
  const database = db();
  const activeSql = "SELECT * FROM strategy_runs WHERE strategy_hash=? AND source LIKE 'Bulk Quotes/%' AND status IN ('running','partial') AND stage<13 ORDER BY created_at DESC LIMIT 1";
  const previous = await database.prepare(activeSql).bind(currentHash()).first();
  if (previous && previous.strategy_hash === currentHash() && (previous.stage < 13 || previous.offset < previous.total || JSON.parse(previous.retry_queue || '[]').length)) return publicRun(previous);
  if(await scanCapacityPaused())throw Object.assign(new Error('تحديث البيانات متوقف مؤقتًا لحماية مساحة التخزين؛ الترتيب المحفوظ متاح.'),{status:503});
  const recent = await database.prepare('SELECT created_at FROM strategy_runs WHERE source=? ORDER BY created_at DESC LIMIT 1').bind(source).first() as any;
  if (recent && Date.now() - Date.parse(recent.created_at) < 30_000) throw Object.assign(new Error('انتظر نصف دقيقة قبل بدء فحص جديد من النوع نفسه.'), { status: 429 });

  // A single conditional INSERT serializes concurrent quick/full starts in D1.
  // No provider work runs on the user's start request; stage zero is durable.
  const id = crypto.randomUUID(), now = new Date().toISOString();
  const inserted = await database.prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,universe,strategy_hash) SELECT ?,?,?,'running',?,'[]',? WHERE NOT EXISTS(SELECT 1 FROM strategy_runs WHERE strategy_hash=? AND source LIKE 'Bulk Quotes/%' AND status IN ('running','partial') AND stage<13)").bind(id,now,now,source,currentHash(),currentHash()).run();
  return publicRun(inserted.meta.changes
    ? await database.prepare('SELECT * FROM strategy_runs WHERE id=?').bind(id).first()
    : await database.prepare(activeSql).bind(currentHash()).first());
}

async function initializeRun(run:any) {
  const database=db(), id=run.id, mode=String(run.source).includes('quick')?'quick':'full';
  try {
    const companies = await universe({skipYahoo:true});
    if (!companies.length) throw new Error('دليل الشركات المحلي فارغ');
    for (const issue of consumeProviderIssues()) await log(id, 'providers', issue);
    const universeTotal = companies.length;
    const quoteCoverage = companies.filter((company: any) => Number.isFinite(company.price) && Number.isFinite(company.marketCap)).length;
    const directory=mode==='quick'?companies.filter((c:any)=>quickSymbols.includes(c.ticker)):companies;
    await saveUniverse(id,directory,'quotes');
    await database.prepare("UPDATE strategy_runs SET directory_version=1,universe='paged-v2',total=?,universe_total=?,quote_coverage=?,stage=1,offset=0,lease_until=0,retry_queue='[]',error=NULL,updated_at=? WHERE id=?").bind(directory.length, universeTotal, quoteCoverage, new Date().toISOString(), id).run();
    await log(id, 'universe', `Loaded ${universeTotal} directory rows (${mode}); quotes will be checkpointed in groups of ${UNIVERSE_PAGE}.`);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'تعذّر تجهيز دليل الشركات';
    const attempt=Number(JSON.parse(run.retry_queue||'[]')[0]?.attempt||0)+1;
    await database.prepare('UPDATE strategy_runs SET status=?,error=?,retry_queue=?,lease_until=0,updated_at=? WHERE id=?').bind(attempt>=3?'failed':'running',message,attempt>=3?'[]':JSON.stringify([{stage:0,attempt}]),new Date().toISOString(),id).run();
    await log(id,'universe',`Attempt ${attempt}: ${message}`);
  }
  const updated=await database.prepare('SELECT * FROM strategy_runs WHERE id=?').bind(id).first();
  return {run:publicRun(updated),done:updated.status==='failed'};
}

export async function processScanBatch(runId: string) {
  await ensureSchema();
  const database = db();
  let run: any = await database.prepare('SELECT * FROM strategy_runs WHERE id=?').bind(runId).first();
  if (!run) throw Object.assign(new Error('الفحص غير موجود'), { status: 404 });
  if (run.strategy_hash !== currentHash()) throw Object.assign(new Error('تغيرت الاستراتيجية. ابدأ فحصًا جديدًا.'), { status: 409 });
  const initialQueue = JSON.parse(run.retry_queue || '[]');
  if ((run.stage >= 13 && run.offset >= run.total && !initialQueue.length) || !['running', 'partial'].includes(run.status)) return { run: publicRun(run), done: true };

  if(await scanCapacityPaused())return {run:publicRun(run),done:false,pausedForCapacity:true};
  const lock = await database.prepare("UPDATE strategy_runs SET lease_until=?,status='running' WHERE id=? AND lease_until<? AND offset=? AND stage=? AND retry_queue=?").bind(Date.now() + 90_000, run.id, Date.now(), run.offset, run.stage, run.retry_queue).run();
  if (!lock.meta.changes) return { run: publicRun(run), done: false, busy: true };

  if(run.stage===0)return initializeRun(run);

  try{if(await reconcileAcquisitionDirectory(run))return {run:publicRun(await database.prepare('SELECT * FROM strategy_runs WHERE id=?').bind(run.id).first()),done:false};}
  catch(error){return failDirectoryCheckpoint(run,initialQueue,error);}

  if(run.stage===1&&run.universe==='paged-v1'){
    const records=[];
    for(let page=0;page<Math.ceil(run.total/1000);page++)records.push(...await universePage(run.id,'quotes',page));
    if(records.length!==Number(run.total))return failDirectoryCheckpoint(run,initialQueue,Error('Legacy quote directory checkpoint is missing listings'));
    const prefix=`universe:${run.id}:quotes:`,writes=[database.prepare('DELETE FROM raw_cache WHERE key>=? AND key<?').bind(prefix,prefix+'\uffff')];
    for(let offset=0;offset<records.length;offset+=UNIVERSE_PAGE)writes.push(database.prepare('INSERT INTO raw_cache(key,source,retrieved_at,payload) VALUES(?,?,?,?)').bind(`universe:${run.id}:quotes:${offset/UNIVERSE_PAGE}`,'converted bounded quote directory',new Date().toISOString(),JSON.stringify(records.slice(offset,offset+UNIVERSE_PAGE))));
    writes.push(database.prepare("UPDATE strategy_runs SET universe='paged-v2',lease_until=0 WHERE id=?").bind(run.id));await database.batch(writes);
    return {run:publicRun(await database.prepare('SELECT * FROM strategy_runs WHERE id=?').bind(run.id).first()),done:false};
  }

  // Only after the quote stage: an early list built before it would repeat the
  // previous run's prices under a new date.
  if(!String(run.source).includes('quick')&&run.universe==='paged-v2'&&run.stage>=4&&run.stage<13){
    const unchanged=async(extra:Record<string,unknown>)=>{await database.prepare('UPDATE strategy_runs SET lease_until=0 WHERE id=?').bind(run.id).run();return {run:publicRun(run),done:false,...extra};};
    let capturedAt:string|undefined;
    try{
      const started=Date.now(),quoteRefresh=await refreshStaleQuotes(run,universePageSize(run));
      if(!quoteRefresh.done||Date.now()-started>10_000)return unchanged({quoteRefresh:quoteRefresh.state});
      capturedAt=quoteRefresh.state?.capturedAt;
    }catch(error){
      // Missing quote pages cannot be refreshed; the saved quotes keep their dates.
      await abandonQuoteRefresh(run.id);
      await log(run.id,'quotes',`Quote refresh failed: ${error instanceof Error?error.message:'unknown error'}`);
    }
    const started=Date.now(),ratingPublication=await advanceDirectoryPublication(run,universePageSize(run),capturedAt);
    if(!ratingPublication.done||Date.now()-started>10_000)return unchanged({ratingPublication});
  }

  if(run.stage===1){
    const pageSize=universePageSize(run),index=Math.floor(run.offset/pageSize);
    const entries=await universePage(run.id,'quotes',index);
    const quoted=await yahooBulkQuotes(entries);
    await database.prepare('UPDATE raw_cache SET payload=?,retrieved_at=? WHERE key=?').bind(JSON.stringify(quoted),new Date().toISOString(),`universe:${run.id}:quotes:${index}`).run();
    for(const issue of consumeProviderIssues())await log(run.id,'quotes',issue);
    const offset=run.offset+entries.length;
    if(!entries.length&&run.offset<run.total){
      const attempt=Number(initialQueue[0]?.attempt||0)+1,message='ملف تقدم دليل السوق مفقود؛ تعذّر استئناف صفحة الأسعار.';
      await database.prepare('UPDATE strategy_runs SET status=?,error=?,retry_queue=?,lease_until=0,updated_at=? WHERE id=?').bind(attempt>=3?'failed':'running',message,attempt>=3?'[]':JSON.stringify([{stage:1,attempt}]),new Date().toISOString(),run.id).run();
      await log(run.id,'quotes',`Attempt ${attempt}: ${message}`);
      const updated=await database.prepare('SELECT * FROM strategy_runs WHERE id=?').bind(run.id).first();
      return {run:publicRun(updated),done:attempt>=3};
    }
    if(offset>=run.total){
      const all=[];for(let page=0;page<Math.ceil(run.total/pageSize);page++)all.push(...await universePage(run.id,'quotes',page));
      const candidates=String(run.source).includes('quick')?all.filter((c:any)=>quickSymbols.includes(c.ticker)):preliminaryCandidates(all);
      await saveUniverse(run.id,candidates,'candidates',pageSize);
      await database.prepare('INSERT OR REPLACE INTO raw_cache(key,source,retrieved_at,payload) VALUES(?,?,?,?)').bind(`universe:${run.id}:ciks`,'candidate CIK checkpoint',new Date().toISOString(),JSON.stringify([...new Set(candidates.map((c:any)=>Number(c.cik)).filter(cik=>Number.isSafeInteger(cik)&&cik>0))])).run();
      await database.prepare("UPDATE strategy_runs SET total=?,screened_out=?,quote_coverage=?,stage=?,offset=0,lease_until=0,retry_queue='[]',updated_at=? WHERE id=?").bind(candidates.length,run.universe_total-candidates.length,all.filter((c:any)=>Number.isFinite(c.price)&&Number.isFinite(c.marketCap)).length,String(run.source).includes('quick')?3:4,new Date().toISOString(),run.id).run();
    }else await database.prepare("UPDATE strategy_runs SET offset=?,lease_until=0,retry_queue='[]',updated_at=? WHERE id=?").bind(offset,new Date().toISOString(),run.id).run();
    return {run:publicRun(await database.prepare('SELECT * FROM strategy_runs WHERE id=?').bind(run.id).first()),done:false};
  }

  const companies = await runCompanies(run);
  const isQuick = String(run.source).includes('quick');

  if (!isQuick && run.stage === 4) {
    try {
      if(!companies.length&&run.total>0)throw Error('ملف CIK المرشحين مفقود؛ لا يمكن اعتبار SEC مكتملًا.');
      const previousRows=(await database.prepare('SELECT cik,payload FROM bulk_fundamentals WHERE run_id=?').bind(run.id).all()).results as any[];
      const initial=new Map<number,BulkFundamentals>(),corruptCiks:number[]=[];
      for(const row of previousRows){const cik=Number(row.cik),parsed=parseStoredBulkFundamentals(cik,row.payload);if(parsed)initial.set(cik,parsed);else corruptCiks.push(cik);}
      if(corruptCiks.length){const deletes=corruptCiks.map(cik=>database.prepare('DELETE FROM bulk_fundamentals WHERE run_id=? AND cik=?').bind(run.id,cik));for(let index=0;index<deletes.length;index+=75)await database.batch(deletes.slice(index,index+75));await log(run.id,'sec_frames',`Discarded ${corruptCiks.length} malformed or CIK-mismatched saved issuer row(s); bounded Frames acquisition will rebuild them.`);}
      const bulk = await fetchBulkFundamentals(companies.map((company: any) => Number(company.cik)),new Date(),{offset:run.offset,limit:4,initial});
      const statements = bulk.changed.map(cik=>database.prepare('INSERT OR REPLACE INTO bulk_fundamentals(run_id,cik,payload) VALUES(?,?,?)').bind(run.id,cik,JSON.stringify(bulk.fundamentals.get(cik))));
      for (let index = 0; index < statements.length; index += 75) await database.batch(statements.slice(index, index + 75));
      const pageRequests = bulk.success + bulk.failed + bulk.optionalSuccess + bulk.optionalFailed;
      const effectiveRequests = Number(run.sec_requests||0) + pageRequests;
      const effectiveSuccess = Number(run.sec_success||0)+bulk.success+bulk.optionalSuccess;
      const effectiveFailed = Number(run.sec_failed||0)+bulk.failed+bulk.optionalFailed;
      const error = effectiveFailed ? `SEC Frames: ${effectiveSuccess}/${effectiveRequests} طلبًا ناجحًا. ${bulk.errors.join('؛ ')||run.error||''}` : '';
      const frameFailures=bulk.failed+bulk.optionalFailed;
      const transientFrameFailure=bulk.errors.some(message=>!(/HTTP (?:400|401|403|404|405|410)\b/.test(message)));
      const retryCount=Number(run.frames_retry_count||0);
      const retryPage=frameFailures>0&&transientFrameFailure&&retryCount<2;
      const nextStage=retryPage?4:bulk.done?(run.total?5:9):4;
      const nextOffset=retryPage?Number(run.offset):bulk.done?0:bulk.nextOffset;
      const nextRetryCount=retryPage?retryCount+1:0;
      await database.prepare("UPDATE strategy_runs SET stage=?,offset=?,frames_retry_count=?,processed=0,sec_requests=?,sec_success=?,sec_failed=?,fundamental_coverage=?,error=?,updated_at=?,lease_until=0,retry_queue='[]' WHERE id=?").bind(nextStage,nextOffset,nextRetryCount,effectiveRequests,effectiveSuccess,effectiveFailed,bulk.fundamentals.size,error.slice(0,4000),new Date().toISOString(),run.id).run();
      await log(run.id, 'sec_frames', `SEC Frames baseline ${effectiveSuccess}/${effectiveRequests}; optional IFRS ${bulk.optionalSuccess}/${bulk.optionalRequests}; coverage ${bulk.fundamentals.size}/${companies.length}; annual ${bulk.annual}; instant ${bulk.instant}; source ${bulk.fallbackUsed ? 'bundled official dated snapshot' : 'live API'}${retryPage?`; retrying failed frame page (${nextRetryCount}/2)`:bulk.done && run.total ? '؛ ستبدأ الآن استعادة Company Facts للحقول الناقصة' : ''}`);
      run = await database.prepare('SELECT * FROM strategy_runs WHERE id=?').bind(run.id).first();
      return { run: publicRun(run), done: false };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'SEC Frames stage failed';
      const attempt=Number(initialQueue[0]?.attempt||0)+1;
      // Exhausted SEC attempts still evaluate the quotes as UNKNOWN and retain
      // companies, rather than trapping the background baton on this stage.
      await database.prepare("UPDATE strategy_runs SET status='running',stage=?,offset=?,sec_failed=MAX(sec_failed,1),error=?,updated_at=?,lease_until=0,retry_queue=? WHERE id=?").bind(attempt>=3?9:4,attempt>=3?0:run.offset,message,new Date().toISOString(),attempt>=3?'[]':JSON.stringify([{stage:4,attempt}]),run.id).run();
      await log(run.id, 'sec_frames', message);
      run = await database.prepare('SELECT * FROM strategy_runs WHERE id=?').bind(run.id).first();
      return { run: publicRun(run), done: false };
    }
  }

  if (!isQuick && run.stage === 5) {
    const queuedCiks = new Set<number>();
    const queue = JSON.parse(run.retry_queue || '[]').filter((job: any) => {
      const cik = Number(job.company?.cik);
      if (!Number.isSafeInteger(cik) || cik <= 0 || queuedCiks.has(cik)) return false;
      queuedCiks.add(cik);
      return true;
    });
    const retrying = run.offset >= run.total;
    let width = COMPANY_FACTS_BATCH_SIZE;
    if (!retrying && secBulkEnabled()) {
      // Widen the cursor while at most the usual number of issuers would still
      // need a live request, so a tick never takes longer than it did before.
      const window = companies.slice(run.offset, run.offset + COMPANY_FACTS_BULK_BATCH_SIZE);
      const present = await secBulkPresent('companyfacts', [...new Set<number>(window.map((company: any) => Number(company?.cik)).filter((cik: number) => Number.isSafeInteger(cik) && cik > 0))]);
      if (present) {
        const live = new Set<number>(); width = 0;
        for (const company of window) { const cik = Number(company?.cik); if (Number.isSafeInteger(cik) && cik > 0 && !present.has(cik) && !live.has(cik)) { if (live.size >= COMPANY_FACTS_BATCH_SIZE) break; live.add(cik); } width++; }
        width = Math.max(1, width);
      }
    }
    const cursorEnd = Math.min(run.total, run.offset + width);
    const listingJobs = retrying ? queue.slice(0, COMPANY_FACTS_BATCH_SIZE) : companies.slice(run.offset, cursorEnd).map((company: any) => ({ company, attempt: 0 }));
    const jobs: any[] = [];
    const batchJobCiks = new Set<number>();
    for (const job of listingJobs) {
      const cik = Number(job.company?.cik);
      if (!Number.isSafeInteger(cik) || cik <= 0 || batchJobCiks.has(cik)) continue;
      batchJobCiks.add(cik);
      jobs.push(job);
    }
    const remaining = retrying ? queue.slice(COMPANY_FACTS_BATCH_SIZE) : queue;
    const rawJobCiks: number[] = jobs.map((job: any) => Number(job.company?.cik)).filter((cik: number) => Number.isSafeInteger(cik) && cik > 0);
    const jobCiks = [...new Set<number>(rawJobCiks)];
    const [savedRows, outcomeRows, coverageRow] = await Promise.all([
      jobCiks.length
        ? database.prepare(`SELECT cik,payload FROM bulk_fundamentals WHERE run_id=? AND cik IN (${jobCiks.map(() => '?').join(',')})`).bind(run.id, ...jobCiks).all()
        : Promise.resolve({ results: [] }),
      jobCiks.length
        ? database.prepare(`SELECT cik,state,attempt,last_error FROM company_facts_outcomes WHERE run_id=? AND cik IN (${jobCiks.map(() => '?').join(',')})`).bind(run.id, ...jobCiks).all()
        : Promise.resolve({ results: [] }),
      database.prepare('SELECT COUNT(*) AS count FROM bulk_fundamentals WHERE run_id=?').bind(run.id).first() as Promise<any>,
    ]);
    const facts = new Map<number, BulkFundamentals>(),corruptCiks:number[]=[];
    for(const row of savedRows.results as any[]){const cik=Number(row.cik),parsed=parseStoredBulkFundamentals(cik,row.payload);if(parsed)facts.set(cik,parsed);else corruptCiks.push(cik);}
    const outcomesByCik = new Map<number, any>((outcomeRows.results as any[]).map((row) => [Number(row.cik), row]));
    // A retrying slice is removed from `remaining` while it is being processed,
    // so only jobs outside that slice should suppress enqueueing a new retry.
    // During cursor traversal every queued retry must still suppress a later
    // duplicate listing from bypassing the queue.
    const queuedRetryCiks = new Set((retrying ? remaining : queue).map((job: any) => Number(job.company?.cik)).filter((cik: number) => Number.isSafeInteger(cik) && cik > 0));
    if(corruptCiks.length){
      await database.batch(corruptCiks.flatMap(cik=>[
        database.prepare('DELETE FROM bulk_fundamentals WHERE run_id=? AND cik=?').bind(run.id,cik),
        database.prepare('DELETE FROM company_facts_outcomes WHERE run_id=? AND cik=?').bind(run.id,cik),
      ]));
      for(const cik of corruptCiks)outcomesByCik.delete(cik);
      await log(run.id,'sec_companyfacts',`Discarded ${corruptCiks.length} malformed or CIK-mismatched saved issuer row(s); refetching those CIKs.`);
    }
    const candidates: number[] = jobCiks.filter((cik: number) => needsCompanyFacts(facts.get(cik)) && (retrying ? (!outcomesByCik.has(cik) || outcomesByCik.get(cik)?.state === 'retryable_failure') : (!outcomesByCik.has(cik) && !queuedRetryCiks.has(cik))));
    const fallback = candidates.length ? await fetchCompanyFactsFallback([...new Set(candidates)], new Date(), facts) : { fundamentals: facts, changed: [], requests: 0, success: 0, empty: 0, failed: 0, failedCiks: [], retryableFailedCiks: [], failures: [], errors: [] };
    const retryableFailedSet = new Set(fallback.retryableFailedCiks);
    const candidateSet = new Set(candidates);
    const retryAttempts = new Map<number, number>();
    for (const job of jobs) {
      const cik = Number(job.company?.cik);
      if (candidateSet.has(cik)) retryAttempts.set(cik, Number(job.attempt || 0));
      if (retryableFailedSet.has(cik) && job.attempt < 2 && !queuedRetryCiks.has(cik)) {
        remaining.push({ ...job, attempt: job.attempt + 1 });
        queuedRetryCiks.add(cik);
      }
    }
    const statements = fallback.changed.map((cik) => database.prepare('INSERT OR REPLACE INTO bulk_fundamentals(run_id,cik,payload) VALUES(?,?,?)').bind(run.id, cik, JSON.stringify(fallback.fundamentals.get(cik))));
    const failuresByCik = new Map(fallback.failures.map((failure) => [failure.cik,failure]));
    for (const cik of candidates) {
      const attempt = retryAttempts.get(cik) ?? 0;
      const fact = fallback.fundamentals.get(cik);
      const failure = failuresByCik.get(cik);
      const state = failure
        ? retryableFailedSet.has(cik) ? (attempt < 2 ? 'retryable_failure' : 'retry_exhausted') : 'permanent_failure'
        : !fact ? 'empty' : needsCompanyFacts(fact) ? 'incomplete' : 'complete';
      const error = failure?.message.slice(0, 1000) ?? null;
      statements.push(database.prepare('INSERT INTO company_facts_outcomes(run_id,cik,state,attempt,last_error,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(run_id,cik) DO UPDATE SET state=excluded.state,attempt=excluded.attempt,last_error=excluded.last_error,updated_at=excluded.updated_at').bind(run.id,cik,state,attempt,error,new Date().toISOString()));
    }
    for (let index = 0; index < statements.length; index += 75) await database.batch(statements.slice(index, index + 75));
    const nextOffset = retrying ? run.offset : cursorEnd;
    const done = nextOffset >= run.total && remaining.length === 0;
    const nextError = fallback.failed ? `SEC Company Facts: ${fallback.success}/${fallback.requests} طلبًا ناجحًا${fallback.empty ? `، ${fallback.empty} دون حقائق معيارية قابلة للاستخدام` : ''}. ${fallback.errors.join('؛ ')||run.error||''}` : run.error;
    const coverage = Math.max(0,Number(coverageRow?.count ?? 0)-corruptCiks.length) + fallback.changed.filter((cik) => !facts.has(cik)).length;
    await database.prepare("UPDATE strategy_runs SET stage=?,offset=?,processed=0,sec_requests=?,sec_success=?,sec_failed=?,fundamental_coverage=?,error=?,updated_at=?,lease_until=0,retry_queue=? WHERE id=?").bind(done?9:5,done?0:nextOffset,Number(run.sec_requests||0)+fallback.requests,Number(run.sec_success||0)+fallback.success,Number(run.sec_failed||0)+fallback.failed,coverage,(nextError||'').slice(0,4000),new Date().toISOString(),JSON.stringify(remaining),run.id).run();
    await log(run.id, 'sec_companyfacts', `استعادة Company Facts: ${fallback.success}/${fallback.requests} طلبًا؛ ${fallback.empty} بلا حقائق معيارية؛ ${fallback.failed} فشل؛ تغطية حقائق المُصدرين ${coverage}/${run.total}${done ? '؛ اكتملت مرحلة الاستعادة' : ''}`);
    run = await database.prepare('SELECT * FROM strategy_runs WHERE id=?').bind(run.id).first();
    return { run: publicRun(run), done: false };
  }

  if (!isQuick && run.stage === 9) {
    // Read only this batch's issuers. Loading every saved issuer on each of ~40
    // ticks parsed the whole table again each time.
    const batchCiks=[...new Set<number>(companies.slice(run.offset,run.offset+SCORE_BATCH_SIZE).map((company:any)=>Number(company.cik)).filter((cik:number)=>Number.isSafeInteger(cik)&&cik>0))],rows:any[]=[];
    for(let index=0;index<batchCiks.length;index+=90){const ciks=batchCiks.slice(index,index+90);rows.push(...(await database.prepare(`SELECT cik,payload FROM bulk_fundamentals WHERE run_id=? AND cik IN (${ciks.map(()=>'?').join(',')})`).bind(run.id,...ciks).all()).results as any[]);}
    const facts = new Map<number, BulkFundamentals>(),corruptCiks:number[]=[];
    for(const row of rows){const cik=Number(row.cik),parsed=parseStoredBulkFundamentals(cik,row.payload);if(parsed)facts.set(cik,parsed);else corruptCiks.push(cik);}
    if(corruptCiks.length){
      const deletes=corruptCiks.map(cik=>database.prepare('DELETE FROM bulk_fundamentals WHERE run_id=? AND cik=?').bind(run.id,cik));for(let index=0;index<deletes.length;index+=75)await database.batch(deletes.slice(index,index+75));
      const message=`Discarded ${corruptCiks.length} malformed or CIK-mismatched saved issuer row(s) during scoring; those issuers are scored with missing-data coverage.`;
      await database.prepare("UPDATE strategy_runs SET failed=failed+?,error=?,updated_at=? WHERE id=?").bind(corruptCiks.length,[run.error,message].filter(Boolean).join(' ').slice(0,4000),new Date().toISOString(),run.id).run();
      await log(run.id,'sec_frames',message);
      run.failed=Number(run.failed||0)+corruptCiks.length;
    }
    const entries = companies.slice(run.offset, run.offset + SCORE_BATCH_SIZE);
    const now = new Date().toISOString();
    const snapshots:{company:any;snapshot:ReturnType<typeof preliminarySnapshot>}[]=entries.map((company:any)=>({company,snapshot:preliminarySnapshot(company,facts.get(Number(company.cik)),now)}));
    const writes = snapshots.map(({snapshot}:{snapshot:ReturnType<typeof preliminarySnapshot>}) => insertSnapshot(run.id,snapshot));
    const historyCandidates=snapshots.filter(({snapshot}:{snapshot:ReturnType<typeof preliminarySnapshot>})=>historyCandidate(snapshot)).map(({company}:{company:any})=>company);
    writes.push(database.prepare('INSERT OR REPLACE INTO raw_cache(key,source,retrieved_at,payload) VALUES(?,?,?,?)').bind(`universe:${run.id}:history-candidate:${Math.floor(run.offset/SCORE_BATCH_SIZE)}`,'scan history candidate checkpoint',now,JSON.stringify(historyCandidates)));
    const offset = run.offset + entries.length;
    const done = offset >= run.total;
    // A full run needs one additional, bounded history pass before it is
    // complete. The bulk snapshot intentionally does not pretend to contain
    // long-history indicators, so eligible common shares are enriched with bars.
    if(!done)writes.push(database.prepare("UPDATE strategy_runs SET offset=?,processed=?,stage=9,status='running',updated_at=?,lease_until=0 WHERE id=?").bind(offset,offset,now,run.id));
    for (let index = 0; index < writes.length; index += 75) await database.batch(writes.slice(index, index + 75));
    if(done){
      const history=[];
      for(let page=0;page<Math.ceil(run.total/SCORE_BATCH_SIZE);page++){
        const row=await database.prepare('SELECT payload FROM raw_cache WHERE key=?').bind(`universe:${run.id}:history-candidate:${page}`).first() as any;
        if(row)history.push(...JSON.parse(row.payload));
      }
      await saveUniverse(run.id,history,'history',universePageSize(run));
      await database.prepare("UPDATE strategy_runs SET total=?,offset=0,processed=?,stage=10,status='running',updated_at=?,lease_until=0 WHERE id=?").bind(history.length,history.length,now,run.id).run();
      await log(run.id,'history',`History requests reduced from ${offset} screened rows to ${history.length} candidates.`);
    }
    run = await database.prepare('SELECT * FROM strategy_runs WHERE id=?').bind(run.id).first();
    return { run: publicRun(run), done: false };
  }

  if (!isQuick && run.stage === 10) {
    const retrying=run.offset>=run.total;
    const queue=JSON.parse(run.retry_queue||'[]');
    const jobs=retrying?queue.slice(0,HISTORY_BATCH_SIZE):companies.slice(run.offset,run.offset+HISTORY_BATCH_SIZE).map((company:any)=>({company,attempt:0}));
    const remaining=retrying?queue.slice(HISTORY_BATCH_SIZE):queue;
    let entries=jobs.map((job:any)=>job.company);
    const started=Date.now();
    const now = new Date().toISOString();
    const benchmarkKey=`scan-history:v3:SPY:${now.slice(0,10)}`;
    let benchmark:Awaited<ReturnType<typeof historicalMarketData>>|null=null;
    try {
      const cachedBenchmark=await database.prepare('SELECT retrieved_at,payload FROM raw_cache WHERE key=?').bind(benchmarkKey).first() as any;
      benchmark=cachedBenchmark&&Date.now()-Date.parse(cachedBenchmark.retrieved_at)<24*60*60_000
        ?await cachedMarketHistory(cachedBenchmark.payload)
        :await historicalMarketData('SPY',now,550);
      if(!benchmark)benchmark=await historicalMarketData('SPY',now,550);
      if(benchmark&&(!cachedBenchmark||cachedBenchmark.retrieved_at!==benchmark.retrievedAt))await database.prepare('INSERT OR REPLACE INTO raw_cache(key,source,retrieved_at,payload) VALUES(?,?,?,?)').bind(benchmarkKey,benchmark.source,benchmark.retrievedAt,await encodeHistoryCache(benchmark)).run();
    } catch(error) { await log(run.id,'history',`SPY benchmark history unavailable for this run: ${error instanceof Error?error.message:'provider request failed'}`); }
    const writes: any[] = [];
    const rows=entries.length?(await database.prepare(`SELECT symbol,payload FROM fundamental_snapshots WHERE run_id=? AND symbol IN (${entries.map(()=>'?').join(',')})`).bind(run.id,...entries.map((c:any)=>c.ticker)).all()).results:[];
    const bySymbol=new Map<string,any>(rows.map((row:any)=>[row.symbol,row]));
    const outcomes:any[]=[];
    for(let start=0;start<entries.length&&(start===0||Date.now()-started<HISTORY_WAVE_BUDGET_MS);start+=PROVIDER_CONCURRENCY)outcomes.push(...await Promise.all(entries.slice(start,start+PROVIDER_CONCURRENCY).map(async (company: any) => {
      const row = bySymbol.get(company.ticker);
      if (!row) {await log(run.id,'history',`${company.ticker}: snapshot missing`);return {company,failed:true,retryable:false};}
      let snapshot = JSON.parse(row.payload);
      if (!historyCandidate(snapshot)) return { snapshot, company, skipped: true };
      snapshot.dataIssues=(snapshot.dataIssues??[]).filter((issue:string)=>!issue.startsWith('تعذّر تحميل تاريخ'));
      const skipReason=historySkipReason(snapshot);
      if(skipReason){snapshot.dataIssues=[...snapshot.dataIssues.filter((issue:string)=>!issue.startsWith(HISTORY_SKIPPED)),skipReason];return {snapshot,company};}
      const cacheKey=`scan-history:v3:${company.ticker}:${now.slice(0,10)}`;
      let retryable=true;
      try {
        const cached=await database.prepare('SELECT retrieved_at,payload FROM raw_cache WHERE key=?').bind(cacheKey).first() as any;
        const lookbackDays=shareReviewHistoryDays(snapshot,now);
        const cachedHistory=cached&&Date.parse(now)-Date.parse(cached.retrieved_at)<24*60*60_000?await cachedMarketHistory(cached.payload):null;
        const reusable=cachedHistory&&(lookbackDays===550||(cachedHistory.requestedLookbackDays??550)>=lookbackDays);
        const historical:Awaited<ReturnType<typeof historicalMarketData>>=reusable?cachedHistory:await scanHistory(company.ticker,now,lookbackDays);
        if(!reusable){
          // Stage 11 needs only recent bars. Keep the full split-event response
          // and its original coverage date, but avoid storing years of extra
          // daily rows on the constrained SQLite volume.
          const compactHistory=lookbackDays>550?historical.history.filter(bar=>Date.parse(bar.date)>=Date.parse(now)-550*86_400_000):historical.history;
          const compact={...historical,history:compactHistory,splitReviewCoverageStart:historical.splitReviewCoverageStart??historical.history[0]?.date,requestedLookbackDays:Math.max(lookbackDays,historical.requestedLookbackDays??0)};
          await database.prepare('INSERT OR REPLACE INTO raw_cache(key,source,retrieved_at,payload) VALUES(?,?,?,?)').bind(cacheKey,historical.source,historical.retrievedAt,await encodeHistoryCache(compact)).run();
        }
        const history = historical.history.filter((bar): bar is typeof bar & { close: number } => Number.isFinite(bar.close));
        const metrics = opportunityHistoryMetrics(history, now);
        // The historical observations were retrieved after the bulk row was
        // created; advance the snapshot timestamp so provenance/freshness do
        // not incorrectly label these newer facts as future data. A history
        // fetched during this stage is newer than the stage clock; an earlier
        // asOf made the split review reject its own evidence as future data, so
        // dilution was almost never observed.
        snapshot.asOf = scanEvidenceAsOf(now, historical.retrievedAt);
        const last = history.at(-1);
        const historyEvidence={source:historical.source,url:historical.url,retrievedAt:historical.retrievedAt,availableAt:historical.availableAt,periodEnd:last?.date??now.slice(0,10),...(historical.meta?.currency?{currency:String(historical.meta.currency)}:{}),confidence:'medium' as const,rightsStatus:'unknown' as const};
        const splitAdjustedHistory=historyEvidence.source.startsWith('Yahoo Finance chart API · split-adjusted daily history');
        for (const key of ['return12m','low52w','high52w','ma30w'] as const) {
          snapshot[key] = null;
          delete snapshot.provenance[key];
        }
        const session=completedSessionQuote(history,now);
        if(session){
          snapshot.price=session.price;
          snapshot.dailyChange=session.dailyChange;
          snapshot.provenance.price={...historyEvidence,periodEnd:session.periodEnd,tag:'last completed session close'};
          snapshot.provenance.dailyChange={...historyEvidence,periodEnd:session.periodEnd,tag:'last completed close / previous completed close - 1'};
        }
        snapshot=reviewShareSplits(snapshot,historical.splits,historical.splitReviewCoverageStart??history[0]?.date??'',last?.date??'',historyEvidence);
        snapshot=applyFinancingRisk(snapshot);
        if (splitAdjustedHistory) {
          if (metrics.return12m != null) {
            snapshot.return12m = metrics.return12m;
            snapshot.provenance.return12m = { ...historyEvidence,tag:'12-month return' };
          }
          if (metrics.low52w != null) {
            snapshot.low52w = metrics.low52w;
            snapshot.provenance.low52w = { ...historyEvidence,tag:'52-week low' };
          }
          const yearBars = history.filter(bar => Date.parse(bar.date) >= Date.parse(now) - 365 * 86_400_000);
          if (yearBars.length >= 240) {
            snapshot.high52w = Math.max(...yearBars.map(bar => bar.high ?? bar.close));
            snapshot.provenance.high52w = { ...historyEvidence,tag:'52-week high' };
          }
          if (metrics.ma30w != null) {
            snapshot.ma30w = metrics.ma30w;
            snapshot.provenance.ma30w = { ...historyEvidence,tag:'30 completed weekly closes' };
          }
        } else {
          snapshot.dataIssues = [...(snapshot.dataIssues ?? []), 'لم تُحتسب مؤشرات التاريخ السنوي لأن مصدر التاريخ لا يثبت ضبط الانقسامات.'];
        }
        if (splitAdjustedHistory && metrics.ma30w == null) {
          snapshot.dataIssues = [...(snapshot.dataIssues ?? []), 'لم تتوفر 30 أسبوعاً متواصلاً صالحاً لحساب MA30W.'];
        }
        const dollarVolumes = history.slice(-20).map(bar => Number.isFinite(bar.volume) && bar.volume! >= 0 ? bar.close * bar.volume! : Number.NaN).filter(Number.isFinite).sort((a, b) => a - b);
        if (dollarVolumes.length === 20) {
          snapshot.medianDollarVolume20d = (dollarVolumes[9] + dollarVolumes[10]) / 2;
          snapshot.liquidityReviewed = true;
          snapshot.provenance.medianDollarVolume20d = { ...historyEvidence,tag:'20-session median dollar volume' };
        } else {
          snapshot.dataIssues = [...(snapshot.dataIssues ?? []), 'لا تتوفر 20 جلسة مكتملة مع السعر والحجم لحساب وسيط السيولة.'];
        }
        // Keep the durable screening row compact. Full bars remain available
        // through /api/company and are fetched on demand for the chart.
      } catch (error) {
        retryable=!(error instanceof HistoricalSessionsUnavailableError);
        snapshot.dataIssues = [...(snapshot.dataIssues ?? []), `تعذّر تحميل تاريخ الارتداد: ${error instanceof Error ? error.message : 'خطأ غير معروف'}`];
        await log(run.id,'history',`${company.ticker}: ${snapshot.dataIssues.at(-1)}`);
      }
      const failed=snapshot.dataIssues?.some((issue: string) => issue.startsWith('تعذّر تحميل تاريخ')) === true;
      return { snapshot, company, failed, retryable, cacheKey: failed ? undefined : cacheKey };
    })));
    // Listings whose wave did not start stay queued for the next tick.
    if(retrying)remaining.unshift(...jobs.slice(outcomes.length));
    entries=entries.slice(0,outcomes.length);
    const historyFailed = outcomes.filter(outcome => outcome?.failed).length;
    for (const [index,outcome] of outcomes.entries()) {
      if(outcome.snapshot&&!outcome.skipped)writes.push(insertSnapshot(run.id,outcome.snapshot));
      // The current-day cache is the only dated history row read by a new
      // scan. Issuer enrichment reads the latest row for this ticker. Keep
      // that row and reclaim older daily copies before the next scan grows
      // the persistent SQLite volume again.
      if(outcome.cacheKey){
        const prefix=`scan-history:v3:${outcome.company.ticker}:`;
        writes.push(database.prepare('DELETE FROM raw_cache WHERE key>=? AND key<? AND key<>?').bind(prefix,`${prefix}\uffff`,outcome.cacheKey));
      }
      if(outcome.failed&&outcome.retryable!==false&&jobs[index].attempt<2)remaining.push({...jobs[index],attempt:jobs[index].attempt+1});
    }
    const offset = retrying?run.offset:run.offset + entries.length;
    const done = offset >= run.total && remaining.length===0;
    const totalFailed = retrying?Math.max(0,Number(run.failed||0)-(entries.length-historyFailed)):Number(run.failed||0)+historyFailed;
    if(done){
      await database.batch(writes);
      const savedRows=(await database.prepare("SELECT symbol,json_extract(payload,'$.cik') AS cik FROM fundamental_snapshots WHERE run_id=?").bind(run.id).all()).results as any[];
      const historyUniverse:any[]=[];
      for(let page=0;page<Math.ceil(run.total/universePageSize(run));page++)historyUniverse.push(...await universePage(run.id,'history',page));
      const companyBySymbol = new Map<string, any>(historyUniverse.map((company:any)=>[company.ticker,company]));
      const researchByCik = new Map<number, { cik: number; ticker: string; tickers: string[] }>();
      let researchListingCount = 0;
      for (const row of savedRows) {
        const cik = Number(row.cik);
        const company = companyBySymbol.get(row.symbol);
        const issuerLinkedListing = Number.isSafeInteger(cik) && cik > 0;
        // Attempt issuer-level financial acquisition before market-data safety
        // screening. Missing quotes/capitalization and low liquidity should
        // block ranking, not silently suppress filing research.
        if (!issuerLinkedListing || !company) continue;
        researchListingCount++;
        const issuer: { cik: number; ticker: string; tickers: string[] } = researchByCik.get(cik) ?? { cik, ticker: company.ticker, tickers: [] };
        issuer.tickers.push(company.ticker);
        researchByCik.set(cik, issuer);
      }
      const researchQueue = [...researchByCik.values()]
        .map(issuer => ({ cik: issuer.cik, tickers: issuer.tickers.sort() }))
        .map(issuer => ({ ...issuer, ticker: issuer.tickers[0] }))
        .sort((a, b) => a.cik - b.cik);
      await saveUniverse(run.id,researchQueue,'opportunity',universePageSize(run));
      await database.prepare("UPDATE strategy_runs SET total=?,offset=0,processed=0,failed=?,stage=11,status='running',error=NULL,updated_at=?,lease_until=0,retry_queue='[]' WHERE id=?").bind(researchQueue.length,totalFailed,now,run.id).run();
      await log(run.id,'opportunity-sec',`SEC issuer-research queue: ${researchQueue.length} distinct CIKs covering ${researchListingCount} CIK-linked common-stock listings; market price, capitalization, and liquidity are evaluated separately and do not suppress financial-data acquisition.`);
    }else{
      writes.push(database.prepare("UPDATE strategy_runs SET offset=?,processed=total,stage=10,status='running',failed=?,error=?,updated_at=?,lease_until=0,retry_queue=? WHERE id=?").bind(offset,totalFailed,totalFailed?`تعذّر جلب التاريخ لـ${totalFailed} شركة؛ محاولات متبقية ${remaining.length}`:run.sec_failed?run.error:null,now,JSON.stringify(remaining),run.id));
      await database.batch(writes);
    }
    run = await database.prepare('SELECT * FROM strategy_runs WHERE id=?').bind(run.id).first();
    return { run: publicRun(run), done: false };
  }

  if (!isQuick && run.stage === 11) {
    const retrying = run.offset >= run.total;
    const queue = JSON.parse(run.retry_queue || '[]');
    const batchSize = secBulkEnabled() ? OPPORTUNITY_BULK_BATCH_SIZE : OPPORTUNITY_BATCH_SIZE, started = Date.now();
    let jobs = retrying ? queue.slice(0, batchSize) : companies.slice(run.offset, run.offset + batchSize).map((company:any) => ({company,attempt:0}));
    const remaining = retrying ? queue.slice(batchSize) : queue;
    const tickers: string[] = [...new Set<string>(jobs.flatMap((job:any)=>job.company.tickers ?? [job.company.ticker]))];
    const rows:any[] = [];
    for(let index=0;index<tickers.length;index+=90){const part=tickers.slice(index,index+90);rows.push(...(await database.prepare(`SELECT symbol,payload FROM fundamental_snapshots WHERE run_id=? AND symbol IN (${part.map(()=>'?').join(',')})`).bind(run.id,...part).all()).results as any[]);}
    const bySymbol = new Map<string,any>(rows.map((row:any)=>[row.symbol,row]));
    const marketBySymbol=new Map<string,Awaited<ReturnType<typeof historicalMarketData>>>();
    for(const ticker of tickers){
      const cached=await latestScanHistory(ticker);
      if(cached){const history=await cachedMarketHistory(cached.payload);if(history)marketBySymbol.set(ticker,history);}
    }
    let benchmarkResearch:Awaited<ReturnType<typeof historicalMarketData>>|null=null;
    const benchmarkRow=await latestScanHistory('SPY');
    if(benchmarkRow)benchmarkResearch=await cachedMarketHistory(benchmarkRow.payload);
    const outcomes:any[]=[];
    // A pool, not waves: each of the workers takes the next issuer as soon as it
    // is free, so one slow issuer no longer holds up the other seven. Issuers
    // start in order and every started one finishes, so outcomes stay a prefix.
    let nextJob=0;
    const research=async(job:any)=>{
      const issuerTickers=job.company.tickers ?? [job.company.ticker];
      const missing=issuerTickers.filter((ticker:string)=>!bySymbol.has(ticker));
      const snapshots=issuerTickers.map((ticker:string)=>bySymbol.get(ticker)).filter(Boolean).map((row:any)=>JSON.parse(row.payload));
      if(missing.length||!snapshots.length)return {job,error:`durable scan snapshot is missing for ${missing.slice(0,4).join(', ')||job.company.ticker}`,retryable:false};
      try{return {job,snapshots,result:await enrichSnapshotsWithSecOpportunity(snapshots,{bySymbol:marketBySymbol,benchmark:benchmarkResearch})};}
      catch(error){return {job,snapshots,error:error instanceof Error?error.message:'SEC enrichment failed',retryable:true};}
    };
    const worker=async()=>{while(nextJob<jobs.length&&(nextJob<OPPORTUNITY_PROVIDER_CONCURRENCY||Date.now()-started<SEC_WAVE_BUDGET_MS)){const index=nextJob++;outcomes[index]=await research(jobs[index]);}};
    await Promise.all(Array.from({length:Math.min(OPPORTUNITY_PROVIDER_CONCURRENCY,jobs.length)},worker));
    // Issuers whose wave did not start wait for the next tick.
    if(retrying)remaining.unshift(...jobs.slice(outcomes.length));
    jobs=jobs.slice(0,outcomes.length);
    const writes:any[]=[];let requests=0,success=0,failed=0,terminalFailed=0;
    for(const outcome of outcomes){
      requests+=Number.isFinite(outcome.result?.requests)?Math.max(0,Number(outcome.result.requests)):1;
      let outcomeFailed=false;
      if(outcome.snapshots?.length){
        // Keep a malformed/mismatched-issuer payload in the saved research
        // record for diagnosis, but never count it as a successful SEC fetch.
        // Empty standard-taxonomy coverage is a valid response and is tracked
        // as retrieval success while the factor itself remains unscored.
        if(outcome.result?.providerStatus==='retrieved'||outcome.result?.providerStatus==='empty')success++;
        else {failed++;outcomeFailed=true;}
        for(const snapshot of outcome.snapshots)writes.push(insertSnapshot(run.id,snapshot));
      }else {failed++;outcomeFailed=true;}
      const retryable=outcome.result?.retryable===true||outcome.retryable===true;
      const error=outcome.result?.error||outcome.error;
      if(retryable&&outcome.job.attempt<2)remaining.push({...outcome.job,attempt:outcome.job.attempt+1});
      else if(outcomeFailed)terminalFailed++;
      if(error)await log(run.id,'opportunity-sec',`${outcome.job.company.ticker}: ${error}`);
    }
    const offset=retrying?run.offset:run.offset+jobs.length;
    const done=offset>=run.total&&remaining.length===0;
    const totalFailed=Number(run.failed||0)+terminalFailed;
    // A list whose quote provider stayed down must not replace a fresher one.
    const heldBack=done?await finishedQuotesTooStale(run):null;
    if(heldBack)await log(run.id,'quotes',`Scan not published: ${Math.round(heldBack.share*100)}% of ${heldBack.listings} common listings have a recent price.`);
    const nextError=heldBack?'لم تُنشر نتائج هذا الفحص لأن أسعار معظم الأسهم قديمة ومصدر الأسعار متعطل؛ بقيت القائمة السابقة بتاريخها.':done?(totalFailed?`تعذّر استكمال بعض بيانات SEC/المسح (${totalFailed})؛ راجع تغطية الشركات والمزودات.`:null):run.error;
    writes.push(database.prepare('UPDATE strategy_runs SET offset=?,processed=?,stage=?,status=?,failed=?,sec_requests=COALESCE(sec_requests,0)+?,sec_success=COALESCE(sec_success,0)+?,sec_failed=COALESCE(sec_failed,0)+?,error=?,updated_at=?,lease_until=0,retry_queue=? WHERE id=?').bind(offset,offset,done&&!heldBack?13:11,heldBack?'failed':done?(totalFailed?'partial':'complete'):'running',totalFailed,requests,success,failed,nextError,new Date().toISOString(),JSON.stringify(remaining),run.id));
    await database.batch(writes);
    run=await database.prepare('SELECT * FROM strategy_runs WHERE id=?').bind(run.id).first();
    return {run:publicRun(run),done};
  }

  const retrying = run.offset >= run.total;
  const queue = JSON.parse(run.retry_queue || '[]');
  const entries = retrying ? queue.slice(0, BATCH_SIZE) : companies.slice(run.offset, run.offset + BATCH_SIZE).map((company: any) => ({ company, attempt: 0 }));
  const remaining = retrying ? queue.slice(BATCH_SIZE) : queue;
  let success = 0, failed = 0, lastError = '';
  const writes: any[] = [];
  const outcomes = await Promise.all(entries.map(async (entry: any) => {
    try { return { entry, snapshot: await companySnapshot(entry.company) } }
    catch (error) { return { entry, error } }
  }));

  for (const outcome of outcomes) {
    const company = outcome.entry.company;
    if ('snapshot' in outcome) {
      writes.push(insertSnapshot(run.id, outcome.snapshot));
      success++;
    } else {
      failed++;
      lastError = outcome.error instanceof Error ? outcome.error.message : 'Unknown provider error';
      if (outcome.entry.attempt < 2) remaining.push({ company, attempt: outcome.entry.attempt + 1 });
      await log(run.id, 'company', `${company.ticker}: ${lastError}`);
    }
  }

  const offset = retrying ? run.offset : run.offset + entries.length;
  const totalFailed = retrying ? Math.max(0, run.failed - success) : run.failed + failed;
  const done = offset >= run.total && remaining.length === 0;
  const status = done ? (totalFailed ? 'partial' : 'complete') : (failed === entries.length ? 'partial' : 'running');
  writes.push(database.prepare('UPDATE strategy_runs SET offset=?,processed=processed+?,failed=?,stage=?,status=?,error=?,updated_at=?,lease_until=0,retry_queue=? WHERE id=?').bind(offset, success, totalFailed, done ? 13 : 4, status, lastError || run.error, new Date().toISOString(), JSON.stringify(remaining), run.id));
  await database.batch(writes);
  run = await database.prepare('SELECT * FROM strategy_runs WHERE id=?').bind(run.id).first();
  return { run: publicRun(run), done };
}

async function failDirectoryCheckpoint(run:any,initialQueue:any[],error:unknown){
 const database=db();
 const attempt=Number(initialQueue[0]?.attempt||0)+1,message=error instanceof Error?error.message:'Directory checkpoint failed';
 await database.prepare('UPDATE strategy_runs SET status=?,error=?,retry_queue=?,lease_until=0,updated_at=? WHERE id=?').bind(attempt>=3?'failed':'running',message,attempt>=3?'[]':JSON.stringify([{stage:1,phase:'directory-ratings',attempt}]),new Date().toISOString(),run.id).run();
 if(attempt>=3)await database.prepare("UPDATE strategy_runs SET status='failed',error=?,lease_until=0 WHERE id=? AND status='running'").bind(message,directoryRatingId(run.id)).run();
 return {run:publicRun(await database.prepare('SELECT * FROM strategy_runs WHERE id=?').bind(run.id).first()),done:attempt>=3};
}
