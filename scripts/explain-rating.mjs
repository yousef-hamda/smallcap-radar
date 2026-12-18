/** Replay saved rows with the current rating rubric and explain the result.
 *
 *   node scripts/explain-rating.mjs rows.json [--symbols=JPM,AAPL] [--as-of=2026-10-30T22:00:00Z] [--facts=dir] [--list]
 *
 * rows.json: an array of {snapshot} rows or snapshots, or {snapshots:[…]}.
 * --symbols  prints the per-factor breakdown of these listings.
 * --facts    folder with SEC companyfacts files (CIK##########.json or ##########.json). Rows
 *            saved before the sector models carry no aligned facts; this adds them.
 * --as-of    diagnostic clock: evaluates at this time and treats later retrieval
 *            stamps as that time. Filings made after it stay invisible.
 * Run `npm run test:engine` once first; it builds .test-build. Nothing is written. */
import fs from 'node:fs';
import path from 'node:path';
import {evaluateOpportunityDossier,opportunityDossierFromSnapshot} from '../.test-build/opportunity-dossier.mjs';
import {alignSnapshotFinancials} from '../.test-build/financial-integrity.mjs';
import {applyFinancingRisk} from '../.test-build/financing-risk.mjs';
import {industryObservation} from '../.test-build/opportunity-metrics.mjs';
import {buildIndustryContext,buildIndustryDistributions,industryKeys} from '../.test-build/industry-grades.mjs';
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
const snapshots=rows.map(row=>row.snapshot??row).map(raw=>{
 let snapshot=structuredClone(raw);
 if(asOf){snapshot.asOf=asOf;clampRetrieval(snapshot);}
 if(factsDir&&snapshot.cik){
  const id=String(snapshot.cik).padStart(10,'0'),found=[`CIK${id}.json`,`${id}.json`].map(name=>path.join(factsDir,name)).find(name=>fs.existsSync(name));
  if(found)snapshot=applySecModelResearch(snapshot,JSON.parse(fs.readFileSync(found,'utf8')));
 }
 return applyFinancingRisk(alignSnapshotFinancials(snapshot));
});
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
