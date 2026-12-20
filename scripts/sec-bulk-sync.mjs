import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {gunzipSync,gzipSync} from 'node:zlib';
import {pathToFileURL} from 'node:url';
import {SEC_BULK_FILTER_VERSION,compactCompanyFacts,compactSubmissions} from './sec-bulk-allowlist.mjs';
import {inspectArchive,listEntries,RangeReader,readEntries} from './sec-bulk-zip.mjs';
import {SEC_BULK_DATASETS,entryFile,readManifest,secBulkRoot,writeFileAtomic} from './sec-bulk-store.mjs';

const MB=1024*1024;
/** Scans pause below 256 MB free; this optional copy must never bring them there. */
export const MIN_FREE_BYTES=2048*MB;
/** Per dataset. Measured on real archives: facts 160 MB, submissions 72 MB. */
export const MAX_DATASET_BYTES=500*MB;
const compactors={companyfacts:compactCompanyFacts,submissions:compactSubmissions};
const freeBytes=directory=>{const stat=fs.statfsSync(directory);return Number(stat.bavail)*Number(stat.bsize);};

/** Every issuer the app can list: the hourly official directory plus the two
 * bundled ones. A company missing here is simply requested live. */
export function universeCiks(mountPath){
 const ciks=new Set(),add=rows=>{for(const row of rows??[]){const cik=Number(row?.cik);if(Number.isSafeInteger(cik)&&cik>0)ciks.add(cik);}};
 for(const [name,key] of [['listing-directory','rows'],['universe','companies']])try{add(JSON.parse(fs.readFileSync(new URL(`../lib/${name}.generated.json`,import.meta.url),'utf8'))[key]);}catch{/* the other sources remain */}
 const directory=path.join(mountPath,'state/v3/d1/miniflare-D1DatabaseObject');
 try{
  const files=fs.readdirSync(directory).filter(name=>name.endsWith('.sqlite')&&name!=='metadata.sqlite').sort((a,b)=>fs.statSync(path.join(directory,b)).size-fs.statSync(path.join(directory,a)).size);
  const database=new DatabaseSync(path.join(directory,files[0]),{readOnly:true});
  try{database.exec('PRAGMA busy_timeout=5000');const row=database.prepare('SELECT body_gzip FROM listing_directory_cache WHERE id=1').get();if(row)add(JSON.parse(gunzipSync(row.body_gzip)).rows);}finally{database.close();}
 }catch{/* no database yet */}
 return ciks;
}

/** Download one dataset when SEC published a new version. A restarted process
 * continues in the same generation directory and skips files already written. */
export async function syncDataset(dataset,{root,ciks,url=SEC_BULK_DATASETS[dataset],userAgent,fetchImpl=fetch,reader:readerOptions={},minFreeBytes=MIN_FREE_BYTES,maxBytes=MAX_DATASET_BYTES,maxGap,free=freeBytes,now=()=>new Date(),filter=SEC_BULK_FILTER_VERSION}){
 fs.mkdirSync(root,{recursive:true});
 const headers={'User-Agent':userAgent},archive=await inspectArchive(url,{fetchImpl,headers}),current=readManifest(root,dataset);
 if(current?.lastModified===archive.lastModified&&current.size===archive.size&&current.filter===filter&&fs.existsSync(path.join(root,dataset,current.generation)))return {dataset,skipped:'current',lastModified:archive.lastModified};
 // Never go back to an older copy.
 if(current&&Date.parse(archive.lastModified)<Date.parse(current.lastModified))return {dataset,skipped:'older',lastModified:archive.lastModified};
 // The filter is part of the name: files kept under another filter are never reused.
 const generation=`${archive.lastModified.replace(/\D/g,'').slice(0,14)}-${archive.size}-${filter}`,directory=path.join(root,dataset,generation);
 for(const name of fs.existsSync(path.join(root,dataset))?fs.readdirSync(path.join(root,dataset)):[])if(name!==generation&&name!==current?.generation)fs.rmSync(path.join(root,dataset,name),{recursive:true,force:true});
 if(free(root)<minFreeBytes){
  // Give back an unfinished copy; the published one stays until it is too old to use.
  fs.rmSync(directory,{recursive:true,force:true});
  if(current&&now()-Date.parse(current.lastModified)>2*86_400_000){fs.rmSync(path.join(root,`${dataset}.json`),{force:true});fs.rmSync(path.join(root,dataset),{recursive:true,force:true});}
  return {dataset,skipped:'low-space'};
 }
 fs.mkdirSync(directory,{recursive:true});
 const done=new Set();let bytes=0;
 for(const name of fs.readdirSync(directory)){const match=/^(\d{10})\.json\.gz$/.exec(name);if(match){done.add(Number(match[1]));bytes+=fs.statSync(path.join(directory,name)).size;}else fs.rmSync(path.join(directory,name),{force:true});}
 const reader=new RangeReader(archive,{fetchImpl,headers,...readerOptions}),cikOf=name=>{const match=/^CIK(\d{10})\.json$/.exec(name);return match?Number(match[1]):0;};
 const listed=await listEntries(reader,name=>ciks.has(cikOf(name)));
 const entries=listed.entries.filter(entry=>!done.has(cikOf(entry.name)));
 let written=0,invalid=0,unusable=0;
 for await(const {name,body} of readEntries(reader,entries,listed.directoryOffset,{...(maxGap!=null?{maxGap}:{}),onInvalid:()=>{invalid++;}})){
  const cik=cikOf(name);let value=null;try{value=compactors[dataset](JSON.parse(body),cik);}catch{invalid++;continue;}
  if(!value){unusable++;continue;}
  const packed=gzipSync(JSON.stringify(value),{level:9});bytes+=packed.length;
  if(bytes>maxBytes)throw Error(`SEC bulk ${dataset} exceeds its ${Math.round(maxBytes/MB)} MB limit`);
  if(written%100===0&&free(root)<minFreeBytes)throw Error('SEC bulk stopped: free space is low');
  writeFileAtomic(entryFile(root,dataset,generation,cik),packed);written++;
 }
 // Damage in more than a few files means the download itself is bad.
 if(invalid>Math.max(5,listed.entries.length*.01)||!(written+done.size))throw Error(`SEC bulk ${dataset} has ${invalid} damaged entries`);
 const manifest={dataset,generation,filter,size:archive.size,lastModified:archive.lastModified,retrievedAt:now().toISOString(),files:written+done.size,bytes,invalid,unusable};
 writeFileAtomic(path.join(root,`${dataset}.json`),JSON.stringify(manifest));
 for(const name of fs.readdirSync(path.join(root,dataset)))if(name!==generation)fs.rmSync(path.join(root,dataset,name),{recursive:true,force:true});
 return {...manifest,downloaded:reader.downloaded,requests:reader.requests};
}

export async function syncSecBulk({mountPath,userAgent,ciks=universeCiks(mountPath),urls=SEC_BULK_DATASETS,...options}){
 const results=[];
 for(const dataset of Object.keys(urls))try{results.push(await syncDataset(dataset,{root:secBulkRoot(mountPath),ciks,url:urls[dataset],userAgent,...options}));}
 catch(error){results.push({dataset,error:(error instanceof Error?error.message:'failed').replace(/https?:\/\/\S+/g,'[source URL]').slice(0,200)});}
 return results;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const started=Date.now(),results=await syncSecBulk({mountPath:process.env.RAILWAY_VOLUME_MOUNT_PATH,userAgent:process.env.SEC_USER_AGENT});
 console.log('[sec-bulk]',JSON.stringify({seconds:Math.round((Date.now()-started)/1000),peakMb:Math.round(process.resourceUsage().maxRSS/1024),results}));
 process.exit(results.some(result=>result.error)?1:0);
}
