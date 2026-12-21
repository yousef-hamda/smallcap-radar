/** Replay saved rows with the current rating rubric and explain the result.
 *
 *   node scripts/explain-rating.mjs rows.json [--symbols=JPM,AAPL] [--as-of=2026-10-30T22:00:00Z] [--facts=dir] [--list] [--compare]
 *
 * rows.json: an array of {snapshot} rows or snapshots, or {snapshots:[…]}.
 * --symbols  prints the per-factor breakdown of these listings.
 * --facts    folder with SEC companyfacts files (CIK##########.json or ##########.json). Rows
 *            saved before the sector models carry no aligned facts; this adds them.
 * --as-of    diagnostic clock: evaluates at this time and treats later retrieval
 *            stamps as that time. Filings made after it stay invisible.
 * --own-clock rate each row at its own asOf instead of the run cutoff (the latest
 *            row clock), which storage uses for every row of a run.
 * --compare  rows that also carry their saved `evaluation` print old against new:
 *            both distributions, the new top 50 and the biggest moves.
 * Run `npm run test:engine` once first; it builds .test-build. Nothing is written. */
import fs from 'node:fs';
import path from 'node:path';
import {evaluateOpportunityDossier,opportunityDossierFromSnapshot} from '../.test-build/opportunity-dossier.mjs';
import {alignSnapshotFinancials} from '../.test-build/financial-integrity.mjs';
import {applyFinancingRisk} from '../.test-build/financing-risk.mjs';
import {industryObservation} from '../.test-build/opportunity-metrics.mjs';
import {atRunCutoff,buildIndustryContext,buildIndustryDistributions,industryKeys,runEvaluationCutoff} from '../.test-build/industry-grades.mjs';
import {applySecModelResearch} from '../.test-build/sec-opportunity.mjs';
import {RATING_COMPONENT_LABELS} from '../.test-build/opportunity-proxies.mjs';
import {displayScore} from '../.test-build/rating-status.mjs';
import {OPPORTUNITY_SPEC} from '../.test-build/opportunity-spec.mjs';

const args=process.argv.slice(2),file=args.find(item=>!item.startsWith('--')),option=name=>args.find(item=>item.startsWith(`--${name}=`))?.slice(name.length+3);
if(!file){console.error('usage: node scripts/explain-rating.mjs rows.json [--symbols=A,B] [--as-of=ISO] [--facts=dir]');process.exit(2);}
const symbols=new Set((option('symbols')??'').split(',').map(item=>item.trim().toUpperCase()).filter(Boolean)),asOf=option('as-of'),factsDir=option('facts');
const input=JSON.parse(fs.readFileSync(file,'utf8')),rows=Array.isArray(input)?input:input.rows??input.snapshots??[];
const clampRetrieval=value=>{
 if(Array.isArray(value))value.forEach(clampRetrieval);
 else if(value&&typeof value==='object')for(const [key,item] of Object.entries(value)){if((key==='retrievedAt'||key==='inputRetrievedAt')&&typeof item==='string'&&Date.parse(item)>Date.parse(asOf))value[key]=asOf;else clampRetrieval(item);}
};
const previous=rows.map(row=>row.snapshot?row.evaluation:undefined);
const acquired=rows.map(row=>row.snapshot??row).map(raw=>{
 let snapshot=structuredClone(raw);
 if(asOf){snapshot.asOf=asOf;clampRetrieval(snapshot);}
 if(factsDir&&snapshot.cik){
  const id=String(snapshot.cik).padStart(10,'0'),found=[`CIK${id}.json`,`${id}.json`].map(name=>path.join(factsDir,name)).find(name=>fs.existsSync(name));
  if(found)snapshot=applySecModelResearch(snapshot,JSON.parse(fs.readFileSync(found,'utf8')));
 }
 return snapshot;
});
// Like storage: every row is rated at one run cutoff, the latest row clock
// (or --as-of), unless --own-clock keeps each row's acquisition time.
const runCutoff=args.includes('--own-clock')?'':asOf??runEvaluationCutoff(acquired.map(snapshot=>snapshot.asOf),new Date().toISOString());
const snapshots=acquired.map(snapshot=>applyFinancingRisk(alignSnapshotFinancials(atRunCutoff(snapshot,runCutoff))));
// The same two passes storage runs: distributions first, then grading.
const observations=snapshots.map(industryObservation),distributions=new Map(buildIndustryDistributions(observations.filter(Boolean)).map(item=>[item.key,item]));
const results=snapshots.map((snapshot,index)=>{
 const own=observations[index],industryContext=own?buildIndustryContext(own,industryKeys(own).flatMap(key=>distributions.get(key)??[])):undefined;
 const rated=industryContext?{...snapshot,industryContext}:snapshot;
 return {snapshot:rated,evaluation:evaluateOpportunityDossier(rated,opportunityDossierFromSnapshot(rated))};
});
const quantile=(values,q)=>values.length?values[Math.min(values.length-1,Math.floor(q*values.length))].toFixed(1):'—';
const describe=(title,groups)=>{
 console.log(`\n${title}`);
 for(const [name,items] of [...groups].sort((a,b)=>b[1].length-a[1].length)){
  const scores=items.map(item=>displayScore(item.evaluation)).filter(value=>value!==null).sort((a,b)=>a-b);
  console.log(`  ${name.padEnd(16)} n=${String(items.length).padStart(5)}  scored=${String(scores.length).padStart(5)}  min/p10/p50/p90/max ${[0,.1,.5,.9,.9999].map(q=>quantile(scores,q)).join(' / ')}`);
 }
};
const groupBy=key=>{const groups=new Map();for(const item of results){const id=String(key(item));groups.set(id,[...(groups.get(id)??[]),item]);}return groups;};
console.log(`${results.length} rows · ${OPPORTUNITY_SPEC.version}`);
describe('By status',groupBy(item=>item.evaluation.ratingStatus));
describe('By business',groupBy(item=>item.evaluation.businessKind));
describe('By model',groupBy(item=>item.evaluation.ratingModel??'none'));
if(process.argv.includes('--compare')){
 const pairs=results.map((item,index)=>({...item,old:previous[index]})).filter(item=>item.old&&Number.isFinite(item.old.score));
 const sorted=values=>[...values].sort((a,b)=>a-b),fresh=item=>displayScore(item.evaluation);
 const line=values=>`n=${values.length} min/p10/p50/p90/max ${[0,.1,.5,.9,.9999].map(q=>quantile(values,q)).join(' / ')}`;
 console.log(`\nOld against new (${pairs.length} rows with a saved score)`);
 console.log(`  old score        ${line(sorted(pairs.map(item=>item.old.score)))}`);
 console.log(`  new shown score  ${line(sorted(pairs.map(fresh).filter(value=>value!==null)))}  (no score: ${pairs.filter(item=>fresh(item)===null).length})`);
 const row=item=>`  ${item.snapshot.symbol.padEnd(7)} old ${item.old.score.toFixed(2).padStart(6)}  new ${String(fresh(item)??'—').padStart(6)}  ${item.evaluation.ratingStatus.padEnd(12)} ${String(item.evaluation.dataCoveragePct).padStart(6)}%  ${item.evaluation.ratingModel??item.evaluation.businessKind}`;
 console.log('\nNew top 50');for(const item of pairs.filter(item=>fresh(item)!==null).sort((a,b)=>fresh(b)-fresh(a)).slice(0,50))console.log(row(item));
 const moves=pairs.filter(item=>fresh(item)!==null).sort((a,b)=>Math.abs(fresh(b)-b.old.score)-Math.abs(fresh(a)-a.old.score));
 console.log('\nBiggest moves');for(const item of moves.slice(0,25))console.log(row(item));
}
if(process.argv.includes('--list')){
 console.log('\nEvery row (score, status, coverage, model, symbol)');
 for(const {snapshot,evaluation} of [...results].sort((a,b)=>(displayScore(b.evaluation)??-1)-(displayScore(a.evaluation)??-1)||a.snapshot.symbol.localeCompare(b.snapshot.symbol)))
  console.log(`  ${String(displayScore(evaluation)??'—').padStart(6)}  ${evaluation.ratingStatus.padEnd(12)} ${String(evaluation.dataCoveragePct).padStart(6)}%  ${(evaluation.ratingModel??evaluation.businessKind).padEnd(12)} ${snapshot.symbol} ${snapshot.securityType??''}`);
}
for(const {snapshot,evaluation} of results.filter(item=>symbols.has(item.snapshot.symbol))){
 console.log(`\n${snapshot.symbol} · ${snapshot.name}\n  ${evaluation.ratingStatus} · score ${displayScore(evaluation)??'—'} · coverage ${evaluation.dataCoveragePct}% · ${evaluation.businessKind}/${evaluation.ratingModel??'none'} · as of ${evaluation.asOf}`);
 for(const factor of evaluation.factors){
  console.log(`  ${factor.id.padEnd(20)} grade ${factor.score.toFixed(2).padStart(5)} × ${String(factor.effectiveWeight).padStart(5)}% = ${factor.points.toFixed(2).padStart(5)} points · data ${factor.modelInputCoveragePct}%${factor.counted?'':' · outside the score'}`);
  const inputs=factor.calculation.inputs,read=name=>inputs.find(item=>item.name===name)?.value;
  for(const {name,value} of inputs.filter(item=>item.name.endsWith(':grade'))){
   const id=name.slice(0,-6),detail=['value','absolute','peer','peer-count','peer-level','known-checks','note'].flatMap(key=>read(`${id}:${key}`)===undefined?[]:[`${key}=${read(`${id}:${key}`)}`]);
   console.log(`      ${id.padEnd(28)} ${typeof value==='number'?value.toFixed(2).padStart(5):value} ${detail.join(' ')}  ${RATING_COMPONENT_LABELS[id]??''}`);
  }
 }
}
