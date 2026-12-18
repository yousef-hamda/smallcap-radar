/** Lossless, versioned storage for durable chart history. Plain JSON rows from
 * earlier releases stay readable while new scan rows use much less disk. */
import type {HistoricalResult} from './providers';
const marker='radar-history-gzip-v1';

function toBase64(bytes:Uint8Array){
 let binary='';
 for(let offset=0;offset<bytes.length;offset+=32_768)binary+=String.fromCharCode(...bytes.subarray(offset,offset+32_768));
 return btoa(binary);
}

function fromBase64(encoded:string){
 const binary=atob(encoded),bytes=new Uint8Array(binary.length);
 for(let index=0;index<binary.length;index++)bytes[index]=binary.charCodeAt(index);
 return bytes;
}

export async function encodeHistoryCache(value:unknown):Promise<string>{
 const text=JSON.stringify(value);
 const buffer=await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
 return JSON.stringify({__cache:marker,data:toBase64(new Uint8Array(buffer))});
}

export async function decodeHistoryCache(payload:string):Promise<unknown>{
 const value=JSON.parse(payload);
 if(value?.__cache!==marker)return value;
 if(typeof value.data!=='string')throw Error('Compressed history cache is malformed');
 const bytes=fromBase64(value.data);
 const text=await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
 return JSON.parse(text);
}

type CachedHistory=HistoricalResult;
const SPLIT_ADJUSTED_SOURCE='Yahoo Finance chart API · split-adjusted daily history';
const DAY=86_400_000,MIN_OVERLAP_BARS=5,OVERLAP_DAYS=14,MAX_INCREMENTAL_AGE_DAYS=30;
export const HISTORY_CACHE_DAYS=550;

/** Days to request so that the answer overlaps the cached bars, or null when
 * the cache cannot be extended safely and a full request is required. Every row
 * is fetched in full again after 30 days, so late provider corrections arrive. */
export function incrementalHistoryDays(cached:CachedHistory,now:string,lookbackDays:number):number|null{
 if(!cached.source.startsWith(SPLIT_ADJUSTED_SOURCE)||!Array.isArray(cached.splits))return null;
 const fullAt=Date.parse(cached.fullFetchedAt??cached.retrievedAt),last=Date.parse(cached.history.at(-1)?.date??'');
 if(!Number.isFinite(fullAt)||!Number.isFinite(last)||Date.parse(now)-fullAt>MAX_INCREMENTAL_AGE_DAYS*DAY||last>Date.parse(now))return null;
 const coveredFrom=Date.parse(cached.retrievedAt)-(cached.requestedLookbackDays??HISTORY_CACHE_DAYS)*DAY;
 if(!(coveredFrom<=Date.parse(now)-lookbackDays*DAY+DAY))return null;
 return Math.ceil((Date.parse(now)-last)/DAY)+OVERLAP_DAYS;
}

/** Join new bars to cached ones. Yahoo rewrites all earlier prices after a
 * split, so the bars present in both answers must agree; any disagreement,
 * missing bar or split event returns null and the caller fetches everything. */
export function mergeRecentHistory(cached:CachedHistory,recent:CachedHistory,now:string):CachedHistory|null{
 if(!recent.source.startsWith(SPLIT_ADJUSTED_SOURCE)||!Array.isArray(recent.splits)||recent.splits.length||!recent.history.length||!Array.isArray(cached.splits))return null;
 const first=recent.history[0].date,last=cached.history.at(-1)!.date,old=new Map(cached.history.filter(bar=>bar.date>=first).map(bar=>[bar.date,bar.close]));
 const overlap=recent.history.filter(bar=>bar.date<=last);
 if(overlap.length<MIN_OVERLAP_BARS||overlap.length!==old.size)return null;
 for(const bar of overlap){const before=old.get(bar.date);if(!before||!bar.close||Math.abs(bar.close-before)>Math.max(.0001,before*.002))return null;}
 const from=new Date(Date.parse(now)-HISTORY_CACHE_DAYS*DAY).toISOString().slice(0,10);
 let url=recent.url;
 // The same endpoint with the original start date returns this combined range.
 try{const combined=new URL(recent.url),start=new URL(cached.url).searchParams.get('period1');if(start&&combined.searchParams.has('period1')){combined.searchParams.set('period1',start);url=combined.toString();}}catch{/* keep the recent request's own URL */}
 return {...recent,url,history:[...cached.history.filter(bar=>bar.date<first&&bar.date>=from),...recent.history],splits:cached.splits,
  splitReviewCoverageStart:cached.splitReviewCoverageStart??cached.history[0].date,
  requestedLookbackDays:Math.floor((Date.parse(now)-Date.parse(cached.retrievedAt))/DAY)+(cached.requestedLookbackDays??HISTORY_CACHE_DAYS),
  fullFetchedAt:cached.fullFetchedAt??cached.retrievedAt};
}
