import {db,insertSnapshot,log} from './storage';
import {consumeProviderIssues,yahooBulkQuotes} from './providers';
import {preliminarySnapshot} from './bulk';
import type {Snapshot} from './engine';

/** A quote older than this many weekdays is stale. Three tolerates a long
 * weekend plus one exchange holiday without needing a holiday calendar. */
export const QUOTE_STALE_WEEKDAYS=3;
/** Minimum share of common listings that need a recent quote before a new list
 * may replace the published one. A healthy Yahoo pass prices well over 80% of
 * them; an outage prices almost none, so 60% separates the two with room for
 * one lost provider chunk. */
export const MIN_FRESH_COMMON_QUOTES=.6;
// Three empty pages in a row (300 listings) is an outage, not thin trading.
const OUTAGE_PAGES=3;
const APPLY_ROWS=50;
const DAY=86_400_000;
const QUOTE_FIELDS=['price','marketCap','return12m','low52w','high52w'] as const;
const STALE_PRICE_ISSUE='لم يصل سعر حديث لهذا السهم؛ السعر المعروض قديم بتاريخه الأصلي';

/** Weekdays after `from` up to and including the UTC date of `to`. */
export function marketWeekdaysBetween(from:string|number,to:string|number){
 const start=new Date(from),end=new Date(to);
 if(!Number.isFinite(start.getTime())||!Number.isFinite(end.getTime()))return Infinity;
 const first=Math.floor(start.getTime()/DAY),last=Math.floor(end.getTime()/DAY);
 if(last<=first)return 0;
 const weeks=Math.floor((last-first)/7);let days=weeks*5;
 for(let day=first+weeks*7+1;day<=last;day++){const weekday=(day+4)%7;if(weekday!==0&&weekday!==6)days++;}
 return days;
}
export const staleSince=(from:string|number|undefined|null,now:string|number)=>!from||marketWeekdaysBetween(from,now)>QUOTE_STALE_WEEKDAYS;
export const directoryRatingId=(runId:string)=>`${runId}:ratings-v6`;
export const directoryRatingKey=(runId:string)=>`directory-rating:v6:${runId}`;
export const quoteDate=(company:any):string|undefined=>company?.priceAvailableAt||company?.quoteAvailableAt||undefined;

/** Share of common listings (all listings when types are unknown) whose price is recent. */
export function freshQuoteShare(companies:any[],now:string|number){
 const common=companies.filter(company=>company?.securityType==='common'),scope=common.length?common:companies;
 const fresh=scope.filter(company=>Number.isFinite(company?.price)&&company.price>0&&!staleSince(quoteDate(company),now)).length;
 return {listings:scope.length,fresh,share:scope.length?fresh/scope.length:0};
}

/** Copy only strictly newer, dated quote fields into an existing snapshot. The
 * older value keeps its own source date when no newer observation exists. */
export function applyNewerQuotes(prior:Snapshot,company:any,observedAt:string):Snapshot{
 // A refresh is a new capture: its clock is the refresh time, and an earlier
 // rating cutoff's record of the old capture time no longer applies.
 const {acquiredAt:_previousCapture,...unrated}=prior;void _previousCapture;
 const current=preliminarySnapshot(company,undefined,observedAt),snapshot:Snapshot={...unrated,asOf:observedAt,provenance:{...prior.provenance}};
 const validUrl=(url:string|undefined)=>{try{return new URL(url??'').protocol==='https:';}catch{return false;}};
 const issues=(snapshot.dataIssues??[]).filter(issue=>!issue.startsWith(STALE_PRICE_ISSUE));
 for(const field of QUOTE_FIELDS){
  const evidence=current.provenance[field],old=prior.provenance[field];
  // An undated quote would otherwise be stamped with today's date.
  const dated=field==='marketCap'?company.marketCapAvailableAt||company.quoteAvailableAt:quoteDate(company);
  if(typeof current[field]!=='number'||!evidence||(!dated&&typeof prior[field]==='number'))continue;
  const seenAt=Date.parse(evidence.availableAt??evidence.periodEnd??''),previousAt=Date.parse(old?.availableAt??old?.periodEnd??'');
  const sourceRepair=seenAt===previousAt&&current[field]===prior[field]&&validUrl(evidence.url)&&!validUrl(old?.url);
  if(!(seenAt>(Number.isFinite(previousAt)?previousAt:-Infinity))&&!sourceRepair)continue;
  (snapshot as any)[field]=current[field];snapshot.provenance[field]=evidence;
  if(field==='price'){
   if(!sourceRepair){
    snapshot.dailyChange=null;delete snapshot.provenance.dailyChange;
    // Volumes carry no date of their own; they belong to the quote they came with.
    snapshot.volume=current.volume;snapshot.averageVolume10d=current.averageVolume10d;
   }
   // A jump this large is usually a split. A moving average from the earlier
   // price basis must not be compared with the new price.
   const ratio=typeof prior.price==='number'&&prior.price>0?current.price!/prior.price:1;
   if(snapshot.ma30w!=null&&(ratio>1.8||ratio<.55)){
    snapshot.ma30w=null;delete snapshot.provenance.ma30w;
    issues.push('تغيّر السعر بقوة منذ آخر تاريخ محفوظ؛ أُلغي متوسط 30 أسبوعًا إلى أن يُجلب تاريخ جديد.');
   }
  }
 }
 const price=snapshot.provenance.price,priceDate=price?.periodEnd||price?.availableAt;
 if(snapshot.price!=null&&staleSince(priceDate,observedAt)){
  // Yesterday's move of a weeks-old price is not today's move.
  snapshot.dailyChange=null;delete snapshot.provenance.dailyChange;
  issues.push(`${STALE_PRICE_ISSUE} (${String(priceDate??'غير معروف').slice(0,10)}).`);
 }
 snapshot.dataIssues=issues;
 return snapshot;
}

export type QuoteRefreshState={capturedAt:string;attemptedAt?:string;phase:'idle'|'quotes'|'apply';page:number;offset:number;emptyPages:number;refreshed:number;outcome?:'refreshed'|'unavailable'};
// The `universe:<run>:` prefix lets the existing cleanup remove it with the run.
const stateKey=(runId:string)=>`universe:${runId}:quote-refresh`;
const pageKey=(runId:string,kind:string,page:number)=>`universe:${runId}:${kind}:${page}`;
const saveState=(runId:string,state:QuoteRefreshState)=>db().prepare('INSERT OR REPLACE INTO raw_cache(key,source,retrieved_at,payload) VALUES(?,?,?,?)').bind(stateKey(runId),'quote refresh checkpoint',new Date().toISOString(),JSON.stringify(state));
async function readPage(runId:string,kind:string,page:number):Promise<any[]>{
 const row=await db().prepare('SELECT payload FROM raw_cache WHERE key=?').bind(pageKey(runId,kind,page)).first() as any;
 if(!row)throw Error(`Quote refresh page ${kind}:${page} is missing`);
 return JSON.parse(row.payload);
}
export async function readQuoteRefresh(runId:string):Promise<QuoteRefreshState|null>{
 const row=await db().prepare('SELECT payload FROM raw_cache WHERE key=?').bind(stateKey(runId)).first() as any;
 return row?JSON.parse(row.payload):null;
}

/** A refresh that cannot read its own saved pages ends like an outage. */
export async function abandonQuoteRefresh(runId:string){
 const state=await readQuoteRefresh(runId);
 if(state)await saveState(runId,{...state,phase:'idle',outcome:'unavailable',attemptedAt:new Date().toISOString()}).run();
}

/** Replace quotes that went stale while a scan was stalled. Progress is saved
 * per page, so a restart resumes. `attemptedAt` restarts the staleness clock on
 * success and on failure alike: one attempt per episode, never a loop. */
// 4 s slices so page reads are never queued long behind a tick.
export async function refreshStaleQuotes(run:any,pageSize:number,budgetMs=4_000,now=()=>Date.now()):Promise<{done:boolean;state:QuoteRefreshState|null}>{
 let state=await readQuoteRefresh(run.id);
 if(!state){
  const prefix=`universe:${run.id}:quotes:`,oldest=await db().prepare('SELECT MIN(retrieved_at) AS at FROM raw_cache WHERE key>=? AND key<?').bind(prefix,`${prefix}￿`).first() as any;
  if(!oldest?.at)return {done:true,state:null};
  state={capturedAt:String(oldest.at),phase:'idle',page:0,offset:0,emptyPages:0,refreshed:0};
  await saveState(run.id,state).run();
 }
 const total=Number(run.universe_total||run.total),pages=Math.ceil(total/pageSize),deadline=now()+budgetMs;
 if(state.phase==='idle'){
  const reference=[state.capturedAt,state.attemptedAt??''].sort().at(-1)!;
  if(!staleSince(reference,now()))return {done:true,state};
  state={...state,phase:'quotes',page:0,offset:0,emptyPages:0,refreshed:0,attemptedAt:new Date(now()).toISOString(),outcome:undefined};
  await saveState(run.id,state).run();
  await log(run.id,'quotes',`Quotes captured ${state.capturedAt} are older than ${QUOTE_STALE_WEEKDAYS} market weekdays; refreshing them before rating.`);
 }
 while(state.phase==='quotes'&&now()<deadline){
  const records=await readPage(run.id,'quotes',state.page),quoted=await yahooBulkQuotes(records) as any[];
  for(const issue of consumeProviderIssues())await log(run.id,'quotes',issue);
  const fresh=quoted.filter((row,index)=>Date.parse(quoteDate(row)??'')>(Date.parse(quoteDate(records[index])??'')||0)).length;
  const at=new Date(now()).toISOString();
  state={...state,page:state.page+1,refreshed:state.refreshed+fresh,emptyPages:fresh?0:state.emptyPages+1};
  const finished=state.page>=pages,unavailable=state.emptyPages>=OUTAGE_PAGES||(finished&&state.refreshed===0);
  const writes=[...(fresh?[db().prepare('UPDATE raw_cache SET payload=?,retrieved_at=? WHERE key=?').bind(JSON.stringify(quoted),at,pageKey(run.id,'quotes',state.page-1))]:[])];
  if(unavailable)state={...state,phase:'idle',outcome:'unavailable'};
  else if(finished){
   // Not yet scored listings read their quotes from the candidate pages.
   if(Number(run.stage)<=9){
    const bySymbol=new Map<string,any>();
    for(let page=0;page<pages;page++)for(const row of page===state.page-1?quoted:await readPage(run.id,'quotes',page))bySymbol.set(row.ticker,row);
    for(let page=0;;page++){
     const row=await db().prepare('SELECT payload FROM raw_cache WHERE key=?').bind(pageKey(run.id,'candidates',page)).first() as any;
     if(!row)break;
     writes.push(db().prepare('UPDATE raw_cache SET payload=? WHERE key=?').bind(JSON.stringify(JSON.parse(row.payload).map((old:any)=>bySymbol.get(old.ticker)??old)),pageKey(run.id,'candidates',page)));
    }
   }
   state={...state,phase:'apply',offset:0};
  }
  await db().batch([...writes,saveState(run.id,state)]);
  if(unavailable){await log(run.id,'quotes','Quote refresh found no newer prices; the provider is unavailable and the saved quotes keep their original dates.');return {done:true,state};}
 }
 while(state.phase==='apply'&&now()<deadline){
  const scored=Number(run.stage)>=10||(Number(run.stage)===9&&Number(run.offset)>0),records:any[]=scored?await readPage(run.id,'quotes',Math.floor(state.offset/pageSize)):[];
  const start=state.offset%pageSize,entries:any[]=records.slice(start,start+APPLY_ROWS),writes:any[]=[];
  if(entries.length){
   const rows=(await db().prepare(`SELECT symbol,payload FROM fundamental_snapshots WHERE run_id=? AND symbol IN (${entries.map(()=>'?').join(',')})`).bind(run.id,...entries.map(row=>row.ticker)).all()).results as any[],byTicker=new Map(entries.map(row=>[row.ticker,row]));
   const at=new Date(now()).toISOString();
   for(const row of rows)writes.push(insertSnapshot(run.id,applyNewerQuotes(JSON.parse(row.payload),byTicker.get(row.symbol),at)));
  }
  state={...state,offset:state.offset+entries.length};
  if(!entries.length||state.offset>=total)state={...state,phase:'idle',outcome:'refreshed',capturedAt:state.attemptedAt!};
  await db().batch([...writes,saveState(run.id,state)]);
  if(state.phase==='idle')await log(run.id,'quotes',`Quote refresh finished: ${state.refreshed} newer quotes.`);
 }
 return {done:state.phase==='idle',state};
}

/** True when a finished scan whose quote provider was down must not replace the
 * published list. Checks the saved prices, which the history stage may have
 * renewed, and never withholds the very first list. */
export async function finishedQuotesTooStale(run:any,now=Date.now()):Promise<{share:number;listings:number}|null>{
 const refresh=await readQuoteRefresh(run.id);
 const directory=await db().prepare('SELECT payload FROM raw_cache WHERE key=?').bind(directoryRatingKey(run.id)).first() as any;
 if(refresh?.outcome!=='unavailable'&&!(directory&&JSON.parse(directory.payload).withheld))return null;
 if(!await publishedListExists([run.id]))return null;
 let cutoff=now;while(marketWeekdaysBetween(cutoff-DAY,now)<=QUOTE_STALE_WEEKDAYS)cutoff-=DAY;
 const row=await db().prepare("SELECT COUNT(*) AS listings,SUM(CASE WHEN json_extract(payload,'$.price')>0 AND substr(COALESCE(json_extract(payload,'$.provenance.price.periodEnd'),json_extract(payload,'$.provenance.price.availableAt'),''),1,10)>=? THEN 1 ELSE 0 END) AS fresh FROM fundamental_snapshots WHERE run_id=? AND json_extract(payload,'$.securityType')='common'").bind(new Date(cutoff).toISOString().slice(0,10),run.id).first() as any;
 const listings=Number(row?.listings||0),share=listings?Number(row.fresh||0)/listings:1;
 return share<MIN_FRESH_COMMON_QUOTES?{share,listings}:null;
}
export async function publishedListExists(except:string[]){
 return !!await db().prepare(`SELECT id FROM strategy_runs r WHERE id NOT IN (${except.map(()=>'?').join(',')}) AND status IN ('complete','partial') AND stage>=13 AND source LIKE '%· full' AND EXISTS(SELECT 1 FROM fundamental_snapshots s WHERE s.run_id=r.id) LIMIT 1`).bind(...except).first();
}
