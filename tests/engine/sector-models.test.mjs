import test from 'node:test';
import assert from 'node:assert/strict';
import {evaluateOpportunity,isCurrentOpportunityEvaluation} from '../../.test-build/opportunity-engine.mjs';
import {CURVES,RATING_MODELS,gradeOnCurve,businessKindForSic} from '../../.test-build/sector-models.mjs';
import {buildIndustryContext,buildIndustryDistributions,industryGrade,uniqueIndustryIssuers,MINIMUM_INDUSTRY_ISSUERS,PEER_SHRINK_ISSUERS} from '../../.test-build/industry-grades.mjs';
import {industryObservation,readCompanyMetrics} from '../../.test-build/opportunity-metrics.mjs';
import {opportunityDataCoverage,opportunityEffectiveWeights,opportunityPointsTotal,ratingArithmeticValid} from '../../.test-build/opportunity-spec.mjs';
import {RATING_TIER,ratingStatusForCoverage} from '../../.test-build/rating-status.mjs';
import {buildSecModelFacts,proveEquityCapitalization,secAnnualShareChange} from '../../.test-build/sec-opportunity.mjs';
import {hasReviewedEquityCapitalization} from '../../.test-build/opportunity-thesis.mjs';
import {hasVerifiedShareRatio,reviewShareSplits,scanEvidenceAsOf} from '../../.test-build/research.mjs';

const asOf='2026-10-03T12:00:00Z';
const quote={source:'Fixture completed close',url:'https://example.test/quote',periodEnd:'2026-10-02',availableAt:'2026-10-02T21:00:00Z',retrievedAt:asOf,currency:'USD',rightsStatus:'licensed',confidence:'high'};
const chart={...quote,source:'Yahoo Finance chart API · split-adjusted daily history and split events',url:'https://query1.finance.yahoo.com/v8/finance/chart/SYN?events=div%2Csplits'};
const sec=(extra={})=>({source:'SEC fixture',url:'https://data.sec.gov/api/xbrl/companyfacts/CIK0000000001.json',periodStart:'2025-07-01',periodEnd:'2026-06-30',availableAt:'2026-08-01T00:00:00Z',retrievedAt:asOf,currency:'USD',rightsStatus:'redistribution-permitted',confidence:'high',...extra});
const SIC={operating:3571,bank:6022,insurer:6331,reit:6798,utility:4911,financial:6199,shell:6770};

/** One synthetic issuer: aligned SEC facts, a fresh quote, chart signals and a
 * split-reviewed one-year share change. */
// Amounts are in millions of dollars, so the market-risk size cap sees real company sizes; every ratio is unchanged.
const millions=values=>Object.fromEntries(Object.entries(values).map(([key,value])=>[key,typeof value==='number'?value*1e6:value]));
function company({sic=3571,current:currentM,prior:priorM={},cap:capM,dilution=0,price=10,trend=1,deathSpiral='clean',annualNetIncome:annualM,securityType='common'}){
 const current=millions(currentM),prior=millions(priorM),cap=capM*1e6,annualNetIncome=annualM?.map(item=>({...item,value:item.value*1e6}));
 const facts={version:'sec-model-facts-v1',cik:1,unit:'USD',basis:'annual',start:'2025-07-01',end:'2026-06-30',priorEnd:'2025-06-30',availableAt:'2026-08-01T23:59:59Z',retrievedAt:asOf,current,prior,tags:{},
  annualNetIncome:annualNetIncome??[{end:'2024-06-30',value:prior.netIncome??current.netIncome},{end:'2025-06-30',value:prior.netIncome??current.netIncome}],
  result:{basis:'quarter',end:'2026-06-30',priorEnd:'2025-06-30',netIncome:current.netIncome/4,priorNetIncome:(prior.netIncome??current.netIncome)/4,tag:'NetIncomeLoss',availableAt:'2026-08-01T23:59:59Z'},conflicts:[]};
 const raw=sec({source:'SEC reported share ratio; corporate actions unverified',periodStart:'2025-06-30'});
 const snapshot={symbol:'SYN',name:'Synthetic',asOf,cik:1,securityType,exchange:'Nasdaq',listingStatus:'current',price,marketCap:cap,ma30w:price/trend,low52w:price*.7,high52w:price*1.2,return12m:trend-1,
  shareCountRatio:1+dilution,dilution,splitAdjusted:false,deathSpiral,
  provenance:{industryModel:sec({source:'SEC EDGAR submissions · issuer SIC classification',periodStart:undefined,periodEnd:'2026-10-03',availableAt:asOf,tag:`SIC ${sic}: fixture`}),
   price:quote,marketCap:quote,ma30w:chart,low52w:chart,high52w:chart,return12m:chart,shareCountRatio:raw,dilution:raw,deathSpiral:sec({periodStart:undefined,tag:'financing-risk-v2; '+deathSpiral})},
  opportunityResearch:{earnings:{providerStatus:'retrieved',coverage:{annualPeriodsFound:0,quarterlyPeriodsFound:0,selectedUnit:'USD'},annual:[],quarterly:[],missing:[],conflicts:[],limitations:[],readyForScoring:false},modelFacts:facts}};
 return reviewShareSplits(snapshot,[],'2025-06-01','2026-10-02',chart);
}
const operating={
 strong:()=>company({sic:SIC.operating,cap:3000,current:{revenue:1000,grossProfit:600,operatingIncome:250,netIncome:200,operatingCashFlow:260,capex:40,cash:500,debt:100,assets:2000,equity:1200,longTermDebt:100,currentAssets:800,currentLiabilities:300,liabilities:800},prior:{revenue:850,grossProfit:480,operatingIncome:190,netIncome:150,operatingCashFlow:200,assets:1900,longTermDebt:150,currentAssets:700,currentLiabilities:300},trend:1.1}),
 weak:()=>company({sic:SIC.operating,cap:5000,dilution:.15,deathSpiral:'elevated',current:{revenue:900,grossProfit:120,operatingIncome:10,netIncome:5,operatingCashFlow:20,capex:60,cash:20,debt:600,assets:1500,equity:300,longTermDebt:600,currentAssets:200,currentLiabilities:400,liabilities:1200},prior:{revenue:1000,grossProfit:180,operatingIncome:60,netIncome:40,operatingCashFlow:70,assets:1400,longTermDebt:500,currentAssets:300,currentLiabilities:350},trend:.7}),
};
const MODELS={
 operating,
 'loss-making':{
  strong:()=>company({sic:SIC.operating,cap:800,current:{revenue:300,grossProfit:210,operatingIncome:-60,netIncome:-50,operatingCashFlow:-40,capex:10,cash:600,debt:0,assets:900,equity:800,longTermDebt:0,currentAssets:700,currentLiabilities:80,liabilities:100},prior:{revenue:200,grossProfit:130,operatingIncome:-90,netIncome:-80,operatingCashFlow:-70,assets:950,longTermDebt:0,currentAssets:650,currentLiabilities:90},trend:1.1}),
  weak:()=>company({sic:SIC.operating,cap:400,dilution:.6,deathSpiral:'severe',current:{netIncome:-90,operatingIncome:-95,operatingCashFlow:-80,cash:20,debt:50,assets:60,equity:5,currentAssets:25,currentLiabilities:50,liabilities:55},prior:{netIncome:-60,operatingCashFlow:-50,assets:100,currentAssets:80,currentLiabilities:30},trend:.5}),
 },
 bank:{
  strong:()=>company({sic:SIC.bank,cap:1300,current:{revenue:600,netIncome:140,assets:10000,equity:1150,loans:6000,deposits:8200,provision:15},prior:{revenue:550,netIncome:120},trend:1.05}),
  weak:()=>company({sic:SIC.bank,cap:900,dilution:.2,current:{revenue:500,netIncome:15,assets:10000,equity:480,loans:9300,deposits:7800,provision:190},prior:{revenue:560,netIncome:80},annualNetIncome:[{end:'2024-06-30',value:-40},{end:'2025-06-30',value:80}],trend:.8}),
 },
 insurer:{
  strong:()=>company({sic:SIC.insurer,cap:3600,current:{revenue:2000,netIncome:200,assets:5000,equity:1500,totalExpenses:1760},prior:{revenue:1850,netIncome:170},trend:1.05}),
  weak:()=>company({sic:SIC.insurer,cap:2000,dilution:.1,current:{revenue:2000,netIncome:10,assets:6000,equity:420,totalExpenses:2080},prior:{revenue:2100,netIncome:60},annualNetIncome:[{end:'2024-06-30',value:-50},{end:'2025-06-30',value:60}],trend:.8}),
 },
 reit:{
  strong:()=>company({sic:SIC.reit,cap:3000,current:{revenue:500,netIncome:100,depreciation:150,saleGains:10,operatingCashFlow:260,operatingIncome:260,interestExpense:50,dividends:170,assets:5000,equity:3000,liabilities:2000},prior:{revenue:460,netIncome:90},trend:1.05}),
  weak:()=>company({sic:SIC.reit,cap:2000,dilution:.12,current:{revenue:400,netIncome:-20,depreciation:90,operatingCashFlow:60,operatingIncome:90,interestExpense:80,dividends:120,assets:5000,equity:600,liabilities:4400},prior:{revenue:430,netIncome:10},trend:.75}),
 },
 utility:{
  strong:()=>company({sic:SIC.utility,cap:2500,current:{revenue:1000,netIncome:150,pretaxIncome:190,interestExpense:60,assets:5000,equity:1750,liabilities:3250},prior:{revenue:950,netIncome:140},trend:1.05}),
  weak:()=>company({sic:SIC.utility,cap:2500,dilution:.1,current:{revenue:1000,netIncome:15,pretaxIncome:20,interestExpense:90,assets:5000,equity:500,liabilities:4500},prior:{revenue:1050,netIncome:60},trend:.8}),
 },
 financial:{
  strong:()=>company({sic:SIC.financial,cap:1800,current:{revenue:500,netIncome:150,assets:2000,equity:900},prior:{revenue:440,netIncome:120},trend:1.05}),
  weak:()=>company({sic:SIC.financial,cap:1500,dilution:.15,current:{revenue:500,netIncome:5,assets:4000,equity:220},prior:{revenue:560,netIncome:60},annualNetIncome:[{end:'2024-06-30',value:-30},{end:'2025-06-30',value:60}],trend:.8}),
 },
};

test('every sector model rates a strong synthetic company well above a weak one under its own model',()=>{
 for(const [model,{strong,weak}] of Object.entries(MODELS)){
  const good=evaluateOpportunity(strong()),bad=evaluateOpportunity(weak());
  assert.equal(good.ratingModel,model,`${model}: strong model`);assert.equal(bad.ratingModel,model,`${model}: weak model`);
  assert.notEqual(good.ratingStatus,'insufficient',`${model} strong coverage ${good.dataCoveragePct}`);assert.notEqual(bad.ratingStatus,'insufficient',`${model} weak coverage ${bad.dataCoveragePct}`);
  // Family calibration lowers the generous financial models by up to about 8 points.
  assert.ok(good.score>=55,`${model} strong ${good.score}`);assert.ok(bad.score<=35,`${model} weak ${bad.score}`);assert.ok(good.score-bad.score>=40,`${model} gap ${good.score-bad.score}`);
  for(const result of [good,bad]){assert.equal(isCurrentOpportunityEvaluation(result),true);assert.equal(result.factors.find(item=>item.id==='catalysts').excluded,true);assert.ok(result.factors.every(item=>item.excluded===(item.effectiveWeight===0)&&Array.isArray(item.missingInputs)));assert.doesNotMatch(result.ratingNote,/احتمال (?!ربح)/);assert.match(result.ratingNote,/ليست احتمال ربح/);}
 }
});

test('sector classification follows the SEC SIC and keeps waste services in the operating model',()=>{
 assert.deepEqual([6022,6035,6331,6798,4911,4953,6199,6794,6770,3571,9721,null].map(businessKindForSic),['bank','bank','insurer','reit','utility','operating','financial','operating','shell','operating','unclassified','unclassified']);
});

test('every grading curve is monotonic and continuous, so a tiny change cannot flip a grade',()=>{
 for(const [name,curve] of Object.entries(CURVES)){
  const low=curve[0][0],high=curve.at(-1)[0],span=high-low,direction=Math.sign(curve.at(-1)[1]-curve[0][1]);
  let previous=gradeOnCurve(curve,low-span);
  for(let step=0;step<=4000;step++){
   const x=low-span/2+step*span*2/4000,grade=gradeOnCurve(curve,x);
   assert.ok(grade>=0&&grade<=10,name);assert.ok(direction*(grade-previous)>=-1e-12,`${name} not monotonic at ${x}`);
   assert.ok(Math.abs(grade-previous)<=10*(span*2/4000)/Math.min(...curve.slice(1).map(([x1],index)=>x1-curve[index][0]))+1e-9,`${name} jumps at ${x}`);
   previous=grade;
  }
 }
 for(const table of Object.values(RATING_MODELS))for(const factor of new Set(table.map(item=>item.factor)))assert.equal(table.filter(item=>item.factor===factor&&!item.optional).reduce((sum,item)=>sum+item.weight,0)>0,true);
});

test('removing any single input never raises the status and cannot turn a weak company into a good one',()=>{
 for(const [model,{strong,weak}] of Object.entries(MODELS))for(const build of [strong,weak]){
  const base=evaluateOpportunity(build());
  const ids=new Set([...Object.keys(build().opportunityResearch.modelFacts.current).map(id=>`current.${id}`),...Object.keys(build().opportunityResearch.modelFacts.prior).map(id=>`prior.${id}`),'price','marketCap','dilution','deathSpiral','ma30w','return12m','result','annualNetIncome']);
  for(const id of ids){
   const row=build(),facts=row.opportunityResearch.modelFacts;
   if(id.startsWith('current.'))delete facts.current[id.slice(8)];else if(id.startsWith('prior.'))delete facts.prior[id.slice(6)];
   else if(id==='result')delete facts.result;else if(id==='annualNetIncome')facts.annualNetIncome=[];else{delete row[id];delete row.provenance[id];}
   const result=evaluateOpportunity(row);
   assert.ok(RATING_TIER[result.ratingStatus]>=RATING_TIER[base.ratingStatus],`${model}: removing ${id} raised ${base.ratingStatus} to ${result.ratingStatus}`);
   if(build===weak)assert.ok(result.score<=45,`${model}: removing ${id} lifted the weak company to ${result.score}`);
  }
 }
});

test('negative evidence still bites when the rest is incomplete',()=>{
 const burn=company({cap:500,current:{netIncome:-100,operatingCashFlow:-80,cash:40,assets:100,equity:60,liabilities:40}});
 const metrics=readCompanyMetrics(burn);
 assert.equal(metrics.model,'loss-making');
 assert.equal(metrics.read('gross-margin').grade,0,'no reported sales with a loss and cash burn is graded, not skipped');
 assert.equal(metrics.read('sales-multiple').grade,0);assert.equal(metrics.read('price-sales').grade,0);
 const capexMissing=readCompanyMetrics(company({cap:500,current:{revenue:100,netIncome:-10,operatingCashFlow:-30,cash:100,assets:300,equity:200}}));
 // Changed (review S2): cash ÷ operating burn is the longest runway the company
 // could have, so without capex the runway and every free-cash-flow ratio are
 // missing; the burn itself still selects the loss model.
 assert.equal(capexMissing.model,'loss-making');
 for(const id of ['months-of-cash','runway','fcf-margin','fcf-yield'])assert.equal(capexMissing.read(id).value,null,`${id} is not computed from operating cash flow alone`);
 const capexUnknownProfit=readCompanyMetrics(company({cap:500,current:{revenue:100,netIncome:-10,operatingCashFlow:30,cash:100,assets:300,equity:200}}));
 assert.equal(capexUnknownProfit.model,'loss-making','positive operating cash flow with unknown capex does not move a net loss into the profitable model');
 assert.equal(capexUnknownProfit.read('runway').grade,undefined,'and does not earn the full runway grade');assert.equal(capexUnknownProfit.read('runway').value,null);
 const negativeOwnerEarnings=readCompanyMetrics(company({cap:500,current:{revenue:100,grossProfit:50,netIncome:5,operatingCashFlow:5,capex:30,cash:10,assets:300,equity:200}}));
 assert.equal(negativeOwnerEarnings.model,'operating');assert.equal(negativeOwnerEarnings.read('intrinsic-value-sensitivity').grade,0);
 const severe=evaluateOpportunity({...operating.strong(),deathSpiral:'severe'});
 assert.equal(severe.factors.find(item=>item.id==='downsideRisk').calculation.inputs.find(item=>item.name==='financing-review:grade').value,0);
});

test('instruments, shells, unknown types and unconfirmed listings cannot receive a company score',()=>{
 for(const securityType of ['warrant','right','unit','preferred','debt','fund']){const result=evaluateOpportunity({...operating.strong(),securityType});assert.equal(result.ratingStatus,'not-rated');assert.equal(result.score,0);assert.ok(result.factors.every(item=>item.points===0));}
 const shell=evaluateOpportunity(company({sic:SIC.shell,cap:100,current:{netIncome:1,assets:100,equity:99}}));assert.equal(shell.ratingStatus,'not-rated');assert.equal(shell.score,0);
 assert.equal(evaluateOpportunity({...operating.strong(),securityType:'unknown'}).ratingStatus,'insufficient');
 const unconfirmed=evaluateOpportunity({...operating.strong(),listingStatus:'not-confirmed-current'});assert.equal(unconfirmed.ratingStatus,'insufficient');assert.equal(unconfirmed.score,0);
 const adr=readCompanyMetrics({...operating.strong(),securityType:'adr'});
 assert.equal(adr.read('fcf-yield').value,null,'an ADR without its conversion ratio has no price-based ratio');assert.ok(adr.read('profit-margin').value>0,'company-level ratios do not need the ratio');
});

test('coverage boundaries: below 60 has no score, 60 up to 80 is partial, 80 and above is rated, rounding never lifts',()=>{
 assert.deepEqual([0,59.99,60,79.99,80,100].map(ratingStatusForCoverage),['insufficient','insufficient','partial','partial','rated','rated']);
 const factors=(coverage)=>[{weight:25,counted:true,modelInputCoveragePct:coverage},{weight:20,counted:false,modelInputCoveragePct:0},...[15,12,10,10,5,3].map(weight=>({weight,counted:true,modelInputCoveragePct:coverage}))];
 assert.equal(opportunityDataCoverage(factors(59.99)),59.99);assert.equal(opportunityDataCoverage(factors(60)),60);
 assert.equal(opportunityDataCoverage([{weight:3,counted:true,modelInputCoveragePct:66.67},{weight:7,counted:true,modelInputCoveragePct:57.14}]),59.99,'59.998 rounds down');
 const weights=opportunityEffectiveWeights(factors(50));assert.equal(Math.round(weights.reduce((a,b)=>a+b,0)*100),10000);assert.equal(weights[1],0);
});

test('industry percentiles: distinct issuers, mid-rank ties, outliers by rank and widening for small groups',()=>{
 const observation=(cik,sic,value,symbol=`S${cik}`)=>({symbol,cik,family:'operating',sic,end:'2026-06-30',asOf:'2026-10-02T00:00:00.000Z',availableAt:'2026-08-01T00:00:00.000Z',metrics:{'profit-margin':value,'cash-debt':.5}});
 const rows=Array.from({length:12},(_,index)=>observation(index+1,3571,index<4?.1:index/100));
 rows.push(observation(1,3571,.1,'S1B'),{...observation(2,3571,.1,'S2B'),metrics:{'profit-margin':.1,'cash-debt':.9}});
 const unique=uniqueIndustryIssuers(rows);assert.equal(unique.length,12,'one vote per issuer');assert.equal(unique.find(item=>item.cik===2).metrics['cash-debt'],undefined,'a company ratio the listings disagree on is dropped');
 const distributions=buildIndustryDistributions(rows),context=buildIndustryContext(observation(1,3571,.1),distributions);
 assert.equal(context.metrics['profit-margin'].level,4);assert.equal(context.metrics['profit-margin'].count,12);assert.equal(context.metrics['profit-margin'].equal,5,'the four ties plus the issuer at 0.10');
 const tie=industryGrade(context,'operating',3571,'profit-margin',.1,true,'2026-10-02T00:00:00.000Z');assert.ok(Math.abs(tie.grade-(5+(10*(6+2.5)/12-5)*12/(12+PEER_SHRINK_ISSUERS)))<1e-12,'mid-rank, shrunk toward the middle by group size');
 assert.equal(industryGrade(context,'operating',3571,'profit-margin',.11,true,'2026-10-02T00:00:00.000Z'),null,'a saved position for another value is ignored');
 const outlier=buildIndustryContext(observation(1,3571,.1),buildIndustryDistributions([...rows,observation(99,3571,1e9)]));
 assert.equal(outlier.metrics['profit-margin'].below,context.metrics['profit-margin'].below,'an extreme peer moves nobody by more than one rank');
 const small=Array.from({length:MINIMUM_INDUSTRY_ISSUERS-1},(_,index)=>observation(index+1,3572,index/10));
 const wider=[...small,...Array.from({length:5},(_,index)=>observation(50+index,3579,index/10))];
 const widened=buildIndustryContext(observation(1,3572,0),buildIndustryDistributions(wider));assert.equal(widened.metrics['profit-margin'].level,3);assert.equal(widened.metrics['profit-margin'].count,14);
 assert.deepEqual(buildIndustryContext(observation(1,3572,0),buildIndustryDistributions(small)).metrics,{},'too few peers leaves the absolute standard alone');
});

test('a saved evaluation reproduces from its snapshot and saved industry position, and its hash is stable',()=>{
 const peers=Array.from({length:12},(_,index)=>{const row=operating.strong();row.cik=index+1;row.symbol=`P${index}`;row.opportunityResearch.modelFacts={...row.opportunityResearch.modelFacts,cik:index+1,current:{...row.opportunityResearch.modelFacts.current,netIncome:50+index*20}};return row;});
 const observations=peers.map(industryObservation);assert.ok(observations.every(Boolean));
 const distributions=buildIndustryDistributions(observations),target={...peers[3],industryContext:buildIndustryContext(observations[3],distributions)};
 const first=evaluateOpportunity(target),again=evaluateOpportunity(structuredClone(target));
 assert.deepEqual(first,again);assert.equal(first.evaluationHash,again.evaluationHash);
 assert.ok(first.factors.find(item=>item.id==='earningsQuality').calculation.inputs.some(item=>item.name==='profit-margin:peer-count'&&item.value===12));
 assert.equal(ratingArithmeticValid(first),true);assert.equal(first.score,opportunityPointsTotal(first.factors));
 assert.equal(Math.round(first.factors.reduce((sum,item)=>sum+item.effectiveWeight,0)*100),10000);
 for(const tamper of [r=>r.factors[0].points+=.01,r=>r.score+=.01,r=>r.dataCoveragePct=95,r=>r.ratingStatus='rated',r=>r.factors[1].counted=true,r=>r.factors[2].effectiveWeight+=1]){const copy=structuredClone(first);tamper(copy);if(JSON.stringify(copy)!==JSON.stringify(first))assert.equal(isCurrentOpportunityEvaluation(copy),false);}
 const reordered=Object.fromEntries(Object.entries(structuredClone(target)).reverse());assert.equal(evaluateOpportunity(reordered).evaluationHash,first.evaluationHash,'field order does not change identity');
});

test('Piotroski: all nine checks are reported, need six with data, and are skipped for banks and insurers',()=>{
 const all=readCompanyMetrics(operating.strong()).read('piotroski');assert.equal(all.checks.known,9);assert.equal(all.checks.passed,9);assert.equal(all.grade,10);
 const none=readCompanyMetrics(company({cap:1000,dilution:.1,current:{revenue:900,grossProfit:300,netIncome:-5,operatingCashFlow:-10,assets:2000,longTermDebt:800,currentAssets:300,currentLiabilities:400},prior:{revenue:1000,grossProfit:400,netIncome:20,assets:1900,longTermDebt:600,currentAssets:400,currentLiabilities:300}})).read('piotroski');
 assert.equal(none.checks.known,9);assert.equal(none.checks.passed,0);assert.equal(none.grade,0);
 assert.deepEqual(Object.keys(all.checks.results),['positive-income','positive-cash-flow','rising-return','cash-above-income','lower-leverage','higher-liquidity','no-new-shares','higher-gross-margin','higher-turnover']);
 const few=readCompanyMetrics(company({cap:1000,current:{netIncome:5,operatingCashFlow:6,assets:100},prior:{}})).read('piotroski');assert.equal(few.reason,'insufficient-checks');
 for(const model of ['bank','insurer'])assert.ok(!RATING_MODELS[model].some(item=>item.metric==='piotroski'));
});

const filing=(accn,form,filed,end)=>({accn,form,filed,end,fy:2026,fp:'Q2'});
const factsPayload=({cover=[1000],balance=1000,average,minority=0,coverAccession='0000000001-26-000002'}={})=>({cik:1,facts:{
 dei:{EntityCommonStockSharesOutstanding:{units:{shares:cover.map(val=>({...filing(coverAccession,'10-Q','2026-08-01','2026-07-25'),val}))}}},
 'us-gaap':{
  Assets:{units:{USD:[{...filing('0000000001-26-000002','10-Q','2026-08-01','2026-06-30'),val:2000},{...filing('0000000001-26-000001','10-K','2026-02-20','2025-12-31'),val:1900,fp:'FY'}]}},
  StockholdersEquity:{units:{USD:[{...filing('0000000001-26-000002','10-Q','2026-08-01','2026-06-30'),val:1000}]}},
  StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest:{units:{USD:[{...filing('0000000001-26-000002','10-Q','2026-08-01','2026-06-30'),val:1000+minority}]}},
  ...(minority?{MinorityInterest:{units:{USD:[{...filing('0000000001-26-000002','10-Q','2026-08-01','2026-06-30'),val:minority}]}}}:{}),
  NetIncomeLoss:{units:{USD:[{...filing('0000000001-26-000002','10-Q','2026-08-01','2026-06-30'),start:'2026-01-01',val:60},{...filing('0000000001-26-000002','10-Q','2026-08-01','2025-06-30'),start:'2025-01-01',val:50},{...filing('0000000001-26-000001','10-K','2026-02-20','2025-12-31'),start:'2025-01-01',val:100,fp:'FY'}]}},
  ...(balance?{CommonStockSharesOutstanding:{units:{shares:[{...filing('0000000001-26-000002','10-Q','2026-08-01','2026-06-30'),val:balance}]}}}:{}),
  ...(average?{WeightedAverageNumberOfSharesOutstandingBasic:{units:{shares:[{...filing('0000000001-26-000002','10-Q','2026-08-01','2026-06-30'),start:'2026-04-01',val:average}]}}}:{}),
 }}});

test('SEC facts bridge a trailing year from the annual report and matching year-to-date periods',()=>{
 const facts=buildSecModelFacts(1,factsPayload(),asOf,asOf);
 assert.equal(facts.basis,'ttm');assert.equal(facts.end,'2026-06-30');assert.equal(facts.current.netIncome,110);
 assert.equal(buildSecModelFacts(1,factsPayload(),'2026-07-15T00:00:00Z','2026-07-15T00:00:00Z').end,'2025-12-31','a report filed after the cutoff is invisible');
});

test('cover-page share count proves capitalization only for one class, and multi-class traps are withheld',()=>{
 const prove=payload=>proveEquityCapitalization(1,payload,buildSecModelFacts(1,payload,asOf,asOf),asOf,asOf);
 const single=prove(factsPayload());assert.equal(single.totalCommonShares,1000);assert.equal(single.economicCommonClassCount,1);
 assert.equal(prove(factsPayload({balance:1500})),null,'the statement count of all classes exceeds the cover count of one class');
 assert.equal(prove(factsPayload({cover:[600,400]})),null,'two undimensioned cover values cannot be one class');
 assert.equal(prove(factsPayload({coverAccession:'0000000001-26-000001'})),null,'a cover count from an older report does not describe the newest one');
 assert.equal(prove(factsPayload({balance:0,average:1500})),null,'no balance-sheet count and a larger EPS share base is withheld');
 assert.equal(prove(factsPayload({balance:0,average:1005})).totalCommonShares,1000,'the EPS share base can confirm the count when the balance line is split by class');
 assert.equal(prove(factsPayload({minority:300})),null,'material outside owners of the operating business (Up-C) are withheld');
 const snapshot={cik:1,asOf,price:10,marketCap:10000,issuerCommonListingCount:1,equityCapitalizationReview:single,provenance:{price:quote,marketCap:quote}};
 assert.equal(hasReviewedEquityCapitalization(snapshot),true);
 assert.equal(hasReviewedEquityCapitalization({...snapshot,marketCap:15000}),false,'vendor capitalization implying another share count is withheld');
 assert.equal(hasReviewedEquityCapitalization({...snapshot,issuerCommonListingCount:2}),false);
});

test('reverse splits are reconciled, and a split near a reported date is never called dilution or none',()=>{
 const raw={...sec({source:'SEC reported share ratio; corporate actions unverified',periodStart:'2025-06-30'}),dependencies:[sec({periodStart:undefined,periodEnd:'2025-06-30',availableAt:'2025-08-01T00:00:00Z'}),sec({periodStart:undefined})]};
 const row={symbol:'SYN',asOf,shareCountRatio:.105,dilution:-.895,splitAdjusted:false,provenance:{shareCountRatio:raw,dilution:raw}};
 const reverse=reviewShareSplits(row,[{date:'2026-01-15',factor:.1}],'2025-06-01','2026-10-02',chart);
 assert.equal(hasVerifiedShareRatio(reverse),true);assert.ok(Math.abs(reverse.dilution-.05)<1e-12,'a 1-for-10 reverse split plus 5% issuance is 5% dilution');
 const ambiguous=reviewShareSplits(row,[{date:'2026-07-15',factor:.1}],'2025-06-01','2026-10-02',chart);
 assert.equal(hasVerifiedShareRatio(ambiguous),false,'a split after the period end but before filing may already be in the count');
 const unreviewed=company({cap:3000,current:{revenue:100,netIncome:10,assets:100,equity:50}});unreviewed.splitAdjusted=false;
 assert.equal(readCompanyMetrics(unreviewed).read('dilution').value,null);
 const payload={cik:1,facts:{dei:{EntityCommonStockSharesOutstanding:{units:{shares:[{end:'2025-07-25',val:100,filed:'2025-08-01',accn:'a',form:'10-Q'},{end:'2026-07-25',val:110,filed:'2026-08-01',accn:'b',form:'10-Q'},{end:'2025-07-25',val:1000,filed:'2026-08-01',accn:'b',form:'10-Q'}]}}}}};
 const change=secAnnualShareChange(1,payload,asOf,asOf);assert.ok(Math.abs(change.ratio-1.1)<1e-12,'the first-filed count is used, not a later restatement');
});

test('scan clock: split evidence fetched during the stage makes dilution observable instead of rejected as future data',()=>{
 const stage='2026-10-03T12:00:00.000Z',fetched='2026-10-03T12:04:00.000Z';
 const raw={...sec({source:'SEC reported share ratio; corporate actions unverified',periodStart:'2025-06-30'}),dependencies:[sec({periodStart:undefined,periodEnd:'2025-06-30',availableAt:'2025-08-01T00:00:00Z'}),sec({periodStart:undefined})]};
 const history={...chart,retrievedAt:fetched};
 const row=asOf=>({symbol:'SYN',asOf,shareCountRatio:1.04,dilution:.04,splitAdjusted:false,provenance:{shareCountRatio:raw,dilution:raw}});
 assert.equal(hasVerifiedShareRatio(reviewShareSplits(row(stage),[],'2025-06-01','2026-10-02',history)),false,'the old stage clock rejected its own evidence');
 assert.equal(scanEvidenceAsOf(stage,fetched),fetched);assert.equal(scanEvidenceAsOf(fetched,stage),fetched);assert.equal(scanEvidenceAsOf(stage,undefined),stage);
 assert.equal(scanEvidenceAsOf(stage,'2099-01-01T00:00:00.000Z',Date.parse(fetched)),fetched,'a retrieval time past the real clock is clamped to it');
 const reviewed=reviewShareSplits(row(scanEvidenceAsOf(stage,fetched)),[],'2025-06-01','2026-10-02',history);
 assert.equal(hasVerifiedShareRatio(reviewed),true);assert.ok(Math.abs(reviewed.dilution-.04)<1e-12);
 const unsure=reviewShareSplits(row(scanEvidenceAsOf(stage,fetched)),null,'2025-06-01','2026-10-02',history);
 assert.equal(hasVerifiedShareRatio(unsure),false,'missing split events are never read as none');
});

test('asset-holding companies: a balance sheet mostly in digital assets gets no company score',()=>{
 const holder=company({sic:6199,cap:2000,current:{revenue:600,netIncome:500,assets:2000,equity:1900,digitalAssets:1800},prior:{revenue:100,netIncome:20}});
 const result=evaluateOpportunity(holder);
 assert.equal(result.businessKind,'asset-holding');assert.equal(result.ratingModel,null);assert.equal(result.ratingStatus,'insufficient');assert.equal(result.score,0);assert.match(result.ratingNote,/90% من أصول الشركة أصول رقمية/);
 assert.equal(industryObservation(holder),null,'it is not a peer of the companies either');
 const small=company({sic:6199,cap:2000,current:{revenue:600,netIncome:150,assets:2000,equity:900,digitalAssets:200},prior:{revenue:500,netIncome:120}});
 assert.equal(evaluateOpportunity(small).businessKind,'financial','a minor holding does not change the model');
});

test('small peer groups count less: the same top rank moves the grade less among 10 than among 100',()=>{
 const at='2026-10-02T00:00:00.000Z',context=count=>({version:'industry-percentiles-v2',family:'operating',sic:3571,asOf:at,metrics:{'profit-margin':{value:.3,level:4,count,below:count-1,equal:1}}});
 const few=industryGrade(context(10),'operating',3571,'profit-margin',.3,true,at).grade,many=industryGrade(context(100),'operating',3571,'profit-margin',.3,true,at).grade;
 assert.ok(few<many&&few>5&&many<10);assert.ok(Math.abs(few-(5+(9.5-5)*10/20))<1e-12);
});

test('one unusual year is held to the company record, and a current collapse still counts in full',()=>{
 const annual=[{end:'2023-06-30',revenue:100,netIncome:-10,grossProfit:40,operatingIncome:-12,operatingCashFlow:-5,capex:2},{end:'2024-06-30',revenue:105,netIncome:-8,grossProfit:42,operatingIncome:-9,operatingCashFlow:-4,capex:2},{end:'2025-06-30',revenue:110,netIncome:-6,grossProfit:45,operatingIncome:-7,operatingCashFlow:-2,capex:2}];
 const spike=company({cap:500,current:{revenue:600,grossProfit:540,operatingIncome:300,netIncome:280,operatingCashFlow:260,capex:5,cash:300,assets:600,equity:500},prior:{revenue:110,grossProfit:45,operatingIncome:-7,netIncome:-6,operatingCashFlow:-2}});
 const plain=readCompanyMetrics(spike);spike.opportunityResearch.modelFacts.annual=annual;const held=readCompanyMetrics(spike);
 for(const metric of ['profit-margin','fcf-margin','gross-margin','growth','margin-trend'])assert.ok(held.read(metric).value<plain.read(metric).value,`${metric} is held to the record`);
 assert.match(held.read('profit-margin').note,/سنة استثنائية/);
 const good=evaluateOpportunity(company({cap:500,current:{revenue:600,grossProfit:540,operatingIncome:300,netIncome:280,operatingCashFlow:260,capex:5,cash:300,assets:600,equity:500},prior:{revenue:110,grossProfit:45,operatingIncome:-7,netIncome:-6,operatingCashFlow:-2}})).score;
 assert.ok(evaluateOpportunity(spike).score<good,'the windfall year alone no longer earns the top grades');
 const collapse=company({cap:500,current:{revenue:100,grossProfit:20,netIncome:-30,operatingCashFlow:-20,capex:1,cash:50,assets:300,equity:200},prior:{revenue:110}});
 collapse.opportunityResearch.modelFacts.annual=[{end:'2024-06-30',revenue:120,netIncome:30,grossProfit:60},{end:'2025-06-30',revenue:110,netIncome:25,grossProfit:55}];
 assert.equal(readCompanyMetrics(collapse).read('gross-margin').value,.2,'a better record never lifts a worse current window');
});

test('less than a year of cash caps downside risk; loss-makers are ranked on valuation against the whole sector',()=>{
 const short=company({cap:400,current:{revenue:100,grossProfit:60,netIncome:-40,operatingCashFlow:-60,capex:0,cash:30,debt:0,assets:200,equity:150},prior:{revenue:90,netIncome:-50,operatingCashFlow:-70}});
 const downside=evaluateOpportunity(short).factors.find(item=>item.id==='downsideRisk');
 assert.ok(downside.score<=5,`six months of cash caps downside at 5, got ${downside.score}`);assert.equal(downside.calculation.inputs.find(item=>item.name==='runway-cap:grade').value,5);
 const long=company({cap:400,current:{revenue:100,grossProfit:60,netIncome:-40,operatingCashFlow:-60,capex:0,cash:300,debt:0,assets:500,equity:450},prior:{revenue:90,netIncome:-50,operatingCashFlow:-70}});
 assert.equal(evaluateOpportunity(long).factors.find(item=>item.id==='downsideRisk').calculation.inputs.find(item=>item.name==='runway-cap:grade'),undefined);
 const profitable=industryObservation(operating.strong()),loser=industryObservation(short);
 assert.equal(profitable.family,loser.family,'one peer family for profitable and loss-making operating companies');
 assert.ok('price-sales' in profitable.metrics,'profitable companies are in the loss-makers\' valuation distribution');
});

test('partnership common units are rated as company equity; SPAC units stay unrated',()=>{
 const directory=(tag)=>({source:'Nasdaq Trader official symbol directory',url:'https://www.nasdaqtrader.com/dynamic/SymDir/nasdaqlisted.txt',periodEnd:'2026-10-02',availableAt:'2026-10-02T21:00:00Z',retrievedAt:asOf,confidence:'high',rightsStatus:'redistribution-permitted',tag});
 const lp={...operating.strong(),securityType:'unit'};lp.provenance={...lp.provenance,securityType:directory('Cheniere Energy Partners, LP Common Units')};
 const result=evaluateOpportunity(lp);assert.notEqual(result.ratingStatus,'not-rated');assert.ok(result.score>0);
 const mlp={...lp,provenance:{...lp.provenance,securityType:directory('MPLX LP Common Units Representing Limited Partner Interests')}};assert.notEqual(evaluateOpportunity(mlp).ratingStatus,'not-rated');
 for(const tag of ['McKinley Acquisition Corporation - Units','Colombier Acquisition Corp. III Units, each consisting of one Class A ordinary share and one-eighth of one warrant'])
  assert.equal(evaluateOpportunity({...lp,provenance:{...lp.provenance,securityType:directory(tag)}}).ratingStatus,'not-rated',tag);
 const blank={...lp,provenance:{...lp.provenance,industryModel:{...lp.provenance.industryModel,tag:'SIC 6770: Blank Checks'}}};assert.equal(evaluateOpportunity(blank).ratingStatus,'not-rated');
});

test('the published spec records the constants the code applies, and they change the rubric hash',async()=>{
 const {OPPORTUNITY_SPEC}=await import('../../.test-build/opportunity-spec.mjs');
 const {ASSET_HOLDING_SHARE}=await import('../../.test-build/opportunity-metrics.mjs');
 assert.equal(OPPORTUNITY_SPEC.peerShrinkIssuers,PEER_SHRINK_ISSUERS);assert.equal(OPPORTUNITY_SPEC.minimumIndustryIssuers,MINIMUM_INDUSTRY_ISSUERS);assert.equal(OPPORTUNITY_SPEC.assetHoldingShare,ASSET_HOLDING_SHARE);
 assert.equal(OPPORTUNITY_SPEC.version,'2.3.1-market-risk-valuation');
});

// Guards the rubric hash against code-only changes. If this fails, a change to
// classification, metric formulas or curves moved grades: raise
// RUBRIC_CODE_VERSION in lib/opportunity-spec.ts and pin the new fingerprint.
test('the rating-code fingerprint is pinned to RUBRIC_CODE_VERSION',async()=>{
 const {RUBRIC_CODE_VERSION}=await import('../../.test-build/opportunity-spec.mjs');
 const {businessKindForSic,gradeOnCurve,CURVES}=await import('../../.test-build/sector-models.mjs');
 const kinds=Array.from({length:9999},(_,index)=>businessKindForSic(index+1)).join(',');
 const curves=Object.entries(CURVES).map(([id,curve])=>[id,[-1e9,-1,-.1,0,.01,.05,.1,.2,.5,1,2,5,20,1e9].map(x=>gradeOnCurve(curve,x))]);
 const metrics=[operating.strong(),operating.weak(),company({cap:500,current:{revenue:100,netIncome:-10,operatingCashFlow:30,cash:100,assets:300,equity:200}})].map(row=>{const read=readCompanyMetrics(row);return [read.model,read.kind,Object.keys(RATING_MODELS).length,...['sales-multiple','fcf-yield','cash-debt','fcf-margin','runway','profit-margin','cash-conversion','gross-margin','growth','price-sales','book-yield'].map(id=>{const item=read.read(id);return [item.value,item.grade??null,item.reason??null];})];});
 const text=JSON.stringify([kinds,curves,metrics]);let hash=2166136261;for(const character of text){hash^=character.charCodeAt(0);hash=Math.imul(hash,16777619);}
 assert.deepEqual([RUBRIC_CODE_VERSION,(hash>>>0).toString(16)],[6,'9b8fbfc0']);
});

test('scan path: an ordinary operating company with SEC facts and a submissions SIC is rated, not insufficient',async()=>{
 const {applySecModelResearch,secIndustryEvidence}=await import('../../.test-build/sec-opportunity.mjs');
 const year=(end,start,accn,filed)=>({start,end,accn,filed,form:'10-K',fy:Number(end.slice(0,4)),fp:'FY'});
 const flows={Revenues:[62e9,64e9],GrossProfit:[35e9,37e9],OperatingIncomeLoss:[9e9,10e9],NetIncomeLoss:[6e9,7.5e9],NetCashProvidedByUsedInOperatingActivities:[13e9,14e9],PaymentsToAcquirePropertyPlantAndEquipment:[1.5e9,1.4e9]};
 const balances={Assets:[135e9,140e9],StockholdersEquity:[23e9,27e9],Liabilities:[112e9,113e9],AssetsCurrent:[32e9,34e9],LiabilitiesCurrent:[33e9,33e9],LongTermDebtNoncurrent:[50e9,49e9],CashAndCashEquivalentsAtCarryingValue:[13e9,14e9],CommonStockSharesOutstanding:[925e6,930e6]};
 const periods=[year('2024-12-31','2024-01-01','0000051143-25-000010','2025-02-20'),year('2025-12-31','2025-01-01','0000051143-26-000010','2026-02-20')];
 const us={};
 for(const [tag,values] of Object.entries(flows))us[tag]={units:{USD:values.map((val,index)=>({...periods[index],val}))}};
 for(const [tag,values] of Object.entries(balances))us[tag]={units:{[tag.includes('Shares')?'shares':'USD']:values.map((val,index)=>({...periods[index],start:undefined,val}))}};
 const payload={cik:51143,entityName:'Example Machines',facts:{'us-gaap':us,dei:{EntityCommonStockSharesOutstanding:{units:{shares:[{end:'2026-02-10',val:930e6,accn:'0000051143-26-000010',filed:'2026-02-20',form:'10-K',fy:2025,fp:'FY'}]}}}}};
 const raw={...sec({source:'SEC reported share ratio; corporate actions unverified',periodStart:'2025-06-30'}),dependencies:[sec({periodStart:undefined,periodEnd:'2025-06-30',availableAt:'2025-08-01T00:00:00Z'}),sec({periodStart:undefined})]};
 let snapshot={symbol:'EXM',name:'Example Machines',cik:51143,asOf,securityType:'common',exchange:'NYSE',listingStatus:'current',price:270,marketCap:270*930e6,ma30w:260,low52w:220,high52w:300,return12m:.1,shareCountRatio:1.005,dilution:.005,splitAdjusted:false,deathSpiral:'clean',
  provenance:{price:quote,marketCap:quote,ma30w:chart,low52w:chart,high52w:chart,return12m:chart,shareCountRatio:raw,dilution:raw,deathSpiral:sec({periodStart:undefined,tag:'financing-risk-v2; clean'})}};
 assert.equal(evaluateOpportunity(snapshot).ratingStatus,'insufficient','without the SEC industry the company has no model');
 // The loopback bulk copy keeps the SIC fields the model is chosen from.
 const {compactSubmissions}=await import('../../scripts/sec-bulk-allowlist.mjs');
 const submissions=compactSubmissions({cik:51143,sic:'3570',sicDescription:'Computer & Office Equipment',addresses:{},filings:{recent:{accessionNumber:[],filingDate:[],reportDate:[],acceptanceDateTime:[],form:[],primaryDocument:[]},files:[]}},51143);
 snapshot.provenance.industryModel=secIndustryEvidence(submissions,51143,asOf,asOf);
 assert.match(snapshot.provenance.industryModel.tag,/^SIC 3570:/);
 snapshot=applySecModelResearch(snapshot,payload,{splits:[],coverageStart:'2025-06-01',coverageEnd:'2026-10-02',evidence:chart});
 const result=evaluateOpportunity(snapshot);
 assert.equal(result.ratingModel,'operating');assert.ok(['rated','partial'].includes(result.ratingStatus),`${result.ratingStatus} at ${result.dataCoveragePct}%`);assert.ok(result.score>0);
});

test('peer distributions are point-in-time: a peer filing or price after the company\'s cutoff changes nothing',()=>{
 const at='2026-10-02T00:00:00.000Z',later='2026-10-02T05:00:00.000Z';
 const observation=(cik,value,availableAt='2026-08-01T00:00:00.000Z',asOf=at)=>({symbol:`S${cik}`,cik,family:'operating',sic:3571,end:'2026-06-30',asOf,availableAt,metrics:{'profit-margin':value}});
 const rows=Array.from({length:12},(_,index)=>observation(index+1,index/100));
 const before=buildIndustryContext(rows[5],buildIndustryDistributions(rows));
 // Peer 12 files a 10-Q three hours after the company's cutoff: its newer ratio
 // and every new peer that appears only then are invisible to this rating.
 const after=[...rows.slice(0,11),observation(12,.9,later,later),...Array.from({length:30},(_,index)=>observation(100+index,.5,later,later))];
 const context=buildIndustryContext(rows[5],buildIndustryDistributions(after));
 assert.equal(context.metrics['profit-margin'].count,11,'only peers available at the cutoff count');
 assert.equal(context.metrics['profit-margin'].below,before.metrics['profit-margin'].below);
 const late=buildIndustryContext(observation(13,.05,later,later),buildIndustryDistributions(after));
 assert.equal(late.metrics['profit-margin'].count,42,'a rating cut off later sees them');
 assert.equal(industryGrade(context,'operating',3571,'profit-margin',.05,true,later),null,'a position built for another cutoff is rejected');
 assert.ok(industryGrade(context,'operating',3571,'profit-margin',.05,true,at));
});

test('a source-conflicted ratio stays out of the peer distribution',()=>{
 const clean=industryObservation(operating.strong());assert.ok(clean.metrics['gross-margin']!==undefined&&clean.metrics['profit-margin']!==undefined);
 assert.ok(Date.parse(clean.availableAt)<=Date.parse(clean.asOf),'its evidence time is no later than its own cutoff');
 const conflicted=industryObservation({...operating.strong(),sourceConflicts:['revenue: اختلاف 12% لنفس الفترة بين اللقطتين']});
 assert.equal(conflicted.metrics['gross-margin'],undefined);assert.equal(conflicted.metrics['profit-margin'],undefined);
 assert.ok(conflicted.metrics['cash-debt']!==undefined,'ratios the conflict does not touch remain');
 assert.deepEqual(industryObservation({...operating.strong(),sourceConflicts:['free-form disagreement']}).metrics,{},'an unlocated conflict withholds every ratio');
});

test('one run cutoff: the latest row clock, applied forward only, with the acquisition time kept',async()=>{
 const {runEvaluationCutoff,atRunCutoff}=await import('../../.test-build/industry-grades.mjs');
 assert.equal(runEvaluationCutoff(['2026-10-01T00:00:00Z','2026-10-01T05:00:00.000Z','2026-09-30T00:00:00Z'],'x'),'2026-10-01T05:00:00.000Z');
 assert.equal(runEvaluationCutoff([],'fallback'),'fallback');
 assert.throws(()=>runEvaluationCutoff(['2026-10-01T00:00:00Z','not a date'],'x'),'a row without a clock blocks the cutoff');
 const row={symbol:'A',asOf:'2026-10-01T00:00:00Z'},moved=atRunCutoff(row,'2026-10-01T05:00:00.000Z');
 assert.deepEqual([moved.asOf,moved.acquiredAt],['2026-10-01T05:00:00.000Z','2026-10-01T00:00:00Z']);
 assert.equal(atRunCutoff(moved,'2026-10-01T05:00:00.000Z'),moved,'a row at the cutoff is unchanged');
 assert.throws(()=>atRunCutoff(row,'2026-09-30T00:00:00Z'),'a row newer than the cutoff is never moved back');
});

test('run capture span: days between the first and last row capture; unreadable times fail',async()=>{
 const {runCaptureSpan,MAX_RUN_CAPTURE_SPAN_DAYS,RunCutoffError}=await import('../../.test-build/industry-grades.mjs');
 const {OPPORTUNITY_SPEC}=await import('../../.test-build/opportunity-spec.mjs');
 assert.equal(OPPORTUNITY_SPEC.maxRunCaptureSpanDays,MAX_RUN_CAPTURE_SPAN_DAYS);
 assert.deepEqual(runCaptureSpan(['2026-10-01T00:00:00Z','2026-10-08T12:00:00Z','2026-10-03T00:00:00Z']),{days:7.5,first:'2026-10-01T00:00:00.000Z',last:'2026-10-08T12:00:00.000Z'});
 assert.equal(runCaptureSpan([]).days,0);
 assert.throws(()=>runCaptureSpan(['2026-10-01T00:00:00Z',null]),RunCutoffError);
});

test('publication floor counts priced common operating shares by quote date, whatever the quote rights',async()=>{
 const {releaseRatedShare}=await import('../../.test-build/opportunity-engine.mjs');
 const cutoff='2026-12-19T01:30:00.000Z',fresh='2026-12-18T21:00:00.000Z';
 const row=(over)=>({securityType:'common',businessKind:'operating',ratingStatus:'rated',price:10,priceAvailableAt:fresh,...over});
 const result=releaseRatedShare([
  row({}),row({ratingStatus:'partial'}),row({ratingStatus:'insufficient'}),row({ratingStatus:'insufficient'}),
  row({priceAvailableAt:'2026-12-01T21:00:00.000Z'}),// stale quote: not counted
  row({securityType:'warrant'}),row({businessKind:'bank'}),row({price:null}),row({priceAvailableAt:undefined}),
 ],cutoff);
 assert.deepEqual(result,{total:4,scored:2,share:0.5});
 assert.deepEqual(releaseRatedShare([],cutoff),{total:0,scored:0,share:0});
});

test('market risk caps downside risk for a collapsed, tiny or sub-dollar share and leaves an ordinary share alone',()=>{
 const downside=row=>evaluateOpportunity(row).factors.find(item=>item.id==='downsideRisk');
 const healthy=downside(operating.strong());
 assert.equal(healthy.calculation.inputs.some(item=>item.name.startsWith('market-risk-cap')),false,'a $3B share with a rising price has no market cap on risk');
 // Same balance sheet, but the price lost 95% in a year and the company is worth $4M at $0.60.
 const collapsed=operating.strong();Object.assign(collapsed,{price:.6,marketCap:4e6,return12m:-.95,ma30w:2,low52w:.5,high52w:14});
 const capped=downside(collapsed),inputs=Object.fromEntries(capped.calculation.inputs.map(item=>[item.name,item.value]));
 assert.equal(inputs['market-risk-cap:collapse:grade'],1,'−95% in a year: 20 × 0.05 = 1');
 assert.equal(inputs['market-risk-cap:size:grade'],0,'$4M is below the $5M floor');
 assert.equal(inputs['market-risk-cap:sub-dollar:grade'],3);
 assert.equal(inputs['market-risk-cap:grade'],0);assert.equal(capped.score,0);
 assert.match(capped.rationale,/مخاطر السوق: السعر هبط 95% خلال سنة/);
 // The cap is continuous in size: $22M sits near the middle of the $5M–$100M log scale.
 const small=operating.strong();Object.assign(small,{marketCap:22e6});
 const middle=Object.fromEntries(downside(small).calculation.inputs.map(item=>[item.name,item.value]))['market-risk-cap:size:grade'];
 assert.ok(middle>4.8&&middle<5.2,`$22M grades ${middle}`);
});

test('the market-risk cap also caps valuation: a nearly erased price is not evidence of cheapness',()=>{
 const valuation=row=>evaluateOpportunity(row).factors.find(item=>item.id==='valuation');
 const healthy=valuation(operating.strong());
 assert.equal(healthy.calculation.inputs.some(item=>item.name.startsWith('market-risk-cap')),false);
 const collapsed=operating.strong();Object.assign(collapsed,{price:1.08,marketCap:.65e6,return12m:-.9998,ma30w:2,low52w:.9,high52w:5000});
 const capped=valuation(collapsed);
 assert.equal(Object.fromEntries(capped.calculation.inputs.map(item=>[item.name,item.value]))['market-risk-cap:grade'],0);
 assert.equal(capped.score,0);
 assert.match(capped.rationale,/ليس دليلًا على قيمة/);
 // A 60% fall in a large company only trims the ceiling to 8.
 const fallen=operating.strong();Object.assign(fallen,{return12m:-.6});
 const trimmed=valuation(fallen);
 assert.equal(Object.fromEntries(trimmed.calculation.inputs.map(item=>[item.name,item.value]))['market-risk-cap:grade'],8);
 assert.ok(trimmed.score<=8);
});

test('a share below the liquidity minimum keeps its score but ranks with partial ratings, judged by date not by feed rights',async()=>{
 const withVolume=(value,availableAt='2026-10-02T21:00:00Z')=>{const row=operating.strong();row.medianDollarVolume20d=value;row.provenance.medianDollarVolume20d={...quote,rightsStatus:'unknown',availableAt,tag:'20-session median dollar volume'};return evaluateOpportunity(row);};
 const liquid=withVolume(2e6),thin=withVolume(40e3),stale=withVolume(40e3,'2026-09-01T21:00:00Z');
 assert.equal(liquid.ratingStatus,'rated');assert.equal(liquid.ratingLimit,undefined);
 assert.equal(thin.ratingStatus,'partial');assert.equal(thin.ratingLimit,'thin-trading');
 assert.equal(thin.score,liquid.score,'thin trading moves the rank, not the score');
 // The browser's own check accepts it (PAVS showed "invalid state" on 2026-12-21 without this rule).
 const {canonicalRating}=await import('../../.test-build/canonical-rating.mjs');const compact={symbol:'T',name:'T',asOf:thin.asOf,provenance:{}};
 assert.equal(canonicalRating(compact,thin),thin);
 for(const invalid of [{...thin,ratingStatus:'rated'},{...thin,ratingLimit:'other'},{...liquid,ratingLimit:'thin-trading'}])assert.throws(()=>canonicalRating({...compact,asOf:invalid.asOf},invalid));
 assert.match(thin.ratingNote,/التداول ضعيف: الوسيط اليومي 40 ألف دولار/);
 assert.equal(isCurrentOpportunityEvaluation(thin),true);
 assert.equal(stale.ratingStatus,'rated','an old volume figure proves nothing about today');
 assert.equal(ratingArithmeticValid({...liquid,ratingLimit:'thin-trading'}),false,'the limit must come with partial');
 assert.equal(ratingArithmeticValid({...thin,ratingLimit:undefined}),false,'partial with full data needs its reason');
});

test('family calibration lowers the generous financial models before the risk caps and never raises a family',async()=>{
 const {MODEL_CALIBRATION}=await import('../../.test-build/sector-models.mjs');
 for(const [model,table] of Object.entries(MODEL_CALIBRATION))for(const [factor,value] of Object.entries(table))assert.ok(value<=0,`${model} ${factor} ${value}`);
 assert.deepEqual(Object.values(MODEL_CALIBRATION.operating),[0,0,0,0,0]);assert.deepEqual(Object.values(MODEL_CALIBRATION['loss-making']),[0,0,0,0,0]);
 const bank=evaluateOpportunity(MODELS.bank.strong()),valuation=bank.factors.find(item=>item.id==='valuation');
 assert.equal(valuation.calculation.inputs.find(item=>item.name==='model-calibration').value,MODEL_CALIBRATION.bank.valuation);
 assert.match(valuation.rationale,/معايرة النموذج -1.1/);
 assert.equal(bank.factors.find(item=>item.id==='technicalTiming').calculation.inputs.some(item=>item.name==='model-calibration'),false,'timing is not calibrated');
 assert.equal(evaluateOpportunity(operating.strong()).factors.some(item=>item.calculation.inputs.some(input=>input.name==='model-calibration')),false);
});

test('digital assets reported in two parts are added up, so a crypto treasury is an asset holder',()=>{
 const fact=(end,val,extra={})=>({end,val,filed:'2026-11-05',form:'10-Q',accn:'0001-26-000001',fy:2027,fp:'Q1',...extra});
 const flow=(val)=>[fact('2026-09-30',val,{start:'2025-10-01'})];
 const payload={cik:2078856,entityName:'Treasury Co',facts:{'us-gaap':{
  Assets:{units:{USD:[fact('2026-09-30',3764e6)]}},
  CryptoAssetFairValueCurrent:{units:{USD:[fact('2026-09-30',1000e6)]}},CryptoAssetFairValueNoncurrent:{units:{USD:[fact('2026-09-30',2505e6)]}},
  NetIncomeLoss:{units:{USD:flow(300e6)}},Revenues:{units:{USD:flow(9e6)}},StockholdersEquity:{units:{USD:[fact('2026-09-30',3500e6)]}},
 }}};
 const facts=buildSecModelFacts(2078856,payload,'2026-12-18T21:00:00Z','2026-12-18T20:00:00Z','financial');
 assert.ok(facts,'facts build');assert.equal(facts.current.digitalAssets,3505e6);
 assert.equal(facts.tags.digitalAssets,'CryptoAssetFairValueCurrent+CryptoAssetFairValueNoncurrent');
});
