import {refreshListingDirectory} from './sync-listing-directory.mjs';
import {readStorageCapacity,removeLocalTraceStore} from './storage-capacity.mjs';
import {spawn} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {schedulerDelay} from './scheduler-policy.mjs';
import {startSecBulk} from './sec-bulk-server.mjs';

try{if(removeLocalTraceStore(process.env.RAILWAY_VOLUME_MOUNT_PATH))console.log('[storage] removed local debug traces');}catch(error){console.error('[storage] debug trace removal failed',error instanceof Error?error.name:'UnknownError');}
const secBulk=await startSecBulk();
const child=spawn(process.execPath,['node_modules/vite/bin/vite.js','preview'],{stdio:'inherit',env:{...process.env,...secBulk?.env,CLOUDFLARE_INCLUDE_PROCESS_ENV:'true',WRANGLER_LOG_PATH:'.wrangler/wrangler.log'}});
let stopped=false;
for(const signal of ['SIGTERM','SIGINT'])process.on(signal,()=>{stopped=true;secBulk?.stop();child.kill(signal);});
child.on('exit',(code)=>{stopped=true;secBulk?.stop();process.exit(code??1);});
// Local development has no scheduler unless explicitly enabled. Production runs
// unattended; its secret never appears in URLs, process arguments or logs.
if(process.env.RAILWAY_VOLUME_MOUNT_PATH||process.env.RADAR_SCHEDULER_ENABLED==='1') {
 if(!process.env.BACKGROUND_SCAN_SECRET)console.error('[scheduler] disabled: BACKGROUND_SCAN_SECRET is missing');
 else void (async()=>{
  await delay(15_000);let lastLoggedAt=0,lastPhase='',directoryCheckedAt=0,consecutiveFailures=0;
  while(!stopped) {
   let tickDelayMs=2000;
   try {
    if(Date.now()-directoryCheckedAt>60_000){try{const inventory=await refreshListingDirectory();console.log('[directory]',JSON.stringify(inventory));directoryCheckedAt=Date.now()+(inventory.skipped?0:3540_000);}catch(error){console.error('[directory] refresh failed',error instanceof Error?error.name:'UnknownError');directoryCheckedAt=Date.now();}}
    let capacity=null;try{capacity=readStorageCapacity(process.env.RAILWAY_VOLUME_MOUNT_PATH);}catch(error){console.error('[scheduler] capacity inspection failed',error instanceof Error?error.name:'UnknownError');}
    const capacityHeaders=capacity?{'X-Radar-Reusable-Bytes':String(capacity.reusableBytes),'X-Radar-Filesystem-Free-Bytes':String(capacity.filesystemFreeBytes)}:{};
    const response=await fetch(`http://127.0.0.1:${process.env.PORT||4173}/__radar-scheduled`,{method:'POST',headers:{...capacityHeaders,'X-Radar-Background':process.env.BACKGROUND_SCAN_SECRET},signal:AbortSignal.timeout(150_000)});
    const result=await response.json();
    consecutiveFailures=0;
    if(!response.ok)console.error(`[scheduler] tick HTTP ${response.status}`,String(result.error??'').replace(/https?:\/\/\S+/g,'[source URL]').slice(0,300));
    else {tickDelayMs=schedulerDelay(result);const phase=String(result.projectionPublication?.runId??result.run?.id??'')+':'+String(result.projectionPublication?.cursor??result.run?.stage??'')+':'+String(result.pausedForCapacity??result.idle??result.projectionPublication?.done??'maintenance');if(phase!==lastPhase||Date.now()-lastLoggedAt>30000){console.log('[scheduler] progress',JSON.stringify({runId:result.projectionPublication?.runId??result.run?.id,stage:result.run?.stage,processed:result.run?.processed??result.projectionPublication?.processed,total:result.run?.total,cursor:result.projectionPublication?.cursor,ratingPublication:result.ratingPublication?{total:result.ratingPublication.total,offset:result.ratingPublication.offset,done:result.ratingPublication.done}:undefined,maintenance:result.maintenance?{archived:result.maintenance.archived,compacted:result.maintenance.compacted,cleaned:result.maintenance.cleaned,diagnosticsPruned:result.maintenance.diagnosticsPruned,scanRowsPruned:result.maintenance.scanRowsPruned,more:result.maintenance.more}:undefined,pausedForCapacity:result.pausedForCapacity,idle:result.idle,busy:result.busy??result.projectionPublication?.busy}));lastLoggedAt=Date.now();lastPhase=phase;}}
   }catch(error){consecutiveFailures++;console.error('[scheduler] tick failed',error instanceof Error?error.name:'UnknownError');if(error instanceof Error&&error.name==='TimeoutError')tickDelayMs=Math.min(900_000,180_000*2**Math.min(consecutiveFailures-1,3));}
   await delay(tickDelayMs);
  }
 })();
}
