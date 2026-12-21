import test from 'node:test';import assert from 'node:assert/strict';
import {planScanRetention} from '../../.test-build/scan-retention.mjs';
const now=Date.parse('2026-12-16T00:00:00Z');
const run=(id,day,extra={})=>({id,createdAt:`${day}T01:00:00.000Z`,updatedAt:`${day}T05:00:00.000Z`,status:'partial',stage:13,source:'Bulk Quotes/SEC · full',...extra});
const ratings=(id,day)=>run(`${id}:ratings-v5`,day,{source:'Directory ratings · full'});
const recent=['2026-12-14','2026-12-12','2026-12-10','2026-12-08','2026-12-06','2026-12-04','2026-12-02'].flatMap((day,index)=>[run(`r${index}`,day),ratings(`r${index}`,day)]);

test('retention keeps seven scans with both publications, then one finished scan per week',()=>{
 const plan=planScanRetention([...recent,
  run('same-week','2026-12-01'),ratings('same-week','2026-12-01'),
  run('nov-late','2026-11-26'),ratings('nov-late','2026-11-26'),run('nov-early','2026-11-24'),
  run('failed-old','2026-11-18',{status:'failed',stage:9}),ratings('failed-old','2026-11-18')],now);
 assert.equal(plan.newest,'r0');
 for(const item of recent)assert(plan.keep.some(kept=>kept.id===item.id),item.id);
 assert.deepEqual(plan.remove.sort(),['failed-old','nov-early','nov-late:ratings-v5','same-week','same-week:ratings-v5']);
 assert.deepEqual(plan.keep.filter(item=>item.reason==='weekly scan').map(item=>item.id),['nov-late','failed-old:ratings-v5'],'a week whose scan failed keeps its published ratings');
});
test('retention never touches running, resumable, imported, undated or the only scans',()=>{
 const special=[run('running','2026-10-01',{status:'running',stage:11}),run('paused','2026-10-02',{status:'partial',stage:8}),
  run('resumable','2026-10-03',{status:'failed',stage:5,updatedAt:'2026-12-15T12:00:00.000Z'}),
  run('backup','2026-09-21',{source:'recovered backup'}),run('import','2026-09-22',{source:'import'}),run('undated','2026-09-23',{createdAt:'unknown'})];
 assert.deepEqual(planScanRetention([...recent,...special],now).remove,[]);
 assert.deepEqual(planScanRetention(recent.slice(0,4),now).remove,[]);
 assert.deepEqual(planScanRetention([],now),{newest:null,keep:[],remove:[]});
});
test('a slow old scan that finished last is the newest and is kept',()=>{
 const plan=planScanRetention([...recent,run('slow','2026-11-01',{updatedAt:'2026-12-15T05:00:00.000Z'})],now);
 assert.equal(plan.newest,'slow');assert(!plan.remove.includes('slow'));
});
test('runs already being removed are not planned again',()=>{
 const plan=planScanRetention([...recent,run('old','2026-11-25',{status:'pruned'}),run('old2','2026-11-24',{status:'pruning'})],now);
 assert.deepEqual(plan.remove,[]);assert(!plan.keep.some(item=>item.id.startsWith('old')));
});
