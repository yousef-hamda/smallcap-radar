import type {MetricId,PeerFamily} from './sector-models';
import type {Snapshot} from './engine';

/** Industry percentiles. One pass over a run turns every company into a small
 * observation; the observations of one SIC-2 group become sorted value lists;
 * each company then stores only its own position in those lists, so a saved
 * rating replays from its snapshot and can be checked against the lists. */
export const INDUSTRY_GRADES_VERSION='industry-percentiles-v2' as const;
/** Distinct issuers needed at a SIC level. The company itself is one of them,
 * so nine other issuers are enough. */
export const MINIMUM_INDUSTRY_ISSUERS=10;
/** Peer ranks are shrunk toward 5 with weight n/(n+this). */
export const PEER_SHRINK_ISSUERS=10;
export type SicLevel=4|3|2;
/** `asOf` is the cutoff of the company's own rating; `availableAt` is the
 * latest publication or retrieval time among the evidence behind its ratios
 * (filings, price, capitalization). A peer counts for a company only when its
 * evidence was available at that company's cutoff. */
export type IndustryObservation={symbol:string;cik:number;family:PeerFamily;sic:number;end:string;asOf:string;availableAt:string;metrics:Partial<Record<MetricId,number>>};
/** `at` holds, beside each sorted value, the second from which it was
 * available (epoch seconds, rounded up). */
export type IndustryDistribution={version:typeof INDUSTRY_GRADES_VERSION;key:string;level:SicLevel;issuers:number;metrics:Partial<Record<MetricId,number[]>>;at:Partial<Record<MetricId,number[]>>};
export type IndustryPosition={value:number;level:SicLevel;count:number;below:number;equal:number};
export type IndustryContext={version:typeof INDUSTRY_GRADES_VERSION;family:PeerFamily;sic:number;asOf:string;metrics:Partial<Record<MetricId,IndustryPosition>>};

// Metrics that depend on the quoted price can legitimately differ between two
// listed classes of one issuer; company-level ratios cannot.
const PRICE_METRICS=new Set<MetricId>(['sales-multiple','price-sales','fcf-yield','earnings-yield','ffo-yield','book-yield']);
const levels:readonly SicLevel[]=[4,3,2];
/** Six significant digits: below reporting precision, and stable in JSON. */
export const roundMetric=(value:number)=>Number(value.toPrecision(6));
const groupKey=(family:PeerFamily,sic:number,level:SicLevel)=>`${family}:${level}:${String(sic).padStart(4,'0').slice(0,level)}`;

/** Storage groups rows by this key, so one group holds every list it needs. */
export function industryPartition(observation:Pick<IndustryObservation,'family'|'sic'>){return groupKey(observation.family,observation.sic,2);}
export function industryKeys(observation:Pick<IndustryObservation,'family'|'sic'>){return levels.map(level=>groupKey(observation.family,observation.sic,level));}

/** One vote per issuer. The newest period wins, then the first symbol; a ratio
 * on which the issuer's own listings disagree is dropped, never chosen. */
export function uniqueIndustryIssuers(observations:readonly IndustryObservation[]):IndustryObservation[]{
 const byCik=new Map<number,IndustryObservation[]>();
 for(const item of observations){const rows=byCik.get(item.cik);if(rows)rows.push(item);else byCik.set(item.cik,[item]);}
 return [...byCik].sort(([a],[b])=>a-b).flatMap(([,rows])=>{
  const end=rows.reduce((latest,row)=>row.end>latest?row.end:latest,'');
  const latest=rows.filter(row=>row.end===end).sort((a,b)=>a.symbol<b.symbol?-1:a.symbol>b.symbol?1:0),first=latest[0];
  if(latest.some(row=>row.sic!==first.sic||row.family!==first.family))return [];
  const metrics=Object.fromEntries(Object.entries(first.metrics).filter(([id,value])=>typeof value==='number'&&Number.isFinite(value)
   &&(PRICE_METRICS.has(id as MetricId)||latest.every(row=>row.metrics[id as MetricId]===undefined||row.metrics[id as MetricId]===value))));
  // Ratios agreed between listings come from the same filings; the price of
  // the chosen listing is the first's. The latest time covers both.
  const availableAt=latest.reduce((late,row)=>row.availableAt>late?row.availableAt:late,first.availableAt);
  return [{...first,availableAt,metrics}];
 });
}

/** Sorted values per group at SIC-4, SIC-3 and SIC-2. Ranks are used, never
 * averages, so one extreme company cannot move anybody else's grade. */
export function buildIndustryDistributions(observations:readonly IndustryObservation[]):IndustryDistribution[]{
 const groups=new Map<string,IndustryDistribution>();
 for(const item of uniqueIndustryIssuers(observations))for(const level of levels){
  const key=groupKey(item.family,item.sic,level);
  const group=groups.get(key)??{version:INDUSTRY_GRADES_VERSION,key,level,issuers:0,metrics:{},at:{}};
  group.issuers+=1;
  const at=availableSecond(item.availableAt);
  for(const [id,value] of Object.entries(item.metrics) as Array<[MetricId,number]>){(group.metrics[id]??=[]).push(roundMetric(value));(group.at[id]??=[]).push(at);}
  groups.set(key,group);
 }
 for(const group of groups.values())for(const id of Object.keys(group.metrics) as MetricId[]){
  const pairs=group.metrics[id]!.map((value,index)=>[value,group.at[id]![index]]).sort((a,b)=>a[0]-b[0]||a[1]-b[1]);
  group.metrics[id]=pairs.map(pair=>pair[0]);group.at[id]=pairs.map(pair=>pair[1]);
 }
 return [...groups.values()].sort((a,b)=>a.key<b.key?-1:a.key>b.key?1:0);
}

const availableSecond=(time:string)=>{const ms=Date.parse(time);return Number.isFinite(ms)?Math.ceil(ms/1000):Infinity;};

/** Place one company in the narrowest SIC group that has enough issuers for
 * each ratio separately. Ratios without a large enough group are left out.
 * Only peers whose evidence was available at the company's own cutoff count:
 * a later filing or price of another company never moves this grade. */
export function buildIndustryContext(observation:IndustryObservation|null,distributions:readonly IndustryDistribution[]):IndustryContext|undefined{
 if(!observation)return;
 const cutoff=Math.floor(Date.parse(observation.asOf)/1000);
 if(!Number.isFinite(cutoff))return;
 const byKey=new Map(distributions.filter(item=>item.version===INDUSTRY_GRADES_VERSION).map(item=>[item.key,item]));
 const metrics:IndustryContext['metrics']={};
 for(const [id,raw] of Object.entries(observation.metrics) as Array<[MetricId,number]>){
  const value=roundMetric(raw);
  for(const level of levels){
   const group=byKey.get(groupKey(observation.family,observation.sic,level)),values=group?.metrics[id],at=group?.at?.[id];
   if(!values||!at||at.length!==values.length)continue;
   let count=0,below=0,equal=0;
   for(let index=0;index<values.length;index++){
    if(!(at[index]<=cutoff))continue;
    count++;if(values[index]<value)below++;else if(values[index]===value)equal++;
   }
   if(count<MINIMUM_INDUSTRY_ISSUERS)continue;
   metrics[id]={value,level,count,below,equal};
   break;
  }
 }
 return {version:INDUSTRY_GRADES_VERSION,family:observation.family,sic:observation.sic,asOf:observation.asOf,metrics};
}

/** Mid-rank percentile on 0–10: ties share their middle position. Returns null
 * when the saved position is not this company's current ratio. */
export function industryGrade(context:IndustryContext|undefined,family:PeerFamily,sic:number,metric:MetricId,value:number,higherIsBetter:boolean,asOf:string):{grade:number;count:number;level:SicLevel}|null{
 const item=context?.metrics?.[metric];
 // A position built for another cutoff may include peers this rating could not have seen.
 if(!context||context.version!==INDUSTRY_GRADES_VERSION||context.family!==family||context.sic!==sic||context.asOf!==asOf||!item
  ||item.value!==roundMetric(value)||!Number.isInteger(item.count)||item.count<MINIMUM_INDUSTRY_ISSUERS
  ||!Number.isInteger(item.below)||!Number.isInteger(item.equal)||item.below<0||item.equal<0||item.below+item.equal>item.count||!levels.includes(item.level))return null;
 const percentile=(item.below+item.equal/2)/item.count,raw=10*(higherIsBetter?percentile:1-percentile);
 // A rank among few peers is weak evidence, so it is pulled toward the middle
 // in proportion to the group size: weight n/(n+PEER_SHRINK_ISSUERS).
 return {grade:5+(raw-5)*item.count/(item.count+PEER_SHRINK_ISSUERS),count:item.count,level:item.level};
}

/** A row clock that cannot be read, or a row newer than its run's cutoff:
 * storage marks the evaluation job failed with this message. */
export class RunCutoffError extends Error{constructor(message:string){super(message);this.name='RunCutoffError';}}
/** Rows captured further apart than this are not one point in time: rating
 * them at one cutoff would judge most of them on stale prices. */
export const MAX_RUN_CAPTURE_SPAN_DAYS=7;

/** The latest row clock of a run. A row's stored evidence can carry a stated
 * time after its clock (a history bar stamped at that day's close, or evidence
 * attached by a later stage); at its own clock such evidence was refused as
 * future evidence, and at the cutoff the same age rules apply again, so the
 * cutoff never admits anything retrieved after it.
 * Shared by storage (scan list and early list) and the replay script. */
export function runEvaluationCutoff(asOfValues:readonly unknown[],fallback:string):string{
 const times=asOfValues.map(value=>typeof value==='string'?Date.parse(value):NaN);
 if(times.some(time=>!Number.isFinite(time)))throw new RunCutoffError(`${times.filter(time=>!Number.isFinite(time)).length} row(s) have no valid clock (asOf); the run cutoff cannot be set`);
 if(!times.length)return fallback;
 // The latest row's own text, so rows already at the cutoff are unchanged;
 // equal instants written differently resolve to the first in sort order.
 const latest=Math.max(...times);
 return (asOfValues as string[]).filter((_,index)=>times[index]===latest).sort()[0];
}
/** Every row of a run is rated at the run's one cutoff, so all of them see the
 * same peers. Moving the clock forward only makes age limits stricter; the
 * row's own acquisition time is kept beside it. */
export function atRunCutoff(snapshot:Snapshot,cutoff:string):Snapshot{
 if(!cutoff||snapshot.asOf===cutoff)return snapshot;
 if(!(Date.parse(snapshot.asOf)<=Date.parse(cutoff)))throw new RunCutoffError(`row ${snapshot.symbol} has clock ${snapshot.asOf}, newer than its run cutoff ${cutoff}`);
 return {...snapshot,acquiredAt:snapshot.acquiredAt??snapshot.asOf,asOf:cutoff};
}

/** First and last capture time of a run's rows (acquiredAt, else asOf) and
 * the days between them. */
export function runCaptureSpan(captureTimes:readonly unknown[]):{days:number;first:string;last:string}{
 const times=captureTimes.map(value=>typeof value==='string'?Date.parse(value):NaN);
 if(times.some(time=>!Number.isFinite(time)))throw new RunCutoffError(`${times.filter(time=>!Number.isFinite(time)).length} row(s) have no valid capture time; the run cutoff cannot be set`);
 if(!times.length)return {days:0,first:'',last:''};
 const first=Math.min(...times),last=Math.max(...times);
 return {days:(last-first)/86_400_000,first:new Date(first).toISOString(),last:new Date(last).toISOString()};
}
/** Share of the oldest dated prices left out of the run's price span: a few
 * halted or rarely traded listings always carry an old last trade. */
export const RUN_PRICE_SPAN_IGNORED_SHARE=0.05;
/** How far apart a run's prices are (newest against the oldest after the
 * ignored share), and how far its newest price lags the run cutoff. Values
 * that are not dates are left out; with none, both are 0. */
export function runPriceSpan(priceDates:readonly unknown[],cutoff:string):{rows:number;days:number;lagDays:number;oldest:string;newest:string}{
 const times=priceDates.map(value=>typeof value==='string'?Date.parse(value):NaN).filter(Number.isFinite).sort((a,b)=>a-b);
 if(!times.length)return {rows:0,days:0,lagDays:0,oldest:'',newest:''};
 const oldest=times[Math.min(times.length-1,Math.floor(times.length*RUN_PRICE_SPAN_IGNORED_SHARE))],newest=times.at(-1)!;
 return {rows:times.length,days:(newest-oldest)/86_400_000,lagDays:Math.max(0,(Date.parse(cutoff)-newest)/86_400_000),oldest:new Date(oldest).toISOString(),newest:new Date(newest).toISOString()};
}
