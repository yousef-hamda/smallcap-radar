/** Which automatic scans to keep: the newest seven, then one per week. */
export type ScanRun={id:string;createdAt:string;updatedAt:string;status:string;stage:number;source:string};
export type ScanRetentionPlan={newest:string|null;keep:Array<{id:string;reason:string}>;remove:string[]};
export const RECENT_SCANS_KEPT=7;
const DAY=86_400_000;
const automatic=(run:ScanRun)=>run.source.startsWith('Bulk Quotes/')||run.source.startsWith('Directory ratings');
const finished=(run:ScanRun)=>['complete','partial'].includes(run.status)&&Number(run.stage)>=13;
const full=(run:ScanRun)=>run.source.endsWith('· full');
/** Weeks start on Monday, UTC. 1970-01-01 was a Thursday. */
const week=(time:number)=>Math.floor((time/DAY+3)/7);

/** A scan and its early `:ratings` publications share one base id and count once.
 * Imports, recovered backups and anything unfinished or undated are kept. */
export function planScanRetention(runs:ScanRun[],now=Date.now()):ScanRetentionPlan{
 const keep:ScanRetentionPlan['keep']=[],remove:string[]=[],groups=new Map<string,ScanRun[]>();
 const live=runs.filter(run=>run.status!=='pruning'&&run.status!=='pruned');
 const newest=live.filter(run=>automatic(run)&&finished(run)&&full(run)).sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt)||b.createdAt.localeCompare(a.createdAt))[0]?.id??null;
 for(const run of live){
  if(!automatic(run)){keep.push({id:run.id,reason:'not an automatic scan'});continue;}
  const base=run.id.split(':ratings')[0];groups.set(base,[...(groups.get(base)??[]),run]);
 }
 const scans=[...groups.values()].map(members=>({members,time:Math.min(...members.map(run=>Date.parse(run.createdAt))),
  usable:members.filter(run=>finished(run)&&full(run)),
  // Open work, and failures the scanner may still resume within a day.
  open:members.some(run=>!finished(run)&&(run.status!=='failed'||!(now-Date.parse(run.updatedAt)>DAY)))||members.some(run=>!Number.isFinite(Date.parse(run.createdAt)))}))
  .sort((a,b)=>b.time-a.time);
 const weeks=new Set<number>();let recent=0;
 for(const scan of scans){
  const isRecent=scan.usable.length>0&&recent<RECENT_SCANS_KEPT;
  if(isRecent){recent++;weeks.add(week(scan.time));}
  if(isRecent||scan.open||scan.members.some(run=>run.id===newest)||recent<RECENT_SCANS_KEPT&&!scan.usable.length){
   keep.push(...scan.members.map(run=>({id:run.id,reason:isRecent?'recent scan':'unfinished or newest'})));continue;
  }
  // Prefer the finished scan over its early publication of carried-forward data.
  const pick=weeks.has(week(scan.time))?undefined:scan.usable.find(run=>!run.id.includes(':ratings'))??scan.usable.sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt))[0];
  if(pick){weeks.add(week(scan.time));keep.push({id:pick.id,reason:'weekly scan'});}
  remove.push(...scan.members.filter(run=>run!==pick).map(run=>run.id));
 }
 return {newest,keep,remove};
}
