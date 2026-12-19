import {recordScanCapacity,MIN_SCAN_FILESYSTEM_BYTES} from './scan-capacity';
import {readCompleteDirectory} from './directory-cache';
import {maintainHistoricalStorage} from './snapshot-archive';
import {db,ensureSchema,currentHash,advanceRunEvaluationsBatch,publishResearchFitRankProjectionBatch,publishRunAggregatesBatch} from './storage';
import {opportunitySpecHash} from './opportunity-spec';
import {processScanBatch,startScan} from './scanner';
import {scoreboardTick} from './scoreboard';

// Rating slices hold the server; past 4 s, page reads queue behind them.
const EVALUATION_BUDGET_MS=4_000;

/** One bounded tick; durable scanner leases arbitrate scheduler, browser and batons. */
export async function scheduledScanTick(now=Date.now(),capacity?:{reusableBytes:number;filesystemFreeBytes:number}) {
 await ensureSchema();
 if(capacity)await recordScanCapacity(capacity,now);
 // Archive compaction and cache eviction also write SQLite pages and a WAL.
 // Pause those writes at the same physical reserve as source acquisition.
 if(capacity&&capacity.filesystemFreeBytes<MIN_SCAN_FILESYSTEM_BYTES)return {pausedForCapacity:true};
 const recoverable=await db().prepare("SELECT id FROM strategy_runs WHERE strategy_hash=? AND status='failed' AND stage=0 AND error LIKE 'Complete official listing inventory unavailable:%' ORDER BY updated_at DESC LIMIT 1").bind(currentHash()).first() as any;
 if(recoverable&&await readCompleteDirectory())await db().prepare("UPDATE strategy_runs SET status='running',error=NULL,retry_queue='[]',lease_until=0,updated_at=? WHERE id=? AND status='failed' AND stage=0").bind(new Date(now).toISOString(),recoverable.id).run();
 const active=await db().prepare("SELECT id,lease_until,stage,offset,processed,total,status FROM strategy_runs WHERE strategy_hash=? AND source LIKE 'Bulk Quotes/%' AND status IN ('running','partial') AND stage<13 ORDER BY updated_at DESC,created_at DESC LIMIT 1").bind(currentHash()).first() as any;
 // Finish the newest completed scan's ratings first, even while a newer scan is
 // active: otherwise they stay half calculated until that scan ends.
 // Only runs measured under the current method: an older run lacks inputs the
 // current rubric needs, and re-rating it would replace the list shown (kept,
 // marked previous method) with a mostly unrated one.
 const candidate=await db().prepare("SELECT r.id,v.revision,v.rubric_hash,COALESCE(rv.revision,0) AS current_revision FROM strategy_runs r LEFT JOIN opportunity_rank_versions v ON v.run_id=r.id LEFT JOIN opportunity_rating_versions rv ON rv.run_id=r.id WHERE r.strategy_hash=? AND r.status IN ('complete','partial') AND (r.stage>=13 OR r.source='import') AND EXISTS(SELECT 1 FROM fundamental_snapshots s WHERE s.run_id=r.id) AND NOT EXISTS(SELECT 1 FROM opportunity_evaluation_jobs j WHERE j.run_id=r.id AND j.phase='failed' AND j.rubric_hash=? AND j.expected_revision=COALESCE(rv.revision,0)) ORDER BY CASE WHEN r.source LIKE '%· full' THEN 0 ELSE 1 END,r.updated_at DESC,r.created_at DESC LIMIT 1").bind(currentHash(),opportunitySpecHash()).first() as any;
 if(candidate&&(!candidate.rubric_hash||candidate.rubric_hash!==opportunitySpecHash()||Number(candidate.revision)!==Number(candidate.current_revision))){
  // Slices run back to back for a few seconds: one 80-row slice per two-second
  // tick left a whole run's ratings half calculated for many minutes.
  try{let evaluationRepair=await advanceRunEvaluationsBatch(String(candidate.id),80);const started=Date.now();
   // A slice that leaves the phase and cursor unchanged made no progress; stop
   // rather than spin until the budget runs out.
   for(let previous='';!evaluationRepair.done&&!evaluationRepair.busy&&!(evaluationRepair as any).failed&&Date.now()-started<EVALUATION_BUDGET_MS;){
    const position=`${evaluationRepair.phase}:${evaluationRepair.cursor}`;if(position===previous)break;previous=position;
    evaluationRepair=await advanceRunEvaluationsBatch(String(candidate.id),80);
   }if(!active||!evaluationRepair.busy&&!(evaluationRepair as any).failed)return {evaluationRepair};}
  // A broken old scan must not stop the active one from collecting data.
  catch(error){if(!active)throw error;console.error('[scheduler] rating repair failed',error instanceof Error?error.message.slice(0,200):'unknown');}
 }
 if(active&&Number(active.lease_until)>now){const aggregateRun=await db().prepare("SELECT r.id FROM strategy_runs r JOIN opportunity_rank_versions v ON v.run_id=r.id LEFT JOIN opportunity_rating_versions rv ON rv.run_id=v.run_id WHERE r.status IN ('complete','partial') AND r.stage>=13 AND r.source LIKE '%· full' AND v.rubric_hash=? AND v.revision=COALESCE(rv.revision,0) ORDER BY r.updated_at DESC,r.created_at DESC LIMIT 1").bind(opportunitySpecHash()).first() as any;const aggregatePublication=aggregateRun?await publishRunAggregatesBatch(String(aggregateRun.id),200):null;return {busy:true,run:active,...(aggregatePublication?{aggregatePublication}:{})};}
 // Publish the exact research-fit flags in small resumable slices before
 // maintenance or scan writes can compete for SQLite. Reads return 409 until
 // this projection is complete, rather than starting a full backfill inline.
 const projectionRun=await db().prepare("SELECT r.id FROM strategy_runs r JOIN opportunity_rank_versions v ON v.run_id=r.id LEFT JOIN opportunity_rating_versions rv ON rv.run_id=v.run_id WHERE r.status IN ('complete','partial') AND r.stage>=13 AND r.source LIKE '%· full' AND v.rubric_hash=? AND v.revision=COALESCE(rv.revision,0) ORDER BY r.updated_at DESC,r.created_at DESC LIMIT 1").bind(opportunitySpecHash()).first() as any;
 const projectionPublication=projectionRun?await publishResearchFitRankProjectionBatch(String(projectionRun.id)):null;
 const aggregatePublication=projectionRun&&projectionPublication?.done?await publishRunAggregatesBatch(String(projectionRun.id),200):null;
 let id=active?.id;
 if(!active&&projectionPublication&&!projectionPublication.done)return {projectionPublication};
 // Keep archival writes out of active scan ticks; scan checkpoints and source
 // acquisition share the same single SQLite volume.
 const maintenance=active?null:await maintainHistoricalStorage(25);
 // Record each newly published list and later prices for it. Bounded, never
 // throws, and checks for work at most every ten minutes when there is none.
 const scoreboard=await scoreboardTick(now);
 if(!id) {
  const availableBytes=(capacity?.reusableBytes??0)+(capacity?.filesystemFreeBytes??0);
  if(maintenance?.more&&availableBytes<512*1024*1024)return {maintenance};
  if(capacity&&(availableBytes<512*1024*1024||capacity.filesystemFreeBytes<512*1024*1024))return {maintenance,pausedForCapacity:true};
  // Keyed by the current method: after a rubric change no run matches, so one
  // full scan starts at once however recent the last one was. That scan then
  // matches, so the usual 24 h (30 min after a failure) wait applies again.
  const latest=await db().prepare("SELECT id,created_at,updated_at,status FROM strategy_runs WHERE strategy_hash=? AND status IN ('complete','partial','failed') AND source LIKE 'Bulk Quotes/%' AND source LIKE '%· full' ORDER BY updated_at DESC,created_at DESC LIMIT 1").bind(currentHash()).first() as any;
  const refreshDelay=latest?.status==='failed'?30*60_000:24*60*60_000;
  if(latest&&now-Date.parse(latest.updated_at||latest.created_at)<refreshDelay)return {...(maintenance?{maintenance}:{}),idle:true,nextDueAt:new Date(Date.parse(latest.updated_at||latest.created_at)+refreshDelay).toISOString()};
  id=(await startScan('full')).id;
 }
 const result=await processScanBatch(String(id));
 return {...result,...(maintenance?{maintenance}:{}),...(scoreboard?{scoreboard}:{}),...(projectionPublication?{projectionPublication}:{}),...(aggregatePublication?{aggregatePublication}:{})};
}
