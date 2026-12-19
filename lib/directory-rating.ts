import {db,log,insertSnapshot,advanceRunEvaluationsBatch,invalidateStateCache} from './storage';
import {restoreArchivedRow} from './snapshot-archive';
import {preliminarySnapshot} from './bulk';
import {applyNewerQuotes,directoryRatingId,directoryRatingKey,freshQuoteShare,publishedListExists,MIN_FRESH_COMMON_QUOTES} from './quote-refresh';
import type {Snapshot} from './engine';

/** Publish a complete immutable rating release independently of slow acquisition.
 * Carry forward issuer-matching observations with their original source dates;
 * a missing observation remains missing, rather than a favorable default. */
export async function publishDirectoryRatings(run:any,pageSize=1000,limit=80,capturedAt?:string){
 const d=db(),id=directoryRatingId(run.id),key=directoryRatingKey(run.id);
 let checkpoint=await d.prepare('SELECT payload FROM raw_cache WHERE key=?').bind(key).first() as any;
 if(!checkpoint){
  const prior=await d.prepare("SELECT id FROM strategy_runs r WHERE id<>? AND status IN ('complete','partial') AND stage>=13 AND source LIKE '%· full' AND EXISTS(SELECT 1 FROM fundamental_snapshots s WHERE s.run_id=r.id) ORDER BY updated_at DESC,created_at DESC LIMIT 1").bind(id).first() as any;
  const state={id,offset:0,total:Number(run.universe_total||run.total),capturedAt,asOf:new Date().toISOString(),priorRunId:prior?.id??null, fallbackRunId:(await d.prepare("SELECT id FROM strategy_runs r WHERE status IN ('complete','partial') AND stage>=13 AND source LIKE 'Bulk Quotes/%· full' AND EXISTS(SELECT 1 FROM fundamental_snapshots s WHERE s.run_id=r.id) ORDER BY updated_at DESC,created_at DESC LIMIT 1").first() as any)?.id??null,done:false};
  await d.batch([
   d.prepare("INSERT OR IGNORE INTO raw_cache(key,source,retrieved_at,payload) VALUES(?,'directory rating checkpoint',?,?)").bind(key,state.asOf,JSON.stringify(state)),
   d.prepare("INSERT OR IGNORE INTO strategy_runs(id,created_at,updated_at,status,source,total,universe_total,strategy_hash) VALUES(?,?,?,'running','Directory ratings · full',?,?,?)").bind(id,state.asOf,state.asOf,state.total,state.total,run.strategy_hash),
  ]);
  checkpoint=await d.prepare('SELECT payload FROM raw_cache WHERE key=?').bind(key).first();
 }
 const state=JSON.parse(checkpoint.payload);if(state.done)return state;
 // Quotes were refreshed while this release was half written: start it again,
 // so one list never mixes two capture dates.
 if(capturedAt&&state.capturedAt!==capturedAt)Object.assign(state,{capturedAt,offset:0,asOf:new Date().toISOString(),evaluationCountValidated:undefined});
 const entries:any[]=[];
 for(let page=Math.floor(state.offset/pageSize);page<=Math.floor(Math.min(state.total-1,state.offset+limit-1)/pageSize);page++){
  const row=await d.prepare('SELECT payload FROM raw_cache WHERE key=?').bind(`universe:${run.id}:quotes:${page}`).first() as any;
  if(!row)throw Error('Complete directory rating checkpoint is missing');
  const records=JSON.parse(row.payload);
  for(let index=Math.max(0,state.offset-page*pageSize);index<records.length&&entries.length<limit&&page*pageSize+index<state.total;index++)entries.push(records[index]);
 }
 if(!entries.length&&state.offset<state.total)throw Error('Complete directory rating cursor has no listing');
 const symbols=entries.map(row=>row.ticker),priorRows=state.priorRunId?(await d.prepare(`SELECT id,symbol,payload,evaluation FROM fundamental_snapshots WHERE run_id=? AND symbol IN (${symbols.map(()=>'?').join(',')})`).bind(state.priorRunId,...symbols).all()).results as any[]:[];
 const missing=symbols.filter(symbol=>!priorRows.some(row=>row.symbol===symbol));
 if(state.fallbackRunId&&state.fallbackRunId!==state.priorRunId&&missing.length)priorRows.push(...(await d.prepare(`SELECT id,symbol,payload,evaluation FROM fundamental_snapshots WHERE run_id=? AND symbol IN (${missing.map(()=>'?').join(',')})`).bind(state.fallbackRunId,...missing).all()).results as any[]);
 const previous=new Map<string,Snapshot>();
 for(const row of priorRows)previous.set(row.symbol,JSON.parse((await restoreArchivedRow(row)).payload));
 const writes=[];
 for(const company of entries){
  const current=preliminarySnapshot(company,undefined,state.asOf),prior=previous.get(company.ticker);
  let snapshot=current;
  if(prior&&Number.isSafeInteger(current.cik)&&Number(current.cik)>0&&prior.cik===current.cik&&prior.securityType===current.securityType){
   snapshot={...applyNewerQuotes(prior,company,state.asOf),name:current.name,exchange:current.exchange,listingStatus:current.listingStatus};
   if(current.listingStatus==='not-confirmed-current')snapshot.dataIssues=[...(snapshot.dataIssues??[]),...(current.dataIssues??[])];
   for(const field of ['exchange','securityType'])if(current.provenance[field])snapshot.provenance[field]=current.provenance[field];
  }
  writes.push(insertSnapshot(id,snapshot));
 }
 state.offset+=entries.length;
 writes.push(d.prepare('UPDATE raw_cache SET payload=? WHERE key=?').bind(JSON.stringify(state),key));
 await d.batch(writes);
 if(state.offset===state.total){
  if(!state.evaluationCountValidated){
   const count=await d.prepare('SELECT COUNT(*) AS n FROM fundamental_snapshots WHERE run_id=?').bind(id).first() as any;
   if(Number(count.n)!==state.total)throw Error('Complete directory rating listing count does not match');
   state.evaluationCountValidated=true;
   await d.prepare('UPDATE raw_cache SET payload=? WHERE key=?').bind(JSON.stringify(state),key).run();
  }
  const evaluation=await advanceRunEvaluationsBatch(id,80);
  if((evaluation as any).failed){
   const job=await d.prepare('SELECT error FROM opportunity_evaluation_jobs WHERE run_id=?').bind(id).first() as any,error=String(job?.error??'');
   // A release guard refused this list (dates too far apart, or too few
   // ratings): final for these rows, so the previous list stays without retries.
   if(/^(capture-span|price-span|rating-floor):/.test(error)){
    const withheld={...state,done:true,withheld:true,error};
    await d.batch([
     d.prepare("UPDATE strategy_runs SET status='failed',error=?,lease_until=0,updated_at=? WHERE id=? AND status='running'").bind(error,new Date().toISOString(),id),
     d.prepare('UPDATE raw_cache SET payload=? WHERE key=?').bind(JSON.stringify(withheld),key),
    ]);
    await log(run.id,'directory-ratings',`Previous list kept: ${error}`);invalidateStateCache();
    return withheld;
   }
   throw Error(`Directory rating evaluation failed${error?`: ${error}`:''}`);
  }
  if(!evaluation.done)return {...state,blocked:evaluation.busy,evaluationPhase:evaluation.phase,evaluationCursor:evaluation.cursor,done:false};
  state.done=true;
  await d.batch([
   d.prepare("UPDATE strategy_runs SET status='partial',stage=13,offset=total,processed=total,updated_at=? WHERE id=?").bind(new Date().toISOString(),id),
   d.prepare('UPDATE raw_cache SET payload=? WHERE key=?').bind(JSON.stringify(state),key),
  ]);
  invalidateStateCache();
 }
 return state;
}

const MAX_PUBLICATION_ATTEMPTS=3;
/** Publish the early list of a scan once its own quotes are in. Until then, and
 * whenever too few common shares have a recent price, the previously published
 * list stays visible with its own date. Slices run back to back for `budgetMs`:
 * one slice per two-second scheduler tick made this pass take 39 minutes. */
// Slices hold the server: 20 s slices made pages wait about 20 s and some fail
// (2026-12-19), so 4 s keeps reads responsive; the pass takes a little longer.
export async function advanceDirectoryPublication(run:any,pageSize:number,capturedAt?:string,budgetMs=4_000){
 const d=db(),id=directoryRatingId(run.id),key=directoryRatingKey(run.id),attemptKey=`universe:${run.id}:directory-attempts`;
 const save=(state:any)=>d.prepare("INSERT OR REPLACE INTO raw_cache(key,source,retrieved_at,payload) VALUES(?,'directory rating checkpoint',?,?)").bind(key,new Date().toISOString(),JSON.stringify(state)).run();
 const saved=await d.prepare('SELECT payload FROM raw_cache WHERE key=?').bind(key).first() as any;
 const state=saved?JSON.parse(saved.payload):null;
 if(state?.done&&!(state.withheld&&!state.error&&capturedAt&&state.capturedAt!==capturedAt))return state;
 try{
  if(!state||state.withheld){
   // Releases of earlier versions were built before this scan had any quotes.
   // An unfinished one would also keep the whole scan from ever being pruned.
   await d.prepare("UPDATE strategy_runs SET status='failed',error='Superseded by a release built after the quote stage',lease_until=0,updated_at=? WHERE id>=? AND id<? AND id<>? AND status='running'").bind(new Date().toISOString(),`${run.id}:ratings`,`${run.id}:ratings\uffff`,id).run();
   const total=Number(run.universe_total||run.total),companies:any[]=[];
   for(let page=0;page<Math.ceil(total/pageSize);page++){
    const row=await d.prepare('SELECT payload FROM raw_cache WHERE key=?').bind(`universe:${run.id}:quotes:${page}`).first() as any;
    if(!row)throw Error('Complete directory rating checkpoint is missing');
    companies.push(...JSON.parse(row.payload));
   }
   const coverage=freshQuoteShare(companies,Date.now());
   if(coverage.share<MIN_FRESH_COMMON_QUOTES&&await publishedListExists([run.id,id])){
    const withheld={id,done:true,withheld:true,capturedAt,coverage};await save(withheld);
    await log(run.id,'directory-ratings',`Previous list kept: only ${coverage.fresh}/${coverage.listings} common listings have a recent quote.`);
    return withheld;
   }
   if(state)await d.prepare('DELETE FROM raw_cache WHERE key=?').bind(key).run();
  }
  const deadline=Date.now()+budgetMs;let progress:any;
  do progress=await publishDirectoryRatings(run,pageSize,80,capturedAt);while(!progress.done&&!progress.blocked&&Date.now()<deadline);
  return progress;
 }catch(error){
  // This early list is optional. Its failure must not stop, or overwrite the
  // retry queue of, the scan that will publish the complete one.
  const message=error instanceof Error?error.message:'Directory publication failed',row=await d.prepare('SELECT payload FROM raw_cache WHERE key=?').bind(attemptKey).first() as any,attempt=Number(row?.payload||0)+1;
  await d.prepare("INSERT OR REPLACE INTO raw_cache(key,source,retrieved_at,payload) VALUES(?,'directory rating attempts',?,?)").bind(attemptKey,new Date().toISOString(),String(attempt)).run();
  await log(run.id,'directory-ratings',`Attempt ${attempt}: ${message}`);
  if(attempt<MAX_PUBLICATION_ATTEMPTS)return {id,done:false,error:message};
  const abandoned={id,done:true,withheld:true,error:message,capturedAt};await save(abandoned);
  await d.prepare("UPDATE strategy_runs SET status='failed',error=?,lease_until=0,updated_at=? WHERE id=? AND status='running'").bind(message,new Date().toISOString(),id).run();
  return abandoned;
 }
}
