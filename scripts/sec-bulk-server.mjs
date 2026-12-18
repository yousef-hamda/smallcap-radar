import fs from 'node:fs';
import http from 'node:http';
import {randomBytes,timingSafeEqual} from 'node:crypto';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {SEC_BULK_DATASETS,entryFile,readManifest,secBulkRoot} from './sec-bulk-store.mjs';

const CHECK_INTERVAL_MS=60*60_000,RETRY_INTERVAL_MS=15*60_000,MAX_SYNC_MS=3*60*60_000;

/** Loopback-only, token-protected access for the worker, which has no file
 * system. It serves files written by the sync process and nothing else. */
export async function listenSecBulk(mountPath){
 const root=secBulkRoot(mountPath),token=randomBytes(32).toString('hex'),expected=Buffer.from(token);
 const server=http.createServer((request,response)=>{
  const end=(status,body='',headers={})=>{response.writeHead(status,{'Cache-Control':'no-store',...headers});response.end(body);};
  try{
   const given=Buffer.from(String(request.headers['x-radar-sec-bulk']??''));
   if(given.length!==expected.length||!timingSafeEqual(given,expected))return end(403);
   const url=new URL(request.url,'http://127.0.0.1'),[,dataset,id]=url.pathname.split('/');
   if(request.method!=='GET'||!Object.hasOwn(SEC_BULK_DATASETS,dataset))return end(404);
   const manifest=readManifest(root,dataset);if(!manifest)return end(404);
   const dates={'X-Sec-Last-Modified':manifest.lastModified,'X-Sec-Retrieved-At':manifest.retrievedAt};
   if(!id){
    const ciks=(url.searchParams.get('ciks')??'').split(',').filter(value=>/^\d{1,10}$/.test(value)).slice(0,500).map(Number);
    return end(200,JSON.stringify({present:ciks.filter(cik=>fs.existsSync(entryFile(root,dataset,manifest.generation,cik)))}),{...dates,'Content-Type':'application/json'});
   }
   if(!/^\d{10}$/.test(id))return end(404);
   fs.readFile(entryFile(root,dataset,manifest.generation,Number(id)),(error,body)=>error?end(404):end(200,body,{...dates,'Content-Type':'application/json','Content-Encoding':'gzip','Content-Length':body.length}));
  }catch{end(500);}
 });
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
 server.unref();
 return {server,token,url:`http://127.0.0.1:${server.address().port}`};
}

/** Start the listener and the hourly check in a separate process with a small
 * heap. RADAR_SEC_BULK=0, a missing volume or a missing SEC contact leaves the
 * worker on live SEC requests; so does every failure in here. */
export async function startSecBulk(environment=process.env){
 const mountPath=environment.RAILWAY_VOLUME_MOUNT_PATH;
 if(environment.RADAR_SEC_BULK==='0'||!mountPath||!environment.SEC_USER_AGENT)return null;
 try{
  const {server,token,url}=await listenSecBulk(mountPath);let child=null,timer=null,stopped=false;
  const run=()=>{
   if(stopped)return;
   child=spawn(process.execPath,['--max-old-space-size=384',fileURLToPath(new URL('./sec-bulk-sync.mjs',import.meta.url))],{stdio:'inherit',env:environment});
   const limit=setTimeout(()=>child?.kill('SIGKILL'),MAX_SYNC_MS);limit.unref();
   let settled=false;const next=code=>{if(settled)return;settled=true;clearTimeout(limit);child=null;if(!stopped){timer=setTimeout(run,code===0?CHECK_INTERVAL_MS:RETRY_INTERVAL_MS);timer.unref();}};
   child.once('error',()=>next(1));child.once('exit',next);
  };
  timer=setTimeout(run,60_000);timer.unref();
  return {env:{RADAR_SEC_BULK_URL:url,RADAR_SEC_BULK_TOKEN:token},stop(){stopped=true;clearTimeout(timer);child?.kill('SIGTERM');server.close();}};
 }catch(error){console.error('[sec-bulk] disabled',error instanceof Error?error.name:'UnknownError');return null;}
}
