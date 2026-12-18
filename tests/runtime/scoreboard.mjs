import test from 'node:test';
import assert from 'node:assert/strict';
import {db,ensureSchema,currentHash} from '../../.test-build/storage.mjs';
import {opportunitySpecHash} from '../../.test-build/opportunity-spec.mjs';
import {encodeHistoryCache} from '../../.test-build/history-cache.mjs';
import {recordPublishedRatings,advanceScoreboardOutcomes,readScoreboard,spearman,summarizeDate,marketDate,approximateSession,scoreboardTick,NO_PRICE} from '../../.test-build/scoreboard.mjs';
import {GET} from '../../.test-build/scoreboard-api.mjs';
await ensureSchema();
const rubric=opportunitySpecHash(),DAY=86_400_000;
const sessions=[];for(let time=Date.parse('2026-10-01T00:00:00Z');sessions.length<220;time+=DAY){const day=new Date(time);if(![0,6].includes(day.getUTCDay()))sessions.push(day.toISOString().slice(0,10));}
const after=(date,index)=>sessions[sessions.findIndex(value=>value>date)+index];
async function publish(id,rows,revision=1){
 await db().prepare("INSERT INTO strategy_runs(id,created_at,updated_at,status,source,total,processed,stage,strategy_hash) VALUES(?,?,?,'complete','Board · full',?,?,13,?)").bind(id,`2099-${id}`,`2099-${id}`,rows.length,rows.length,currentHash()).run();
 await db().prepare('INSERT OR REPLACE INTO opportunity_rating_versions(run_id,revision) VALUES(?,?)').bind(id,revision).run();
 await db().prepare('INSERT INTO opportunity_rank_versions(run_id,revision,rubric_hash) VALUES(?,?,?)').bind(id,revision,rubric).run();
 await db().prepare("INSERT INTO opportunity_run_aggregates(run_id,revision,rubric_hash,cursor_symbol,complete,summary_json,coverage_json,owner,lease_until) VALUES(?,?,?,'',1,'{}','{}','',0)").bind(id,revision,rubric).run();
 for(const [index,[symbol,tier,score]]of rows.entries())await db().prepare('INSERT INTO opportunity_rankings(run_id,symbol,score,evaluation_hash,rank_position,rubric_hash,rating_tier,data_coverage,card) VALUES(?,?,?,?,?,?,?,?,?)').bind(id,symbol,score,'h',index+1,rubric,tier,[92.5,71.2,30,0][tier],JSON.stringify({snapshot:{symbol,price:10,provenance:{price:{periodEnd:'2026-10-02',tag:'Nasdaq last completed session close'}}}})).run();
}
async function history(symbol,fetched,closes,{splits=[],source='Yahoo split-adjusted'}={}){
 const value={history:closes.map(([date,close])=>({date,close})),splits,source,retrievedAt:`${fetched}T23:00:00.000Z`,availableAt:`${fetched}T23:00:00.000Z`};
 await db().prepare("INSERT OR REPLACE INTO raw_cache(key,source,retrieved_at,payload) VALUES(?,'test',?,?)").bind(`scan-history:v3:${symbol}:${fetched}`,`${fetched}T23:00:00.000Z`,await encodeHistoryCache(value)).run();
}
const upTo=(end,price)=>sessions.filter(date=>date<=end).map((date,index)=>[date,price(date,index)]);
const drain=async now=>{let calls=0;while(!(await advanceScoreboardOutcomes(2,now)).idle)assert(++calls<200,'outcomes must finish');return calls;};

const first='2026-10-05',stocks=[['ALFA',0,90],['BETA',0,80],['GAMA',1,70],['DELT',1,60],['ECHO',1,50],['NODATA',2,0],['WARR',3,0]];
test('an empty record says so and returns no figures',async()=>{
 const body=await (await GET()).json();assert.equal(body.lists,0);assert.equal(body.latest,null);assert(body.horizons.every(item=>item.dates===0&&item.mean===null&&item.enough===false&&item.nextDue===null));
 assert.deepEqual(await recordPublishedRatings(Date.parse(`${first}T14:00:00Z`)),{recorded:false,reason:'nothing-published'});
});
test('a publication is saved once per New York day and never edited',async()=>{
 await publish('10-05',stocks);
 const now=Date.parse('2026-10-06T02:00:00Z'); // still 5 October in New York
 assert.equal((await recordPublishedRatings(now)).marketDate,first);
 assert.equal((await recordPublishedRatings(now+60_000)).reason,'already-recorded');
 assert.equal((await recordPublishedRatings(now+2*DAY)).reason,'same-release','an unchanged list is not a new observation');
 const rows=(await db().prepare('SELECT symbol,rank,tier,score_x100,coverage_x10,close,close_day FROM scoreboard_rows ORDER BY rank').all()).results;
 assert.deepEqual(rows.map(row=>row.symbol),['ALFA','BETA','GAMA','DELT','ECHO','NODATA']);
 assert.equal(rows[0].score_x100,9000);assert.equal(rows[0].coverage_x10,925);assert.equal(rows[5].score_x100,null,'no score is not zero');assert.equal(rows[0].close_day*DAY,Date.parse('2026-10-02T00:00:00Z'));
 const list=await db().prepare('SELECT total,rated,partial,insufficient,not_rated,rubric_hash FROM scoreboard_lists').first();assert.deepEqual({...list},{total:7,rated:2,partial:3,insufficient:1,not_rated:1,rubric_hash:rubric});
 await assert.rejects(()=>db().prepare('UPDATE scoreboard_rows SET score_x100=1').run(),/append-only/);
 await assert.rejects(()=>db().prepare('DELETE FROM scoreboard_rows').run(),/append-only/);
 assert.equal(marketDate(Date.parse('2026-10-10T15:00:00Z')),'2026-10-09','a Saturday belongs to Friday');
});
test('entry is the first close after publication and nothing is priced before its session is over',async()=>{
 const entry=after(first,0),target=after(first,20);assert.equal(entry,'2026-10-06');
 await history('SPY','2026-10-05',upTo('2026-10-05',()=>100));
 await advanceScoreboardOutcomes(40,Date.parse('2026-10-05T23:30:00Z'));
 assert.equal((await db().prepare('SELECT entry_date FROM scoreboard_lists').first()).entry_date,null,'the publication day close is never the entry');
 // The bar for the target day exists, but was fetched before the close.
 const value={history:upTo(target,()=>100).map(([date,close])=>({date,close})),splits:[],source:'Yahoo split-adjusted',retrievedAt:`${target}T18:00:00.000Z`,availableAt:`${target}T18:00:00.000Z`};
 await db().prepare("INSERT INTO raw_cache(key,source,retrieved_at,payload) VALUES(?,'test',?,?)").bind(`scan-history:v3:SPY:${target}`,value.retrievedAt,await encodeHistoryCache(value)).run();
 assert.equal((await advanceScoreboardOutcomes(40,Date.parse(`${target}T18:05:00Z`))).idle,true);
 assert.equal((await db().prepare('SELECT entry_date FROM scoreboard_lists').first()).entry_date,entry);
 assert.equal((await db().prepare('SELECT COUNT(*) AS n FROM scoreboard_outcomes').first()).n,0);
});
test('returns use one split-consistent fetch; missing later prices stay counted',async()=>{
 const entry=after(first,0),target=after(first,20),jump=(from,to)=>date=>date<=first?999:date<target?from:to;
 await history('SPY',target,upTo(target,jump(100,103)));
 // A 2-for-1 split after the first fetch: the old fetch says 20, the new one 10.
 await history('ALFA',entry,upTo(entry,()=>20));await history('ALFA',target,upTo(target,jump(10,11)),{splits:[{date:after(first,5),ratio:2}]});
 await history('BETA',target,upTo(target,jump(10,12)));
 await history('GAMA',target,upTo(after(first,7),()=>10)); // stopped trading
 await history('DELT',target,upTo(target,jump(10,9)),{splits:null,source:'Nasdaq historical'}); // raw prices
 // ECHO was never fetched.
 const now=Date.parse(`${target}T23:30:00Z`);await drain(now);
 const bySymbol=async()=>Object.fromEntries((await db().prepare('SELECT r.symbol,o.return_bp,o.reason FROM scoreboard_outcomes o JOIN scoreboard_rows r ON r.list_id=o.list_id AND r.rank=o.rank WHERE o.horizon=20').all()).results.map(row=>[row.symbol,[row.return_bp,row.reason]]));
 assert.deepEqual(await bySymbol(),{ALFA:[1000,0],BETA:[2000,0]},'unpriced stocks wait while a price may still arrive');
 assert.equal((await readScoreboard()).horizons[0].dates,0,'an unfinished list is not reported');
 assert.equal((await advanceScoreboardOutcomes(40,now+60_000)).idle,true,'a finished pass is not repeated at once');
 const later=now+16*DAY;await drain(later);
 assert.deepEqual(await bySymbol(),{ALFA:[1000,0],BETA:[2000,0],GAMA:[null,NO_PRICE.stopped],DELT:[null,NO_PRICE.splitsUnverified],ECHO:[null,NO_PRICE.noHistory]});
 const board=await readScoreboard(),result=board.horizons[0];
 assert.equal(result.observations,2);assert.equal(result.missing,3);assert.equal(result.observations+result.missing,5);assert.deepEqual(result.missingReasons,{stopped:1,gap:0,noHistory:1,splitsUnverified:1});
 assert.equal(result.spyMean,0.03);assert.equal(result.beatSpy,1);assert.equal(result.enough,false);assert.equal(result.separateWindows,1);assert.equal(board.horizons[1].dates,0);assert(board.horizons[1].nextDue>target);
 assert.deepEqual(result.groups.map(group=>group.stocks),[1,1,0,0,0],'a missing price does not shift the fifths');
});
test('repeating, interrupting and racing the work changes nothing',async()=>{
 const snapshot=async()=>JSON.stringify([(await db().prepare('SELECT * FROM scoreboard_outcomes ORDER BY list_id,horizon,rank').all()).results,await readScoreboard()]);
 const before=await snapshot(),later=Date.parse(`${after(first,20)}T23:30:00Z`)+30*DAY;
 await Promise.all([advanceScoreboardOutcomes(3,later),advanceScoreboardOutcomes(3,later)]);await drain(later);assert.equal(await snapshot(),before);
 const tick=await scoreboardTick(later);assert.equal(tick.outcomes.idle,true);assert.equal(await scoreboardTick(later+60_000),null,'an idle scoreboard asks nothing for ten minutes');
});
test('overlapping windows are counted apart from separate dates',async()=>{
 await publish('10-12',stocks.map(([symbol,tier,score])=>[symbol,tier,score]));assert.equal((await recordPublishedRatings(Date.parse('2026-10-12T15:00:00Z'))).recorded,true);
 const end=after('2026-10-12',20);await history('SPY',end,upTo(end,()=>100));for(const [symbol]of stocks.slice(0,5))await history(symbol,end,upTo(end,()=>10));
 await drain(Date.parse(`${end}T23:30:00Z`));
 const result=(await readScoreboard()).horizons[0];assert.equal(result.dates,2);assert.equal(result.separateWindows,1);assert.equal(result.observations,7);assert.equal(result.spearman,null,'two prices on one date and no movement on the other give no correlation');
});
test('Spearman shares ranks between ties and refuses to invent a value',()=>{
 assert.equal(spearman([1,2,3,4],[10,20,30,40]),1);assert.equal(spearman([1,2,3,4],[4,3,2,1]),-1);
 assert(Math.abs(spearman([1,2,2,3],[1,2,3,4])-0.9486832980505138)<1e-12);
 assert.equal(spearman([5,5,5],[1,2,3]),null);assert.equal(spearman([1,2],[1,2]),null);
 const summary=summarizeDate([1,2,3,4,5,6,7,8,9,10].map(rank=>({rank,score:100-rank,bp:(11-rank)*100,reason:0})),550);
 assert.deepEqual(summary.groups.map(group=>group.stocks),[2,2,2,2,2]);assert(Math.abs(summary.topMinusBottom-0.08)<1e-12);assert.equal(summary.beatSpy,0.5);assert(Math.abs(summary.spearman-1)<1e-12);
 assert.equal(approximateSession('2026-10-09',1),'2026-10-12');
});
