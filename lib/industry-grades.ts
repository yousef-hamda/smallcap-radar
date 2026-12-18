import type {MetricId,PeerFamily} from './sector-models';

/** Industry percentiles. One pass over a run turns every company into a small
 * observation; the observations of one SIC-2 group become sorted value lists;
 * each company then stores only its own position in those lists, so a saved
 * rating replays from its snapshot and can be checked against the lists. */
export const INDUSTRY_GRADES_VERSION='industry-percentiles-v1' as const;
/** Distinct issuers, the company itself included, needed at a SIC level. */
export const MINIMUM_INDUSTRY_ISSUERS=10;
/** Peer ranks are shrunk toward 5 with weight n/(n+this). */
export const PEER_SHRINK_ISSUERS=10;
export type SicLevel=4|3|2;
export type IndustryObservation={symbol:string;cik:number;family:PeerFamily;sic:number;end:string;metrics:Partial<Record<MetricId,number>>};
export type IndustryDistribution={version:typeof INDUSTRY_GRADES_VERSION;key:string;level:SicLevel;issuers:number;metrics:Partial<Record<MetricId,number[]>>};
export type IndustryPosition={value:number;level:SicLevel;count:number;below:number;equal:number};
export type IndustryContext={version:typeof INDUSTRY_GRADES_VERSION;family:PeerFamily;sic:number;metrics:Partial<Record<MetricId,IndustryPosition>>};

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
  return [{...first,metrics}];
 });
}

/** Sorted values per group at SIC-4, SIC-3 and SIC-2. Ranks are used, never
 * averages, so one extreme company cannot move anybody else's grade. */
export function buildIndustryDistributions(observations:readonly IndustryObservation[]):IndustryDistribution[]{
 const groups=new Map<string,IndustryDistribution>();
 for(const item of uniqueIndustryIssuers(observations))for(const level of levels){
  const key=groupKey(item.family,item.sic,level);
  const group=groups.get(key)??{version:INDUSTRY_GRADES_VERSION,key,level,issuers:0,metrics:{}};
  group.issuers+=1;
  for(const [id,value] of Object.entries(item.metrics) as Array<[MetricId,number]>)(group.metrics[id]??=[]).push(roundMetric(value));
  groups.set(key,group);
 }
 for(const group of groups.values())for(const values of Object.values(group.metrics))values!.sort((a,b)=>a-b);
 return [...groups.values()].sort((a,b)=>a.key<b.key?-1:a.key>b.key?1:0);
}

const lowerBound=(values:readonly number[],target:number,inclusive:boolean)=>{
 let low=0,high=values.length;
 while(low<high){const middle=(low+high)>>1;if(inclusive?values[middle]<=target:values[middle]<target)low=middle+1;else high=middle;}
 return low;
};

/** Place one company in the narrowest SIC group that has enough issuers for
 * each ratio separately. Ratios without a large enough group are left out. */
export function buildIndustryContext(observation:IndustryObservation|null,distributions:readonly IndustryDistribution[]):IndustryContext|undefined{
 if(!observation)return;
 const byKey=new Map(distributions.filter(item=>item.version===INDUSTRY_GRADES_VERSION).map(item=>[item.key,item]));
 const metrics:IndustryContext['metrics']={};
 for(const [id,raw] of Object.entries(observation.metrics) as Array<[MetricId,number]>){
  const value=roundMetric(raw);
  for(const level of levels){
   const values=byKey.get(groupKey(observation.family,observation.sic,level))?.metrics[id];
   if(!values||values.length<MINIMUM_INDUSTRY_ISSUERS)continue;
   const below=lowerBound(values,value,false);
   metrics[id]={value,level,count:values.length,below,equal:lowerBound(values,value,true)-below};
   break;
  }
 }
 return {version:INDUSTRY_GRADES_VERSION,family:observation.family,sic:observation.sic,metrics};
}

/** Mid-rank percentile on 0–10: ties share their middle position. Returns null
 * when the saved position is not this company's current ratio. */
export function industryGrade(context:IndustryContext|undefined,family:PeerFamily,sic:number,metric:MetricId,value:number,higherIsBetter:boolean):{grade:number;count:number;level:SicLevel}|null{
 const item=context?.metrics?.[metric];
 if(!context||context.version!==INDUSTRY_GRADES_VERSION||context.family!==family||context.sic!==sic||!item
  ||item.value!==roundMetric(value)||!Number.isInteger(item.count)||item.count<MINIMUM_INDUSTRY_ISSUERS
  ||!Number.isInteger(item.below)||!Number.isInteger(item.equal)||item.below<0||item.equal<0||item.below+item.equal>item.count||!levels.includes(item.level))return null;
 const percentile=(item.below+item.equal/2)/item.count,raw=10*(higherIsBetter?percentile:1-percentile);
 // A rank among few peers is weak evidence, so it is pulled toward the middle
 // in proportion to the group size: weight n/(n+PEER_SHRINK_ISSUERS).
 return {grade:5+(raw-5)*item.count/(item.count+PEER_SHRINK_ISSUERS),count:item.count,level:item.level};
}
