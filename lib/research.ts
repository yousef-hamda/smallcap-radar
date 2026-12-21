import type {Snapshot,Provenance} from './engine';
import {derivedEvidence,usableEvidence,validEvidenceDate} from './evidence';

function yahooSplitEvidence(evidence:Provenance):boolean {
 if(!evidence.source.includes('Yahoo Finance chart API')||!evidence.source.includes('split events'))return false;
 try {
  const url=new URL(evidence.url??'');
  return url.protocol==='https:'&&['query1.finance.yahoo.com','query2.finance.yahoo.com'].includes(url.hostname)
   &&url.searchParams.get('events')?.includes('splits')===true;
 }catch{return false;}
}

/** A split-adjusted chart is not proof that a reported share-count change was
 * reconciled. The latter needs both the SEC observation and the split-event
 * response for the same reporting interval. */
export function hasVerifiedShareRatio(snapshot:Snapshot):boolean {
 const shares=snapshot.provenance.shareCountRatio,dilution=snapshot.provenance.dilution;
 if(snapshot.splitAdjusted!==true||!Number.isFinite(snapshot.shareCountRatio)||!(snapshot.shareCountRatio!>0)
  ||!Number.isFinite(snapshot.dilution)||Math.abs(snapshot.shareCountRatio!-1-snapshot.dilution!)>1e-8
  ||!shares||!dilution||shares.source!=='SEC share counts + Yahoo split events'
  ||dilution.source!==shares.source||shares.periodStart!==dilution.periodStart||shares.periodEnd!==dilution.periodEnd
  ||!validEvidenceDate(shares.periodStart)||!validEvidenceDate(shares.periodEnd)
  ||Date.parse(shares.periodStart!)>=Date.parse(shares.periodEnd!)
  ||!usableEvidence(shares,snapshot.asOf)||!usableEvidence(dilution,snapshot.asOf))return false;
 const dependencies=shares.dependencies;
 if(!Array.isArray(dependencies)||dependencies.length!==2)return false;
 const [sec,market]=dependencies;
 if(sec.source!=='SEC reported share ratio; corporate actions unverified'
  ||sec.periodStart!==shares.periodStart||sec.periodEnd!==shares.periodEnd
  ||!usableEvidence(sec,snapshot.asOf)||!usableEvidence(market,snapshot.asOf)||!yahooSplitEvidence(market))return false;
 try {
  const secUrl=new URL(sec.url??'');
  return secUrl.protocol==='https:'&&secUrl.hostname==='data.sec.gov';
 }catch{return false;}
}

/** Extend only the market-history requests that can cover a reported SEC
 * share interval. Older intervals remain unverified instead of expanding
 * every cached chart or fetching unbounded years of bars. */
export function shareReviewHistoryDays(snapshot:Snapshot,asOf:string):number {
 const shares=snapshot.provenance.shareCountRatio;
 if(hasVerifiedShareRatio(snapshot)||shares?.source!=='SEC reported share ratio; corporate actions unverified'
  ||!validEvidenceDate(shares.periodStart)||!validEvidenceDate(shares.periodEnd))return 550;
 const age=Math.ceil((Date.parse(asOf)-Date.parse(shares.periodStart!))/86_400_000);
 if(!Number.isFinite(age)||age<0||age+14>1100)return 550;
 return Math.max(550,age+14);
}

/** Only a complete, valid split-event response can verify reported shares. */
export function reviewShareSplits(snapshot:Snapshot,events:{date:string;factor:number}[]|null|undefined,coverageStart:string,coverageEnd:string,evidence:Provenance):Snapshot {
 if(hasVerifiedShareRatio(snapshot))return snapshot;
 const shares=snapshot.provenance.shareCountRatio;
 if(!Array.isArray(events)||shares?.source!=='SEC reported share ratio; corporate actions unverified'||!shares.periodStart||!shares.periodEnd||!usableEvidence(shares,snapshot.asOf)||!usableEvidence(evidence,snapshot.asOf)||!yahooSplitEvidence(evidence))return snapshot;
 if(!strictDate(coverageStart)||!strictDate(coverageEnd)||!strictDate(shares.periodStart)||!strictDate(shares.periodEnd)||coverageStart>coverageEnd)return snapshot;
 const start=Date.parse(shares.periodStart),end=Date.parse(shares.periodEnd);
 if(!Number.isFinite(start)||!Number.isFinite(end)||start>=end||!(Date.parse(coverageStart)<=start)||!(Date.parse(coverageEnd)>=end))return snapshot;
 if(!Number.isFinite(snapshot.shareCountRatio)||snapshot.shareCountRatio!<=0)return snapshot;
 const unique=new Map<string,number>();
 for(const event of events){
  if(!strictDate(event.date)||!Number.isFinite(event.factor)||event.factor<=0||!Number.isFinite(Date.parse(snapshot.asOf))||Date.parse(`${event.date}T00:00:00Z`)>Date.parse(snapshot.asOf))return snapshot;
  if(unique.has(event.date)&&unique.get(event.date)!==event.factor)return snapshot;
  unique.set(event.date,event.factor);
 }
 // A count dated before a split but filed after it may already be restated.
 // Whether the filer did so is unknown, so the interval stays unreviewed.
 for(const observation of shares.dependencies??[])for(const [date,value] of unique)
  if(value!==1&&date>observation.periodEnd&&Date.parse(`${date}T00:00:00Z`)<=Date.parse(observation.availableAt))return snapshot;
 let factor=1;
 for(const [date,value] of unique)if(Date.parse(date)>start&&Date.parse(date)<=end)factor*=value;
 const ratio=snapshot.shareCountRatio!/factor;
 if(!Number.isFinite(ratio)||ratio<=0)return snapshot;
 const p=derivedEvidence('SEC share counts + Yahoo split events',[shares,evidence],snapshot.asOf,`reported share ratio / split factor ${factor}`);
 if(!p)return snapshot;
 const adjusted={...p,url:evidence.url,tag:`${p.tag}; SEC shares: ${shares.url??shares.source}`,periodStart:shares.periodStart,periodEnd:shares.periodEnd};
 return {...snapshot,shareCountRatio:ratio,dilution:ratio-1,splitAdjusted:true,provenance:{...snapshot.provenance,dilution:adjusted,shareCountRatio:adjusted},dataIssues:snapshot.dataIssues?.filter(issue=>!issue.includes('corporate actions'))};
}
export type OutcomeBar={date:string;close:number};
export type CompletedSessionQuote={price:number;dailyChange:number;periodEnd:string};
function strictDate(value:unknown):value is string {
 if(typeof value!=='string'||!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(value))return false;
 const stamp=Date.parse(`${value}T00:00:00Z`);
 return Number.isFinite(stamp)&&new Date(stamp).toISOString().slice(0,10)===value;
}
function dailyDate(value:string):number {
 if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value))return NaN;
 const stamp=Date.parse(`${value}T00:00:00Z`);
 return Number.isFinite(stamp)&&new Date(stamp).toISOString().slice(0,10)===value?stamp:NaN;
}
function disclosureDate(value:string):number {
 if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value)||!Number.isFinite(dailyDate(value.slice(0,10))))return NaN;
 return Date.parse(value);
}
/** Conflicting duplicates invalidate a history rather than picking whichever
 * provider row happened to arrive last. Identical duplicates count once. */
function cleanHistory<T extends {date:string;close:number;low?:number|null}>(rows:T[],asOf?:string):T[] {
 const cutoff=asOf===undefined?Infinity:disclosureDate(asOf);
 if(Number.isNaN(cutoff))return [];
 const unique=new Map<string,T>();
 for(const row of rows){
  const stamp=dailyDate(row.date);
  // Match the provider's conservative completed-session availability (21:00
  // UTC). A date-only cutoff cannot see that day's eventual closing price.
  if(!Number.isFinite(stamp)||![1,2,3,4,5].includes(new Date(stamp).getUTCDay())||!Number.isFinite(row.close)||row.close<=0||stamp+21*60*60_000>cutoff)continue;
  const prior=unique.get(row.date);
  if(prior&&(prior.close!==row.close||(prior.low??null)!==(row.low??null)))return [];
  unique.set(row.date,row);
 }
 return [...unique.values()].sort((a,b)=>a.date<b.date?-1:a.date>b.date?1:0);
}
/**
 * Return the last fully observed close and its close-to-close change.
 * Radar cards call this value "last session", so it must never be derived
 * from a live/intraday quote. Providers may return bars in either order.
 */
export function completedSessionQuote(rows:{date:string;close:number}[],asOf?:string):CompletedSessionQuote|null{
 const valid=cleanHistory(rows,asOf);
 const current=valid.at(-1),previous=valid.at(-2);
 if(!current||!previous||!(previous.close>0))return null;
 return {price:current.close,dailyChange:current.close/previous.close-1,periodEnd:current.date};
}
export type OpportunityHorizonMonths=1|3|6|12;
export function horizonDate(entryDate:string,months:OpportunityHorizonMonths){
 if(!/^\d{4}-\d{2}-\d{2}$/.test(entryDate)||!Number.isInteger(months)||![1,3,6,12].includes(months))throw Error('Invalid entry date or opportunity horizon');
 const date=new Date(`${entryDate}T00:00:00Z`);if(!Number.isFinite(date.getTime())||date.toISOString().slice(0,10)!==entryDate)throw Error('Invalid entry date');
 const day=date.getUTCDate();date.setUTCDate(1);date.setUTCMonth(date.getUTCMonth()+months);const last=new Date(Date.UTC(date.getUTCFullYear(),date.getUTCMonth()+1,0)).getUTCDate();date.setUTCDate(Math.min(day,last));return date.toISOString().slice(0,10);
}
/**
 * Measure a point-in-time price-only forward return at a requested Opportunity
 * horizon. It has no target/stop rule and never invents a quote after missing
 * history. Dividends and corporate-action total return are deliberately not
 * implied by this price-only outcome.
 */
export function simulateForwardReturn(entry:number,entryDate:string,bars:OutcomeBar[],months:OpportunityHorizonMonths,cost={slippageBps:0,commission:0,shares:1}){
 if(!(entry>0)||!Number.isFinite(entry)||!Number.isFinite(cost.slippageBps)||cost.slippageBps<0||cost.slippageBps>=10000||!Number.isFinite(cost.commission)||cost.commission<0||!Number.isFinite(cost.shares)||!(cost.shares>0))throw Error('Invalid entry or costs');
 const targetDate=horizonDate(entryDate,months);
 const valid=bars.filter(bar=>{if(!/^\d{4}-\d{2}-\d{2}$/.test(bar.date)||!Number.isFinite(bar.close)||bar.close<=0)return false;const stamp=Date.parse(`${bar.date}T00:00:00Z`);return Number.isFinite(stamp)&&new Date(stamp).toISOString().slice(0,10)===bar.date}).sort((a,b)=>a.date.localeCompare(b.date));
 const horizonRows=valid.filter(bar=>bar.date>=targetDate&&bar.date>=entryDate);
 const exitDate=horizonRows[0]?.date;
 const exitCandidates=exitDate?horizonRows.filter(bar=>bar.date===exitDate):[];
 if(new Set(exitCandidates.map(bar=>bar.close)).size>1)return {status:'CENSORED' as const,reason:'conflicting_daily_closes',targetDate,months,priceReturnOnly:true,netReturn:null,exitDate};
 const exit=exitCandidates[0];
 if(!exit)return {status:'CENSORED' as const,reason:'history_ends_before_horizon',targetDate,months,priceReturnOnly:true,netReturn:null,exitDate:null};
 const lagDays=(Date.parse(`${exit.date}T00:00:00Z`)-Date.parse(`${targetDate}T00:00:00Z`))/86_400_000;
 if(lagDays<0||lagDays>7)return {status:'CENSORED' as const,reason:'no_close_near_horizon',targetDate,months,priceReturnOnly:true,netReturn:null,exitDate:null};
 const slip=cost.slippageBps/1e4,paid=entry*(1+slip)*cost.shares+cost.commission,received=exit.close*(1-slip)*cost.shares-cost.commission;
 return {status:'OBSERVED' as const,reason:'horizon_close',targetDate,months,entryDate,exitDate:exit.date,entry,exit:exit.close,lagDays,priceReturnOnly:true,netReturn:received/paid-1,convention:'first observed completed close on or after horizon; price return only; no target or stop'};
}
export function pointInTime<T extends {availableAt?:string;periodEnd:string}>(rows:T[],at:string){const cutoff=disclosureDate(at);if(!Number.isFinite(cutoff))throw Error('Invalid cutoff');return rows.filter(r=>{const period=disclosureDate(r.periodEnd),t=r.availableAt?disclosureDate(r.availableAt):period+60*864e5;return Number.isFinite(period)&&period<=cutoff&&Number.isFinite(t)&&period<=t&&t<=cutoff}).map(r=>({...r,availabilityEstimated:!r.availableAt}));}
export function firmHoldout(firmId:string,salt:string){if(!salt)throw Error('Permanent salt required');let n=2166136261;for(const c of `${salt}:${firmId}`){n^=c.charCodeAt(0);n=Math.imul(n,16777619)}const bucket=(n>>>0)%100;return bucket<60?'train':bucket<80?'validation':bucket<90?'locked':'final';}
export function bonferroni(p:number,experiments:number){if(p<0||p>1||!Number.isInteger(experiments)||experiments<1)throw Error('Invalid experiment');return Math.min(1,p*experiments)}
export function firmBootstrap(rows:{firm:string;value:number}[],iterations=1000,seed=42){if(!rows.length||iterations<1)throw Error('No observations');const firms=[...new Set(rows.map(r=>r.firm))].sort(),groups=firms.map(f=>rows.filter(r=>r.firm===f).map(r=>r.value));const rand=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296};const estimates=[];for(let i=0;i<iterations;i++){const sample=[];for(let j=0;j<firms.length;j++)sample.push(...groups[Math.floor(rand()*firms.length)]);estimates.push(sample.reduce((a,b)=>a+b,0)/sample.length)}estimates.sort((a,b)=>a-b);return {unit:'firm',firms:firms.length,low:estimates[Math.floor(iterations*.025)],high:estimates[Math.min(iterations-1,Math.floor(iterations*.975))]};}
export function splitAdjustedDilution(current:number,previous:number,splitFactor:number){return current>0&&previous>0&&splitFactor>0?current/(previous*splitFactor)-1:null;}
export function ma30Weeks(rows:{date:string;close:number}[],asOf:string){const cutoff=new Date(asOf);if(!Number.isFinite(cutoff.getTime()))return null;const day=cutoff.getUTCDay();const monday=new Date(cutoff);monday.setUTCDate(cutoff.getUTCDate()-((day+6)%7));monday.setUTCHours(0,0,0,0);const weeks=new Map<string,{date:string;close:number}>();for(const r of cleanHistory(rows,asOf)){const d=new Date(r.date+'T00:00:00Z');if(d>=monday)continue;d.setUTCDate(d.getUTCDate()-((d.getUTCDay()+6)%7));const key=d.toISOString().slice(0,10);if(!weeks.has(key)||weeks.get(key)!.date<r.date)weeks.set(key,r)}const last=[...weeks.entries()].sort((a,b)=>a[0].localeCompare(b[0])).slice(-30);if(last.length<30)return null;for(let i=1;i<last.length;i++)if(Date.parse(last[i][0])-Date.parse(last[i-1][0])!==7*864e5)return null;return last.reduce((n,[,r])=>n+r.close,0)/30;}
export function opportunityHistoryMetrics(rows:{date:string;close:number;low?:number|null}[],asOf:string){
 const valid=cleanHistory(rows,asOf);
 const last=valid.at(-1); if(!last)return {return12m:null,low52w:null,ma30w:null};
 const cutoff=Date.parse(last.date)-365*86_400_000;
 const year=valid.filter((r)=>Date.parse(r.date)>=cutoff);
 const prior=valid.filter((r)=>Date.parse(r.date)<=cutoff).at(-1);
 const return12m=prior&&Date.parse(prior.date)>=cutoff-7*86_400_000?last.close/prior.close-1:null;
 const low52w=year.length>=240?Math.min(...year.map((r)=>r.low!=null&&Number.isFinite(r.low)&&r.low>0?r.low:r.close)):null;
 const ma30w=ma30Weeks(valid.map((r)=>({date:r.date,close:r.close})),asOf);
 return {return12m,low52w,ma30w};
}

/** The snapshot clock after a history fetch: the later of the stage clock and
 * the fetch time, so evidence retrieved in this stage is never "from the future". */
export function scanEvidenceAsOf(now: string, retrievedAt: string | undefined, clock = Date.now()): string {
  // Never past the real clock: a skewed or corrupt cached time cannot move the cutoff into the future.
  const fetched = retrievedAt ? Math.min(Date.parse(retrievedAt), clock) : Number.NaN;
  return Number.isFinite(fetched) && fetched > Date.parse(now) ? new Date(fetched).toISOString() : now;
}
