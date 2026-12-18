import {db,ensureSchema} from './storage';
import {opportunitySpecHash} from './opportunity-spec';
import {decodeHistoryCache} from './history-cache';

/** An append-only record of published ratings and what their prices did later.
 * It describes the past of these lists only: price return, before costs and
 * dividends, with no claim that a score predicts anything. */
export const SCOREBOARD_HORIZONS=[20,60,126] as const;
export type ScoreboardHorizon=(typeof SCOREBOARD_HORIZONS)[number];
/** Below either minimum the record is too short to judge. Twenty separate start
 * dates can still share one market month, so windows that do not overlap are
 * counted too: six of them are about half a year at 20 sessions, three at 126. */
export const MINIMUM_SEPARATE_DATES=20;
export const MINIMUM_SEPARATE_WINDOWS=6;
/** Days after a target session before a still-missing price becomes final. */
export const LATE_PRICE_GRACE_DAYS=14;
/** Why a stock has no later price. Stored as a number, counted, never dropped. */
export const NO_PRICE={stopped:1,gap:2,noHistory:3,splitsUnverified:4} as const;
export type NoPriceReason=keyof typeof NO_PRICE;
const DAY=86_400_000,RETRY=6*60*60_000,GROUPS=5;

const newYork=new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit'});
export const newYorkDate=(time:number)=>newYork.format(new Date(time));
const addDays=(date:string,days:number)=>new Date(Date.parse(`${date}T00:00:00Z`)+days*DAY).toISOString().slice(0,10);
const weekday=(date:string)=>new Date(`${date}T00:00:00Z`).getUTCDay();
/** New York date, with a weekend publication counted on the Friday before it. */
export function marketDate(time:number){let date=newYorkDate(time);while([0,6].includes(weekday(date)))date=addDays(date,-1);return date;}
/** Weekdays only, so market holidays make the real date slightly later. */
export function approximateSession(date:string,sessions:number){let result=date,left=sessions;while(left>0){result=addDays(result,1);if(![0,6].includes(weekday(result)))left--;}return result;}

/** Save the newest complete publication once per market day. Only a release whose
 * cards and totals are finished is saved, so the copy is one cheap statement. */
export async function recordPublishedRatings(now=Date.now()){
 await ensureSchema();const d=db(),date=marketDate(now),rubric=opportunitySpecHash();
 const release=await d.prepare("SELECT r.id AS runId,v.revision FROM strategy_runs r JOIN opportunity_rank_versions v ON v.run_id=r.id LEFT JOIN opportunity_rating_versions rv ON rv.run_id=r.id JOIN opportunity_run_aggregates a ON a.run_id=r.id AND a.revision=v.revision AND a.rubric_hash=v.rubric_hash AND a.complete=1 WHERE r.status IN ('complete','partial') AND r.stage>=13 AND r.source LIKE '%· full' AND v.rubric_hash=? AND v.revision=COALESCE(rv.revision,0) ORDER BY r.updated_at DESC,r.created_at DESC LIMIT 1").bind(rubric).first() as any;
 if(!release)return {recorded:false,reason:'nothing-published' as const};
 const known=await d.prepare('SELECT market_date=? AS sameDay FROM scoreboard_lists WHERE market_date=? OR (run_id=? AND revision=?) ORDER BY sameDay DESC LIMIT 1').bind(date,date,release.runId,release.revision).first() as any;
 if(known)return {recorded:false,reason:known.sameDay?'already-recorded' as const:'same-release' as const};
 const current='EXISTS(SELECT 1 FROM opportunity_rank_versions v LEFT JOIN opportunity_rating_versions rv ON rv.run_id=v.run_id WHERE v.run_id=r.run_id AND v.revision=? AND v.rubric_hash=? AND COALESCE(rv.revision,0)=v.revision)';
 const tier=(value:number)=>`SUM(r.rating_tier=${value})`,price="json_extract(r.card,'$.snapshot.provenance.price.periodEnd')",completed=`json_extract(r.card,'$.snapshot.provenance.price.tag') LIKE '%last completed session close%' AND ${price}<=?`;
 await d.batch([
  d.prepare(`INSERT OR IGNORE INTO scoreboard_lists(market_date,published_at,run_id,revision,rubric_hash,total,rated,partial,insufficient,not_rated) SELECT ?,?,r.run_id,?,?,COUNT(*),${[0,1,2,3].map(tier).join(',')} FROM opportunity_rankings r WHERE r.run_id=? AND ${current} GROUP BY r.run_id`).bind(date,new Date(now).toISOString(),release.revision,rubric,release.runId,release.revision,rubric),
  // Non-companies are counted in the list row only: they never carry a score.
  // `close` is what was known at publication. It is context, never the entry.
  d.prepare(`INSERT OR IGNORE INTO scoreboard_rows(list_id,rank,symbol,tier,score_x100,coverage_x10,close,close_day) SELECT l.id,r.rank_position,r.symbol,r.rating_tier,CASE WHEN r.rating_tier<=1 THEN CAST(ROUND(r.score*100) AS INTEGER) END,CAST(ROUND(r.data_coverage*10) AS INTEGER),CASE WHEN ${completed} THEN json_extract(r.card,'$.snapshot.price') END,CASE WHEN ${completed} THEN CAST(julianday(${price})-2440587.5 AS INTEGER) END FROM opportunity_rankings r JOIN scoreboard_lists l ON l.run_id=r.run_id AND l.revision=? WHERE l.market_date=? AND r.run_id=? AND r.rating_tier<=2`).bind(newYorkDate(now),newYorkDate(now),release.revision,date,release.runId),
 ]);
 const saved=await d.prepare('SELECT id,rated+partial AS scored FROM scoreboard_lists WHERE market_date=? AND run_id=?').bind(date,release.runId).first() as any;
 return saved?{recorded:true,marketDate:date,scored:Number(saved.scored)}:{recorded:false,reason:'release-changed' as const};
}

type History={closes:Map<string,number|null>;dates:string[];retrievedAt:number;splitAdjusted:boolean};
/** The newest saved fetch. One fetch is adjusted for every split up to its own
 * date, so both ends of a return always come from the same one. */
async function latestHistory(symbol:string):Promise<History|null>{
 const prefix=`scan-history:v3:${symbol}:`;
 const row=await db().prepare('SELECT payload FROM raw_cache WHERE key>=? AND key<? ORDER BY key DESC LIMIT 1').bind(prefix,`${prefix}￿`).first() as any;
 if(!row)return null;
 try{
  const value:any=await decodeHistoryCache(String(row.payload)),retrievedAt=Date.parse(value.retrievedAt),closes=new Map<string,number|null>();
  if(!Number.isFinite(retrievedAt)||!Array.isArray(value.history))return null;
  for(const bar of value.history){
   // A session counts once its regular close is certainly past (21:00 UTC).
   if(!/^\d{4}-\d{2}-\d{2}$/.test(bar?.date)||!(bar.close>0)||!Number.isFinite(bar.close)||Date.parse(`${bar.date}T21:00:00Z`)>retrievedAt)continue;
   closes.set(bar.date,closes.has(bar.date)&&closes.get(bar.date)!==bar.close?null:bar.close);
  }
  return {closes,dates:[...closes.keys()].sort(),retrievedAt,splitAdjusted:Array.isArray(value.splits)&&String(value.source).includes('split-adjusted')};
 }catch{return null;}
}
const basisPoints=(from:number,to:number)=>Math.round((to/from-1)*10_000);
/** A return, a final reason, or null while a later fetch could still supply it. */
function outcome(history:History|null,entry:string,target:string,final:boolean):{bp:number}|{reason:number}|null{
 const from=history?.closes.get(entry),to=history?.closes.get(target);
 if(history?.splitAdjusted&&from&&to)return {bp:basisPoints(from,to)};
 if(!final)return null;
 if(!history||history.retrievedAt<Date.parse(`${target}T21:00:00Z`))return {reason:NO_PRICE.noHistory};
 if(!history.splitAdjusted)return {reason:NO_PRICE.splitsUnverified};
 return {reason:(history.dates.at(-1)??'')<target?NO_PRICE.stopped:NO_PRICE.gap};
}

/** Tied values share the average of their positions. */
function averageRanks(values:number[]){
 const order=values.map((value,index)=>({value,index})).sort((a,b)=>a.value-b.value),ranks=new Array<number>(values.length);
 for(let start=0;start<order.length;){let end=start;while(end+1<order.length&&order[end+1].value===order[start].value)end++;for(let index=start;index<=end;index++)ranks[order[index].index]=(start+end)/2+1;start=end+1;}
 return ranks;
}
export function spearman(left:number[],right:number[]):number|null{
 if(left.length!==right.length||left.length<3)return null;
 const a=averageRanks(left),b=averageRanks(right),mean=(left.length+1)/2;let top=0,first=0,second=0;
 for(let index=0;index<a.length;index++){const x=a[index]-mean,y=b[index]-mean;top+=x*y;first+=x*x;second+=y*y;}
 return first&&second?top/Math.sqrt(first*second):null;
}
const mean=(values:number[])=>values.length?values.reduce((sum,value)=>sum+value,0)/values.length:null;
const median=(values:number[])=>{if(!values.length)return null;const sorted=[...values].sort((a,b)=>a-b),middle=sorted.length>>1;return sorted.length%2?sorted[middle]:(sorted[middle-1]+sorted[middle])/2;};
export type GroupResult={stocks:number;mean:number|null;median:number|null};
export type DateSummary={scored:number;priced:number;missing:Record<NoPriceReason,number>;groups:GroupResult[];mean:number|null;median:number|null;topMinusBottom:number|null;beatSpy:number|null;spearman:number|null};
/** One published list at one horizon. Fifths follow the published order and are
 * cut before looking at prices, so a missing price cannot move a stock. */
export function summarizeDate(rows:Array<{rank:number;score:number;bp:number|null;reason:number}>,spyBp:number|null):DateSummary{
 const ordered=[...rows].sort((a,b)=>a.rank-b.rank),priced=ordered.filter(row=>row.bp!=null),returns=priced.map(row=>row.bp!/10_000);
 const groups=Array.from({length:GROUPS},(_,group)=>{const values=ordered.filter((row,index)=>row.bp!=null&&Math.floor(index*GROUPS/ordered.length)===group).map(row=>row.bp!/10_000);return {stocks:values.length,mean:mean(values),median:median(values)};});
 const top=groups[0].mean,bottom=groups[GROUPS-1].mean;
 return {scored:ordered.length,priced:priced.length,missing:Object.fromEntries(Object.entries(NO_PRICE).map(([name,code])=>[name,ordered.filter(row=>row.bp==null&&row.reason===code).length])) as Record<NoPriceReason,number>,
  groups,mean:mean(returns),median:median(returns),topMinusBottom:top!=null&&bottom!=null?top-bottom:null,
  beatSpy:spyBp!=null&&priced.length?priced.filter(row=>row.bp!>spyBp).length/priced.length:null,spearman:spearman(priced.map(row=>row.score),returns)};
}

/** Fill a bounded number of due returns. The cursor, results and completion are
 * durable; a repeated or interrupted call never writes a result twice. */
export async function advanceScoreboardOutcomes(batch=40,now=Date.now()){
 await ensureSchema();const d=db(),size=Math.max(1,Math.min(200,Math.floor(Number.isFinite(batch)?batch:40)));
 const open=(await d.prepare(`SELECT l.id,l.published_at,l.entry_date,h.column1 AS horizon,s.target_date,s.spy_bp,COALESCE(s.cursor_rank,0) AS cursor_rank,COALESCE(s.retry_after,0) AS retry_after FROM scoreboard_lists l JOIN (VALUES ${SCOREBOARD_HORIZONS.map(value=>`(${value})`).join(',')}) h LEFT JOIN scoreboard_horizons s ON s.list_id=l.id AND s.horizon=h.column1 WHERE s.summary IS NULL ORDER BY l.id,h.column1`).all()).results as any[];
 if(!open.length)return {processed:0,idle:true};
 const benchmark=await latestHistory('SPY');
 if(!benchmark?.splitAdjusted||!benchmark.dates.length)return {processed:0,idle:true,waiting:'benchmark' as const};
 const sessions=benchmark.dates;
 for(const job of open){
  if(job.entry_date)continue;
  // Strictly after the New York publication date: a close already known when the
  // list appeared, early closes included, can never be the entry price.
  const entry=sessions.find(date=>date>newYorkDate(Date.parse(job.published_at)));if(!entry)continue;
  await d.prepare('UPDATE scoreboard_lists SET entry_date=? WHERE id=? AND entry_date IS NULL').bind(entry,job.id).run();
  for(const other of open)if(other.id===job.id)other.entry_date=entry;
 }
 for(const job of open){
  if(!job.entry_date||Number(job.retry_after)>now)continue;
  const start=sessions.indexOf(job.entry_date),target:string|undefined=job.target_date??(start<0?undefined:sessions[start+job.horizon]);
  if(!target)continue;
  const from=benchmark.closes.get(job.entry_date),to=benchmark.closes.get(target);
  if(!job.target_date){
   if(!from||!to)continue;
   job.spy_bp=basisPoints(from,to);
   await d.prepare('INSERT OR IGNORE INTO scoreboard_horizons(list_id,horizon,target_date,spy_bp) VALUES(?,?,?,?)').bind(job.id,job.horizon,target,job.spy_bp).run();
  }
  const final=newYorkDate(now)>addDays(target,LATE_PRICE_GRACE_DAYS);
  const rows=(await d.prepare('SELECT r.rank,r.symbol FROM scoreboard_rows r WHERE r.list_id=? AND r.rank>? AND r.tier<=1 AND NOT EXISTS(SELECT 1 FROM scoreboard_outcomes o WHERE o.list_id=r.list_id AND o.horizon=? AND o.rank=r.rank) ORDER BY r.rank LIMIT ?').bind(job.id,job.cursor_rank,job.horizon,size).all()).results as any[];
  const found=(await Promise.all(rows.map(async row=>{const value=outcome(await latestHistory(row.symbol),job.entry_date,target,final);return value?[row.rank,'bp' in value?value.bp:null,'reason' in value?value.reason:0]:null;}))).filter(Boolean);
  const ended=rows.length<size;
  await d.batch([
   ...(found.length?[d.prepare("INSERT OR IGNORE INTO scoreboard_outcomes(list_id,horizon,rank,return_bp,reason) SELECT ?,?,json_extract(value,'$[0]'),json_extract(value,'$[1]'),json_extract(value,'$[2]') FROM json_each(?)").bind(job.id,job.horizon,JSON.stringify(found))]:[]),
   // A finished pass starts again later for stocks whose price has not arrived.
   d.prepare('UPDATE scoreboard_horizons SET cursor_rank=?,retry_after=? WHERE list_id=? AND horizon=? AND cursor_rank=? AND summary IS NULL').bind(ended?0:rows.at(-1).rank,ended?now+RETRY:0,job.id,job.horizon,job.cursor_rank),
  ]);
  if(ended){
   const scored=(await d.prepare('SELECT r.rank,r.score_x100,o.return_bp,o.reason,o.rank IS NOT NULL AS done FROM scoreboard_rows r LEFT JOIN scoreboard_outcomes o ON o.list_id=r.list_id AND o.horizon=? AND o.rank=r.rank WHERE r.list_id=? AND r.tier<=1 ORDER BY r.rank').bind(job.horizon,job.id).all()).results as any[];
   if(scored.every(row=>Number(row.done)===1)){
    const summary=summarizeDate(scored.map(row=>({rank:Number(row.rank),score:Number(row.score_x100),bp:row.return_bp==null?null:Number(row.return_bp),reason:Number(row.reason)})),job.spy_bp);
    await d.prepare('UPDATE scoreboard_horizons SET summary=? WHERE list_id=? AND horizon=? AND summary IS NULL').bind(JSON.stringify(summary),job.id,job.horizon).run();
   }
  }
  return {processed:found.length,idle:false,marketEntry:job.entry_date,horizon:job.horizon as number};
 }
 return {processed:0,idle:true};
}

let quietUntil=0;
/** The scheduler's single call. It never throws into a scan, and asks the
 * database nothing for ten minutes once there is no work left. */
export async function scoreboardTick(now=Date.now(),batch=40){
 if(now<quietUntil)return null;
 try{const record=await recordPublishedRatings(now),outcomes=await advanceScoreboardOutcomes(batch,now);if(outcomes.idle)quietUntil=now+10*60_000;return {record,outcomes};}
 catch(error){quietUntil=now+10*60_000;console.error('[scoreboard] tick failed',error instanceof Error?error.message.slice(0,200):'unknown');return null;}
}

export type HorizonResult={horizon:number;dates:number;separateWindows:number;enough:boolean;observations:number;missing:number;missingReasons:Record<NoPriceReason,number>;groups:GroupResult[];mean:number|null;median:number|null;spyMean:number|null;topMinusBottom:number|null;beatSpy:number|null;spearman:number|null;nextDue:string|null};
export type Scoreboard={minimumDates:number;minimumWindows:number;lists:number;firstDate:string|null;lastDate:string|null;latest:{total:number;rated:number;partial:number;insufficient:number;notRated:number}|null;days:Array<{date:string;measured:number[]}>;horizons:HorizonResult[]};
/** Every date weighs the same: figures are averaged within a list, then across lists. */
export async function readScoreboard():Promise<Scoreboard>{
 await ensureSchema();const d=db();
 const lists=(await d.prepare('SELECT id,market_date,published_at,entry_date,total,rated,partial,insufficient,not_rated FROM scoreboard_lists ORDER BY market_date').all()).results as any[];
 const finished=(await d.prepare('SELECT h.list_id,h.horizon,h.target_date,h.spy_bp,h.summary,l.entry_date FROM scoreboard_horizons h JOIN scoreboard_lists l ON l.id=h.list_id WHERE h.summary IS NOT NULL ORDER BY l.entry_date,l.id').all()).results as any[];
 const average=(values:Array<number|null>)=>mean(values.filter((value):value is number=>value!=null));
 const horizons=SCOREBOARD_HORIZONS.map(horizon=>{
  const rows=finished.filter(row=>Number(row.horizon)===horizon),summaries=rows.map(row=>JSON.parse(row.summary) as DateSummary),dates=new Set(rows.map(row=>row.entry_date)).size;
  let separateWindows=0,busyUntil='';for(const row of rows)if(row.entry_date>=busyUntil){separateWindows++;busyUntil=row.target_date;}
  const missingReasons=Object.fromEntries(Object.keys(NO_PRICE).map(name=>[name,summaries.reduce((sum,item)=>sum+item.missing[name as NoPriceReason],0)])) as Record<NoPriceReason,number>;
  const done=new Set(rows.map(row=>row.list_id)),next=lists.find(list=>!done.has(list.id));
  return {horizon,dates,separateWindows,enough:dates>=MINIMUM_SEPARATE_DATES&&separateWindows>=MINIMUM_SEPARATE_WINDOWS,
   observations:summaries.reduce((sum,item)=>sum+item.priced,0),missing:Object.values(missingReasons).reduce((sum,count)=>sum+count,0),missingReasons,
   groups:Array.from({length:GROUPS},(_,group)=>({stocks:summaries.reduce((sum,item)=>sum+item.groups[group].stocks,0),mean:average(summaries.map(item=>item.groups[group].mean)),median:average(summaries.map(item=>item.groups[group].median))})),
   mean:average(summaries.map(item=>item.mean)),median:average(summaries.map(item=>item.median)),spyMean:average(rows.map(row=>row.spy_bp==null?null:Number(row.spy_bp)/10_000)),
   topMinusBottom:average(summaries.map(item=>item.topMinusBottom)),beatSpy:average(summaries.map(item=>item.beatSpy)),spearman:average(summaries.map(item=>item.spearman)),
   nextDue:next?approximateSession(next.entry_date??approximateSession(newYorkDate(Date.parse(next.published_at)),1),horizon):null};
 });
 const last=lists.at(-1);
 return {minimumDates:MINIMUM_SEPARATE_DATES,minimumWindows:MINIMUM_SEPARATE_WINDOWS,lists:lists.length,firstDate:lists[0]?.market_date??null,lastDate:last?.market_date??null,
  latest:last?{total:Number(last.total),rated:Number(last.rated),partial:Number(last.partial),insufficient:Number(last.insufficient),notRated:Number(last.not_rated)}:null,
  days:lists.slice(-130).map(list=>({date:list.market_date,measured:finished.filter(row=>row.list_id===list.id).map(row=>Number(row.horizon))})),horizons};
}
