/** Worker side of the nightly SEC bulk copy (scripts/sec-bulk-*.mjs). Every
 * miss, error or doubt returns null and the caller asks SEC itself, so this
 * can only save requests, never change what is known. */
const MAX_AGE_MS=2*86_400_000,TIMEOUT_MS=3_000,DOWN_MS=60_000;
// SEC files filed within this margin before the archive date may be missing from it.
const CUTOFF_MARGIN_MS=12*60*60_000;
export type SecBulkDataset='companyfacts'|'submissions';
export type SecBulkCopy={dataset:SecBulkDataset;lastModified:string;retrievedAt:string};
const copies=new WeakMap<object,SecBulkCopy>();
let downUntil=0;

function config(){
 const env=typeof process!=='undefined'?process.env:{} as Record<string,string|undefined>;
 if(env.RADAR_SEC_BULK==='0'||!env.RADAR_SEC_BULK_URL||!env.RADAR_SEC_BULK_TOKEN)return null;
 try{const url=new URL(env.RADAR_SEC_BULK_URL);return url.hostname==='127.0.0.1'?{url:url.origin,token:env.RADAR_SEC_BULK_TOKEN}:null;}catch{return null;}
}
export function secBulkTarget(url:string):{dataset:SecBulkDataset;cik:number}|null{
 const match=/^https:\/\/data\.sec\.gov\/(?:api\/xbrl\/(companyfacts)|(submissions))\/CIK(\d{10})\.json$/.exec(url);
 return match?{dataset:(match[1]??match[2]) as SecBulkDataset,cik:Number(match[3])}:null;
}
/** Download dates of a payload served from the bulk copy; undefined when live. */
export const secBulkCopy=(value:unknown):SecBulkCopy|undefined=>value&&typeof value==='object'?copies.get(value):undefined;
export const secBulkEnabled=()=>!!config()&&Date.now()>=downUntil;

async function request(path:string,now:number){
 const settings=config();if(!settings||now<downUntil)return null;
 try{
  const response=await fetch(settings.url+path,{headers:{'X-Radar-Sec-Bulk':settings.token},signal:AbortSignal.timeout(TIMEOUT_MS)});
  if(response.status===404)return null;
  if(!response.ok)throw Error(`HTTP ${response.status}`);
  const lastModified=response.headers.get('x-sec-last-modified')??'',retrievedAt=response.headers.get('x-sec-retrieved-at')??'';
  const modified=Date.parse(lastModified),retrieved=Date.parse(retrievedAt);
  if(!(now-modified<=MAX_AGE_MS&&modified<=retrieved&&retrieved<=now+60_000)){await response.body?.cancel();return null;}
  return {value:await response.json() as any,lastModified,retrievedAt};
 }catch{downUntil=now+DOWN_MS;return null;}
}

/** The bulk copy of a data.sec.gov companyfacts or submissions URL, checked for
 * issuer identity, structure and age. */
export async function readSecBulk(url:string,now=Date.now()):Promise<any|null>{
 const target=secBulkTarget(url);if(!target)return null;
 const result=await request(`/${target.dataset}/${String(target.cik).padStart(10,'0')}`,now);
 const value=result?.value;
 if(!value||typeof value!=='object'||Number(value.cik)!==target.cik)return null;
 if(target.dataset==='companyfacts'?!value.facts||typeof value.facts!=='object':!Array.isArray(value.filings?.recent?.form))return null;
 copies.set(value,{dataset:target.dataset,lastModified:result.lastModified,retrievedAt:result.retrievedAt});
 return value;
}
/** CIKs the bulk copy holds, or null when it cannot be asked. */
export async function secBulkPresent(dataset:SecBulkDataset,ciks:number[],now=Date.now()):Promise<Set<number>|null>{
 if(!ciks.length)return new Set();
 const result=await request(`/${dataset}?ciks=${ciks.slice(0,500).join(',')}`,now);
 return Array.isArray(result?.value?.present)?new Set(result.value.present.map(Number)):null;
}
const FINANCIAL_FORMS=new Set(['10-K','10-K/A','10-Q','10-Q/A','20-F','20-F/A','40-F','40-F/A','6-K','6-K/A','10-KT','10-QT']);
/** True when the issuer filed a report the facts copy may not contain yet. */
export function factsPredateFiling(facts:unknown,submissions:any):boolean{
 const copy=secBulkCopy(facts);if(!copy)return false;
 const recent=submissions?.filings?.recent,cutoff=Date.parse(copy.lastModified)-CUTOFF_MARGIN_MS;
 if(!Array.isArray(recent?.form))return false;
 return recent.form.some((form:string,index:number)=>{
  if(!FINANCIAL_FORMS.has(form))return false;
  const accepted=Date.parse(recent.acceptanceDateTime?.[index]??''),filed=Date.parse(`${recent.filingDate?.[index]}T23:59:59Z`);
  return (Number.isFinite(accepted)?accepted:filed)>cutoff;
 });
}
