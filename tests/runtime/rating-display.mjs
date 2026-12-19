import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import fs from 'node:fs';
import {sqlite} from './env.mjs';
import {fixtures} from '../../.test-build/fixtures.mjs';
import {ensureSchema,db,currentHash,insertSnapshot,invalidateStateCache,publishRunAggregatesBatch,advanceRunEvaluationsBatch,readCanonicalCompany} from '../../.test-build/storage.mjs';
import {GET} from '../../.test-build/radar-api.mjs';
import {GET as reportGET} from '../../.test-build/scan-report-api.mjs';
import {compareRatings,opportunityFactorPoints,opportunityPointsTotal} from '../../.test-build/rating-status.mjs';
import {canonicalRating} from '../../.test-build/canonical-rating.mjs';
import {evaluateOpportunity} from '../../.test-build/opportunity-engine.mjs';
await ensureSchema();
const base=fixtures[0];
const finish=async runId=>{for(let tick=0;tick<500;tick++)if((await advanceRunEvaluationsBatch(runId)).done)return;assert.fail('ratings never finished');};
const aggregate=async runId=>{for(let tick=0;tick<500;tick++)if((await publishRunAggregatesBatch(runId,3)).done)return;assert.fail('aggregates never finished');};
// Scores are deliberately out of line with the standings: a high leftover number
// on an unrated listing must never lift it above a real rating.
// The browser check (review S4) recomputes a scored card from its factors, so
// scored fixtures carry factors that add up: every factor graded score/10 on
// weights that sum to 100 with catalysts outside the score.
const EFFECTIVE=[31.25,0,18.75,15,12.5,12.5,6.25,3.75];
function consistent(evaluation,score,ratingStatus,dataCoveragePct){
 const factors=evaluation.factors.map((factor,index)=>({...factor,score:score/10,effectiveWeight:EFFECTIVE[index],excluded:EFFECTIVE[index]===0,points:opportunityFactorPoints(score/10,EFFECTIVE[index])}));
 return {...evaluation,ratingStatus,dataCoveragePct,factors,score:opportunityPointsTotal(factors)};
}
const standings=[['TIER-A','partial',70],['TIER-B','rated',40],['TIER-C','insufficient',99],['TIER-D','not-rated',100],['TIER-E','rated',40],['TIER-F','partial',20],['TIER-G','rated',55],['TIER-H','insufficient',12]];
const runId='rating-tiers';
async function seed(){
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,processed,stage,strategy_hash) VALUES(?,'2099-01-01','2099-01-01','complete','Tiers · full',8,8,13,?)").bind(runId,currentHash()).run();
 for(const [symbol,,]of standings)await insertSnapshot(runId,{...base,symbol,name:`Company ${symbol}`,securityType:symbol==='TIER-D'?'warrant':'common'}).run();
 await finish(runId);
 // Give each row the new contract, then let the real publication rank it again.
 for(const [symbol,status,score]of standings){
  const coverage={rated:90,partial:70,insufficient:30,'not-rated':0}[status];
  if(status==='rated'||status==='partial'){
   const row=await db().prepare('SELECT evaluation FROM fundamental_snapshots WHERE run_id=? AND symbol=?').bind(runId,symbol).first(),saved=JSON.parse(row.evaluation);
   saved.opportunity=consistent(saved.opportunity,score,status,coverage);
   await db().prepare('UPDATE fundamental_snapshots SET evaluation=? WHERE run_id=? AND symbol=?').bind(JSON.stringify(saved),runId,symbol).run();
  }else await db().prepare("UPDATE fundamental_snapshots SET evaluation=json_set(evaluation,'$.opportunity.ratingStatus',?,'$.opportunity.dataCoveragePct',?,'$.opportunity.score',?) WHERE run_id=? AND symbol=?").bind(status,coverage,score,runId,symbol).run();
 }
 const rows=(await db().prepare('SELECT symbol,evaluation FROM fundamental_snapshots WHERE run_id=?').bind(runId).all()).results;
 const {ratingOrderSql,ratingTierSql}=await import('../../.test-build/storage.mjs');
 await db().prepare('DELETE FROM opportunity_rankings WHERE run_id=?').bind(runId).run();
 const revision=Number((await db().prepare('SELECT revision FROM opportunity_rating_versions WHERE run_id=?').bind(runId).first()).revision);
 await db().prepare(`INSERT INTO opportunity_rankings(run_id,symbol,score,evaluation_hash,rank_position,rubric_hash,rating_tier,data_coverage) SELECT run_id,symbol,json_extract(evaluation,'$.opportunity.score'),json_extract(evaluation,'$.opportunity.evaluationHash'),ROW_NUMBER() OVER (ORDER BY ${ratingOrderSql('evaluation')}),(SELECT rubric_hash FROM opportunity_rank_versions WHERE run_id=?),${ratingTierSql('evaluation')},json_extract(evaluation,'$.opportunity.dataCoveragePct') FROM fundamental_snapshots WHERE run_id=?`).bind(runId,runId).run();
 await db().prepare('UPDATE opportunity_rank_versions SET revision=? WHERE run_id=?').bind(revision,runId).run();
 invalidateStateCache();
 return rows.map(row=>({symbol:row.symbol,evaluation:JSON.parse(row.evaluation).opportunity})).sort(compareRatings).map(row=>row.symbol);
}
const expected=await seed();
const list=async query=>{const response=await GET(new Request(`https://radar.test/api/radar?${query}`));assert.equal(response.status,200,await response.clone().text());return response.json();};

test('ranking follows standing, then score, then symbol, in SQL and in code alike',async()=>{
 assert.deepEqual(expected,['TIER-G','TIER-B','TIER-E','TIER-A','TIER-F','TIER-C','TIER-H','TIER-D']);
 const saved=(await db().prepare('SELECT symbol FROM opportunity_rankings WHERE run_id=? ORDER BY rank_position').bind(runId).all()).results.map(row=>row.symbol);
 assert.deepEqual(saved,expected);
});
test('pages cross standings without a gap or a repeat, before and after cards exist',async()=>{
 for(const phase of ['payload','card']){
  if(phase==='card'){await aggregate(runId);invalidateStateCache();assert.equal((await db().prepare('SELECT COUNT(*) AS n FROM opportunity_rankings WHERE run_id=? AND card IS NULL').bind(runId).first()).n,0);}
  const seen=[],ranks=[];let pin='';
  for(let offset=0;offset<8;offset+=3){const page=await list(`view=compact&limit=3&offset=${offset}${pin}`);pin=`&runId=${runId}&release=${encodeURIComponent(page.release.token)}`;seen.push(...page.snapshots.map(row=>row.symbol));ranks.push(...page.rankPositions);assert.equal(page.page.hasMore,offset+3<8);}
  assert.deepEqual(seen,expected,phase);assert.deepEqual(ranks,[1,2,3,4,5,6,7,8],phase);
  const scored=[];for(let offset=0;offset<5;offset+=2)scored.push(...(await list(`view=compact&rating=scored&limit=2&offset=${offset}`)).snapshots.map(row=>row.symbol));
  assert.deepEqual(scored,expected.slice(0,5),phase);
 }
});
test('the standing filter and its counts add up to every listing',async()=>{
 const pages=await Promise.all(['scored','insufficient','not-rated'].map(rating=>list(`view=compact&limit=40&rating=${rating}`)));
 assert.deepEqual(pages.flatMap(page=>page.snapshots.map(row=>row.symbol)),expected);
 const {ratings,total}=pages[0].summary;
 assert.deepEqual(ratings,{rated:3,partial:2,insufficient:2,'not-rated':1});
 assert.equal(Object.values(ratings).reduce((sum,count)=>sum+count,0),total);
 assert.deepEqual((await list('view=compact&rating=insufficient&q=tier-h')).snapshots.map(row=>row.symbol),['TIER-H']);
 const bad=await GET(new Request('https://radar.test/api/radar?rating=everything'));assert(bad.status<500);
});
test('the scan report keeps every listing, in the same order, with the same counts',async()=>{
 const report=await (await reportGET(new Request(`https://radar.test/api/scan-report?runId=${runId}&limit=100`))).json();
 assert.deepEqual(report.rows.map(row=>row.symbol),expected);assert.deepEqual(report.counts.ratings,{rated:3,partial:2,insufficient:2,'not-rated':1});
});
test('a saved card shows the same facts as the full record, which stays complete for the company file',async()=>{
 const card=(await list('view=compact&limit=1&rating=scored')),row=card.snapshots[0],full=await readCanonicalCompany(row.symbol,runId,card.release.token);
 assert.equal(row.price,full.snapshot.price);assert.equal(row.name,full.snapshot.name);assert.equal(card.storedEvaluations[0].opportunity.score,full.evaluation.score);
 assert(full.evaluation.factors.every(factor=>typeof factor.rationale==='string'));assert(!('rationale' in card.storedEvaluations[0].opportunity.factors[0]));
 canonicalRating(row,card.storedEvaluations[0].opportunity);
});
test('forty cards stay far below the 300 KB budget with realistic records',async()=>{
 const id='card-budget',symbols=Array.from({length:40},(_,index)=>`BUDGET${index}`),text='Long rationale with sources. '.repeat(120);
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,processed,stage,strategy_hash) VALUES(?,'2099-02-01','2099-02-01','complete','Budget · full',40,40,13,?)").bind(id,currentHash()).run();
 for(const symbol of symbols)await insertSnapshot(id,{...base,symbol,name:`Synthetic ${symbol}`,dataIssues:[text,text],description:text}).run();
 await finish(id);await aggregate(id);invalidateStateCache();
 const size=Buffer.byteLength(await (await GET(new Request('https://radar.test/api/radar?view=compact&limit=40&rating=scored'))).text());
 assert(size<150_000,`40 cards took ${size} bytes`);
 const largest=Number((await db().prepare('SELECT MAX(LENGTH(card)) AS n FROM opportunity_rankings WHERE run_id=?').bind(id).first()).n);
 assert(largest*200<2_000_000,'a full 200-row slice of cards stays below the database value limit');
 await db().prepare('DELETE FROM strategy_runs WHERE id=?').bind(id).run().catch(()=>{});
 await db().prepare("UPDATE strategy_runs SET updated_at='1999-01-01',created_at='1999-01-01' WHERE id=?").bind(id).run();invalidateStateCache();
});
test('the browser check accepts the status contract and keeps the strict check for older ratings',()=>{
 const snapshot={...base},evaluation=evaluateOpportunity(snapshot),legacy=structuredClone(evaluation);delete legacy.ratingStatus;delete legacy.dataCoveragePct;
 // Changed (review S4): the browser now checks the status against coverage and
 // the points against the effective weights, so the accepted variants must be
 // internally consistent; an arbitrary score of 50 on these factors is rejected.
 const unscored={factors:evaluation.factors.map(factor=>({...factor,points:0})),score:0},scored=consistent(structuredClone(evaluation),55,'rated',90);
 for(const value of [{ratingStatus:'not-rated',score:0,factors:[]},{ratingStatus:'insufficient',dataCoveragePct:10,...unscored},scored,consistent(structuredClone(evaluation),40,'partial',70)])assert.ok(canonicalRating(snapshot,{...structuredClone(evaluation),...value}));
 for(const value of [{ratingStatus:'excellent'},{ratingStatus:'toString'},{ratingStatus:'rated',score:140},{ratingStatus:'rated',score:NaN},{ratingStatus:'rated',dataCoveragePct:140},{ratingStatus:'rated',asOf:'2001-01-01'},
  {ratingStatus:'partial',score:50,dataCoveragePct:70},{ratingStatus:'rated',dataCoveragePct:40},{ratingStatus:'rated',dataCoveragePct:undefined},{ratingStatus:'insufficient',dataCoveragePct:10,score:5},{ratingStatus:'insufficient',dataCoveragePct:70,...unscored}])assert.throws(()=>canonicalRating(snapshot,{...structuredClone(evaluation),...value}));
 for(const value of [{score:scored.score+.01},{dataCoveragePct:70},{factors:scored.factors.map((factor,index)=>index?factor:{...factor,points:factor.points+.01})},{factors:scored.factors.map((factor,index)=>index===1?{...factor,excluded:false}:factor)}])assert.throws(()=>canonicalRating(snapshot,{...scored,...value}));
 if(evaluation.ratingStatus===undefined){assert.ok(canonicalRating(snapshot,legacy));assert.throws(()=>canonicalRating(snapshot,{...legacy,score:legacy.score+1}));}
});
test('the migration upgrades an old database in place, keeps its rows and matches the runtime schema',()=>{
 const old=new DatabaseSync(':memory:'),files=fs.readdirSync('drizzle').filter(name=>name.endsWith('.sql')).sort(),last=files.filter(name=>name.startsWith('0010'));
 for(const name of files.filter(name=>name<'0010'))old.exec(fs.readFileSync(`drizzle/${name}`,'utf8'));
 old.exec("INSERT INTO opportunity_rankings(run_id,symbol,score,evaluation_hash,rank_position,rubric_hash) VALUES('old','KEEP',61.5,'h',1,'r')");
 const sql=fs.readFileSync(`drizzle/${last[0]}`,'utf8');assert(!/DROP TABLE|RENAME TO|__new_/i.test(sql),'the live database is never rewritten');old.exec(sql);
 assert.deepEqual({...old.prepare('SELECT symbol,score,rating_tier,data_coverage,card FROM opportunity_rankings').get()},{symbol:'KEEP',score:61.5,rating_tier:0,data_coverage:null,card:null});
 for(const table of ['scoreboard_lists','scoreboard_rows','scoreboard_horizons','scoreboard_outcomes']){const columns=database=>database.prepare(`PRAGMA table_info(${table})`).all().map(column=>column.name);assert.deepEqual(columns(old),columns(sqlite),table);}
 for(const name of ['rating_tier','data_coverage','card'])assert(sqlite.prepare('PRAGMA table_info(opportunity_rankings)').all().some(column=>column.name===name));
 const plan=sqlite.prepare("EXPLAIN QUERY PLAN SELECT symbol FROM opportunity_rankings INDEXED BY opportunity_rank_tier_idx WHERE run_id='x' AND rating_tier<=1 ORDER BY rating_tier,rank_position LIMIT 40").all();assert(!plan.some(row=>row.detail.includes('TEMP B-TREE')));
});
