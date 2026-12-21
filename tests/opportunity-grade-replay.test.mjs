import test from 'node:test';
import assert from 'node:assert/strict';
import {replayOpportunityFactor} from '../research/opportunity-grade-replay.mjs';

const trace=(values={})=>{
  const components=[
    ['moving-average',40,['price','ma30w'],([price,average])=>price>0&&average>0?Math.max(0,Math.min(10,5+(price/average-1)*20)):0],
    ['range',30,['price','low52w','high52w'],([price,low,high])=>price>0&&low>0&&high>low?Math.max(0,Math.min(10,(price-low)/(high-low)*10)):0],
    ['trailing-return',30,['return12m'],([value])=>Math.max(0,Math.min(10,5+value*10))],
  ];
  const inputs=[];let points=0;
  for(const [name,weight,keys,calculate] of components){
    const raw=keys.map(key=>values[key]??({price:50,ma30w:40,low52w:25,high52w:75,return12m:.1}[key]));
    const grade=calculate(raw);points+=grade*weight/100;
    inputs.push({name:`${name}:weight`,value:weight},{name:`${name}:grade`,value:grade},...keys.map((key,index)=>({name:`${name}:${key}`,value:raw[index]})));
  }
  const score=Math.round(points*100)/100;
  return {proxy:true,score,featureValue:score/10,calculation:{rubricId:'technicalTiming-model-v5-opportunity',inputs}};
};

test('replays technical timing grades from all retained raw inputs and fixed component weights',()=>{
 const audit=trace();
 assert.deepEqual(replayOpportunityFactor('technicalTiming',audit),{status:'verified',score:audit.score,errors:[]});
});

test('replays financial strength and earnings quality arithmetic from each exact input tuple',()=>{
 const financial={proxy:true,score:5,featureValue:.5,calculation:{rubricId:'financialStrength-model-v5-opportunity',inputs:[
  {name:'cash-debt:weight',value:40},{name:'cash-debt:grade',value:5},{name:'cash-debt:cash',value:100},{name:'cash-debt:debt',value:100},
  {name:'fcf-margin:weight',value:40},{name:'fcf-margin:grade',value:2.5},{name:'fcf-margin:fcf',value:5},{name:'fcf-margin:revenue',value:100},
  {name:'runway:weight',value:20},{name:'runway:grade',value:10},{name:'runway:cash',value:100},{name:'runway:fcf',value:5},
 ]}};
 const earnings={proxy:true,score:5,featureValue:.5,calculation:{rubricId:'earningsQuality-model-v5-opportunity',inputs:[
  {name:'profit-margin:weight',value:30},{name:'profit-margin:grade',value:5},{name:'profit-margin:netIncome',value:10},{name:'profit-margin:revenue',value:100},
  {name:'fcf-margin:weight',value:40},{name:'fcf-margin:grade',value:3.977272727272727},{name:'fcf-margin:fcf',value:7.954545454545454},{name:'fcf-margin:revenue',value:100},
  {name:'cash-conversion:weight',value:30},{name:'cash-conversion:grade',value:6.363636363636363},{name:'cash-conversion:fcf',value:7.954545454545454},{name:'cash-conversion:netIncome',value:10},
 ]}};
 assert.equal(replayOpportunityFactor('financialStrength',financial).status,'verified');
 assert.equal(replayOpportunityFactor('earningsQuality',earnings).status,'verified');
 const inconsistent=structuredClone(financial);
 inconsistent.calculation.inputs.find(item=>item.name==='runway:fcf').value=4;
 assert.equal(replayOpportunityFactor('financialStrength',inconsistent).status,'invalid');
});

const policy={version:'normalized-owner-cashflow-v3-current-period',years:5,bearReturn:.18,baseReturn:.14,bullReturn:.10,terminalGrowth:.02,maxGrowth:.15,minGrowth:-.10,earningsMultiples:[8,12,16]};
const asOf='2024-12-31';
const evidence=(source,periodStart,periodEnd,{currency='USD',availableAt=periodEnd,url='https://data.sec.gov/submissions/CIK0000000001.json',dependencies}={})=>({source,url,periodStart,periodEnd,availableAt,retrievedAt:asOf,currency,scope:'consolidated',confidence:'high',...(dependencies?{dependencies}:{})});
function valuationAudit({quarterly=false,fallback=false}={}){
 const price=evidence('SEC price',undefined,asOf,{availableAt:asOf}),marketCap=evidence('SEC market capitalization',undefined,asOf,{availableAt:asOf});
 const acc='0000000001-24-000001',filing=evidence('Reviewed SEC filing equity capitalization',undefined,asOf,{availableAt:asOf,url:`https://www.sec.gov/Archives/edgar/data/1/${acc.replaceAll('-','')}/filing.htm`});filing.accession=acc;filing.contentHash='a'.repeat(64);
 const shareStart='2022-01-01',shareEnd='2023-12-31',secShare=evidence('SEC reported share ratio; corporate actions unverified',shareStart,shareEnd,{url:'https://data.sec.gov/api/xbrl/companyfacts/CIK0000000001.json'}),split=evidence('Yahoo Finance chart API · split events',shareStart,shareEnd,{url:'https://query1.finance.yahoo.com/v8/finance/chart/TEST?events=splits'});
 const share=evidence('SEC share counts + Yahoo split events',shareStart,shareEnd,{dependencies:[secShare,split]});
 const annualCandidates=[2021,2022,2023].map((year,index)=>{const start=`${year}-01-01`,end=`${year}-12-31`,metrics={};for(const [key,value] of Object.entries({revenue:[100,120,140][index],netIncome:[10,12,14][index],operatingCashFlow:[15,20,25][index],capitalExpenditure:-3,stockBasedCompensation:1}))metrics[key]={value,unit:'USD',source:evidence(`Annual ${key}`,start,end)};return {start,end,reportedCurrency:'USD',translation:'reported-usd',metrics};});
 const quarterlyCandidates=quarterly?[
  ['2024-01-01','2024-03-31'],['2024-04-01','2024-06-30'],['2024-07-01','2024-09-30'],['2024-10-01','2024-12-31'],
 ].map(([start,end])=>{const metrics={};for(const [key,value] of Object.entries({netIncome:2,operatingCashFlow:4,capitalExpenditure:-1,stockBasedCompensation:0.5}))metrics[key]={value,unit:'USD',source:evidence(`Quarter ${key}`,start,end)};return {start,end,reportedCurrency:'USD',translation:'reported-usd',metrics};}):[];
 const provenance={price,marketCap,revenue:annualCandidates[2].metrics.revenue.source,shareCountRatio:share,dilution:evidence('SEC share counts + Yahoo split events',shareStart,shareEnd,{dependencies:[secShare,split]}),evSales:evidence('Observed EV/Sales',undefined,'2023-12-31',{availableAt:asOf}),fcfYield:fallback?null:evidence('Observed FCF yield',undefined,'2023-12-31',{availableAt:asOf}),ps:fallback?evidence('Observed P/S',undefined,'2023-12-31',{availableAt:asOf}):null,netIncome:null,fcf:fallback?evidence('Observed annual FCF','2023-01-01','2023-12-31'):null};
 const context={schemaVersion:'opportunity-valuation-replay-v1',asOf,horizonMonths:6,cik:1,issuerCommonListingCount:1,securityType:'common',listingStatus:'current',industryModel:'industrial-operating-company',price:10,marketCap:100,revenue:100,netIncome:null,fcf:fallback?5:null,evSales:fallback?0:2,ps:fallback?3:null,fcfYield:fallback?null:.04,splitAdjusted:true,shareCountRatio:1,dilution:0,adrRatio:null,equityCapitalizationReview:{economicCommonClassCount:1,totalCommonShares:10,source:filing},provenance,sourceConflicts:[],earningsConflicts:[],annualCandidates,quarterlyCandidates};
 const normalizedCashflow=quarterly?10:16,normalizedEarnings=quarterly?8:12,growth=Math.max(policy.minGrowth,Math.min(policy.maxGrowth,Math.sqrt(140/100)-1));
 const scenarios=['bear','base','bull'].map((name,index)=>{const requiredReturn=[policy.bearReturn,policy.baseReturn,policy.bullReturn][index],initialGrowth=index===0?Math.min(0,growth):index===1?growth:Math.max(policy.minGrowth,Math.min(policy.maxGrowth,growth+.05)),terminalGrowth=Math.min(policy.terminalGrowth,initialGrowth);let cashflow=normalizedCashflow,cashflowValue=0,discountFactor=1;for(let year=1;year<=policy.years;year++){const faded=initialGrowth+(terminalGrowth-initialGrowth)*(year-1)/(policy.years-1);cashflow*=1+faded;discountFactor*=1+requiredReturn;cashflowValue+=cashflow/discountFactor;}cashflowValue=Number((cashflowValue+cashflow*(1+terminalGrowth)/(requiredReturn-terminalGrowth)/discountFactor).toFixed(2));const earningsValue=normalizedEarnings*policy.earningsMultiples[index],equityValue=Math.max(0,Math.min(cashflowValue,earningsValue)),valuePerSecurity=10*equityValue/100;return {name,requiredReturn,initialGrowth,terminalGrowth,cashflowValue,earningsValue,equityValue,valuePerSecurity,upside:valuePerSecurity/10-1,discount:1-10/valuePerSecurity};});
 const bear=scenarios[0],base=scenarios[1],intrinsicGrade=Math.round((Math.max(0,Math.min(1,1+bear.upside/.5))*6+Math.max(0,Math.min(1,base.upside))*4)*Math.max(0,Math.min(1,base.upside/.5))*100)/100;
 const salesBranch=fallback?'ps':'evSales',yieldMode=fallback?'from-margin-and-sales-multiple':'direct',yieldComponent=fallback?'fcf-yield-from-margin-and-sales-multiple':'fcf-yield',yieldGrade=fallback?Math.max(0,Math.min(10,5/100/3*100)):4;
 const inputs=[{name:'intrinsic-value-sensitivity:weight',value:60},{name:'intrinsic-value-sensitivity:grade',value:intrinsicGrade},{name:'sales-multiple:weight',value:25},{name:'sales-multiple:grade',value:7.5},{name:`sales-multiple:${salesBranch}`,value:fallback?3:2},{name:`${yieldComponent}:weight`,value:15},{name:`${yieldComponent}:grade`,value:yieldGrade},...(fallback?[{name:'fcf-yield-from-margin-and-sales-multiple:fcf',value:5},{name:'fcf-yield-from-margin-and-sales-multiple:revenue',value:100},{name:'fcf-yield-from-margin-and-sales-multiple:ps',value:3}]:[{name:'fcf-yield:fcfYield',value:.04}]),{name:'normalized owner cash flow',value:normalizedCashflow,unit:'USD'},{name:'normalized net income',value:normalizedEarnings,unit:'USD'},...scenarios.flatMap(x=>[{name:`${x.name}:intrinsic estimate`,value:x.valuePerSecurity,unit:'USD'},{name:`${x.name}:upside`,value:x.upside},{name:`${x.name}:required return assumption`,value:x.requiredReturn},{name:`${x.name}:growth assumption`,value:x.initialGrowth}])];
 const score=Math.round((intrinsicGrade*.6+7.5*.25+yieldGrade*.15)*100)/100;
 return {proxy:true,score,featureValue:score/10,sources:[],calculation:{rubricId:'valuation-model-v5-opportunity',inputs,replayContext:{schemaVersion:'opportunity-valuation-factor-replay-v1',valuation:context,intrinsicPolicy:policy,branchDecisions:{salesMultiple:salesBranch,fcfYield:yieldMode}}}};
}

test('replays intrinsic valuation normalization, all three scenarios, source branches, and factor arithmetic',()=>{
 const audit=valuationAudit();
 assert.deepEqual(replayOpportunityFactor('valuation',audit),{status:'verified',score:audit.score,errors:[]});
 assert.equal(audit.calculation.replayContext.valuation.annualCandidates.length,3);
 assert.equal(audit.calculation.replayContext.valuation.annualCandidates[0].metrics.operatingCashFlow.value,15);
});

test('valuation replay catches raw period tampering, omitted provenance, branch changes, and missing replay context',()=>{
 for(const mutate of [
  a=>{a.calculation.replayContext.valuation.annualCandidates[1].metrics.operatingCashFlow.value+=20;},
  a=>{a.calculation.replayContext.valuation.annualCandidates[1].metrics.netIncome.source=null;},
  a=>{a.calculation.replayContext.branchDecisions.salesMultiple='ps';},
  a=>{a.calculation.replayContext.valuation.quarterlyCandidates=[];a.calculation.replayContext.valuation.annualCandidates=[];},
 ]){const audit=valuationAudit();mutate(audit);assert.notEqual(replayOpportunityFactor('valuation',audit).status,'verified');}
 const noContext=valuationAudit();delete noContext.calculation.replayContext;assert.equal(replayOpportunityFactor('valuation',noContext).status,'unsupported');
});

test('valuation replay reapplies cutoff, fiscal alignment, capitalization, share-ratio and duplicate-period gates',()=>{
 for(const mutate of [
  a=>{a.calculation.replayContext.valuation.annualCandidates[2].metrics.netIncome.source.availableAt='2025-01-02';},
  a=>{a.calculation.replayContext.valuation.annualCandidates[2].metrics.netIncome.source.currency='EUR';},
  a=>{a.calculation.replayContext.valuation.annualCandidates[2].metrics.netIncome.source.periodEnd='2022-12-31';},
  a=>{a.calculation.replayContext.valuation.equityCapitalizationReview.totalCommonShares=11;},
  a=>{a.calculation.replayContext.valuation.shareCountRatio=2;},
  a=>{a.calculation.replayContext.valuation.annualCandidates.push(structuredClone(a.calculation.replayContext.valuation.annualCandidates[0]));},
 ]){const audit=valuationAudit();mutate(audit);assert.notEqual(replayOpportunityFactor('valuation',audit).status,'verified');}
});

test('valuation replay reselects four compatible quarters and recomputes the TTM normalization override',()=>{
 const audit=valuationAudit({quarterly:true});
 assert.deepEqual(replayOpportunityFactor('valuation',audit),{status:'verified',score:audit.score,errors:[]});
 const changed=structuredClone(audit);changed.calculation.replayContext.valuation.quarterlyCandidates[0].metrics.operatingCashFlow.value=9;
 assert.notEqual(replayOpportunityFactor('valuation',changed).status,'verified');
});

test('valuation replay reselects P/S and recomputes the FCF-margin fallback when EV/Sales and direct yield are unavailable',()=>{
 const audit=valuationAudit({fallback:true});
 assert.deepEqual(replayOpportunityFactor('valuation',audit),{status:'verified',score:audit.score,errors:[]});
 const mixedPeriods=structuredClone(audit);mixedPeriods.calculation.replayContext.valuation.provenance.revenue.periodEnd='2022-12-31';
 assert.notEqual(replayOpportunityFactor('valuation',mixedPeriods).status,'verified');
});

test('replays competitive-position grade only after each peer observation and top-20 cohort can be reselected',()=>{
 const cutoff='2025-12-31',ev=(source,periodStart,periodEnd=cutoff)=>({source,url:'https://data.sec.gov/api/xbrl/companyfacts/CIK0000000001.json',periodStart,periodEnd,availableAt:cutoff,retrievedAt:cutoff,currency:'USD',scope:'consolidated',confidence:'high'}),start='2024-01-01',end='2024-12-31',industry=ev('SEC issuer SIC',undefined),metric=(value)=>({value,unit:'USD',source:ev('SEC annual facts',start,end)}),annual=[{start,end,metrics:{revenue:metric(100),grossProfit:metric(60)}}];industry.tag='SIC 3571: synthetic';
 const candidates=Array.from({length:5},(_,index)=>{const cik=index+2,revenue=80+index*10,grossMargin=.1+index*.1,modelSource={...industry,url:`https://data.sec.gov/api/xbrl/companyfacts/CIK${String(cik).padStart(10,'0')}.json`},candidateAnnual=[{start,end,metrics:{revenue:metric(revenue),grossProfit:metric(revenue*grossMargin)}}],peer={symbol:`PEER${cik}`,cik,sic:3571,end,revenue,grossMargin,sources:[candidateAnnual[0].metrics.revenue.source,candidateAnnual[0].metrics.grossProfit.source,modelSource]};peer.replayContext={schemaVersion:'sec-peer-observation-replay-v1',cutoff,issuer:{symbol:peer.symbol,cik,securityType:'common',listingStatus:'current',industryModel:'industrial-operating-company',earningsConflicts:[],annual:candidateAnnual},observations:{provenance:{industryModel:modelSource}}};return peer;});
 const context={schemaVersion:'opportunity-competitive-position-replay-v1',cutoff,issuer:{symbol:'OWN',cik:1,securityType:'common',listingStatus:'current',industryModel:'industrial-operating-company',earningsConflicts:[],annual,quarterly:[]},observations:{grossMargin:.6,operatingMarginTrend:.05,revenueGrowth:.2,provenance:{grossMargin:ev('Own gross margin',start,end),operatingMarginTrend:ev('Own margin trend',start,end),revenueGrowth:ev('Own growth',start,end),industryModel:industry},sourceConflicts:[]},inputPeerContext:{version:'sec-sic-size-period-v1',asOf:cutoff,method:'fixture candidates',grade:null,peers:candidates,gaps:[]},peerCandidateSet:{complete:true,candidates},policy:{version:'sec-sic-size-period-v1',maximumPeers:20,minimumPeers:5,revenueRatioMinimum:.25,revenueRatioMaximum:4,maximumFiscalEndDistanceDays:45,equalMarginCredit:.5,percentileScale:10}};
 const selectedPeers=[...candidates].sort((a,b)=>Math.abs(Math.log(a.revenue/100))-Math.abs(Math.log(b.revenue/100))||a.cik-b.cik).slice(0,20),inputs=[{name:'gross-margin:weight',value:30},{name:'gross-margin:grade',value:9},{name:'gross-margin:grossMargin',value:.6},{name:'industry-peer-gross-margin:weight',value:20},{name:'industry-peer-gross-margin:grade',value:10},{name:'margin-trend:weight',value:30},{name:'margin-trend:grade',value:5},{name:'margin-trend:operatingMarginTrend',value:.05},{name:'growth:weight',value:20},{name:'growth:grade',value:5},{name:'growth:revenueGrowth',value:.2},{name:'issuer:annual-gross-margin',value:.6,unit:'ratio'},...selectedPeers.map(peer=>({name:`peer:${peer.symbol}:gross-margin`,value:peer.grossMargin,unit:'ratio'}))],score=7.2,audit={proxy:true,score,featureValue:score/10,calculation:{rubricId:'competitivePosition-model-v5-opportunity',inputs,replayContext:context}};
 assert.deepEqual(replayOpportunityFactor('competitivePosition',audit),{status:'verified',score,errors:[]});
 for(const mutate of [a=>a.calculation.replayContext.peerCandidateSet.candidates.pop(),a=>a.calculation.replayContext.peerCandidateSet.candidates[0].revenue+=1,a=>a.calculation.replayContext.peerCandidateSet.candidates[0].replayContext.issuer.annual[0].metrics.grossProfit.value=99,a=>{a.calculation.inputs.find(item=>item.name==='industry-peer-gross-margin:grade').value=0;},a=>{a.calculation.inputs.find(item=>item.name==='growth:revenueGrowth').value=.3;},a=>{a.calculation.inputs.find(item=>item.name==='gross-margin:grossMargin').value=.5;},a=>{a.calculation.inputs.reverse();},a=>{a.score=0;}]){const changed=structuredClone(audit);mutate(changed);assert.notEqual(replayOpportunityFactor('competitivePosition',changed).status,'verified');}
 const incomplete=structuredClone(audit);incomplete.calculation.replayContext.peerCandidateSet.complete=false;assert.equal(replayOpportunityFactor('competitivePosition',incomplete).status,'unsupported');
});

test('replays downside financing categories and rejects a grade inconsistent with its category',()=>{
 const grades={clean:10,mild:7,elevated:3,severe:0};
 for(const [state,financingGrade] of Object.entries(grades)){
  const score=Math.round((5*.4+5*.3+financingGrade*.3)*100)/100;
  const audit={proxy:true,score,featureValue:score/10,calculation:{rubricId:'downsideRisk-model-v5-opportunity',inputs:[
   {name:'cash-debt:weight',value:40},{name:'cash-debt:grade',value:5},{name:'cash-debt:cash',value:100},{name:'cash-debt:debt',value:100},
   {name:'dilution:weight',value:30},{name:'dilution:grade',value:5},{name:'dilution:dilution',value:.125},
   {name:'financing-review:weight',value:30},{name:'financing-review:grade',value:financingGrade},{name:'financing-review:deathSpiral',value:state},
  ]}};
  assert.equal(replayOpportunityFactor('downsideRisk',audit).status,'verified',state);
  audit.calculation.inputs.find(item=>item.name==='financing-review:grade').value=(financingGrade+1)%11;
  assert.equal(replayOpportunityFactor('downsideRisk',audit).status,'invalid',state);
 }
});

test('replays management outcomes and requires insider materiality to remain withheld',()=>{
 for(const [state,earningsGrade] of [['إيجابي',7],['سلبي',0]]){
  const score=Math.round((7.25*.4+earningsGrade*.3)*100)/100;
  const audit={proxy:true,score,featureValue:score/10,calculation:{rubricId:'management-model-v5-opportunity',inputs:[
   {name:'dilution-discipline:weight',value:40},{name:'dilution-discipline:grade',value:7.25},{name:'dilution-discipline:dilution',value:.06875},
   {name:'insider-purchase-materiality:weight',value:30},{name:'insider-purchase-materiality:grade',value:'missing-zero'},
   {name:'earnings-outcome:weight',value:30},{name:'earnings-outcome:grade',value:earningsGrade},{name:'earnings-outcome:lastEarningsStatus',value:state},
  ]}};
  assert.equal(replayOpportunityFactor('management',audit).status,'verified',state);
  audit.calculation.inputs.find(item=>item.name==='insider-purchase-materiality:grade').value=1;
  assert.equal(replayOpportunityFactor('management',audit).status,'invalid','insider dimension cannot earn proxy points');
 }
});

test('proxy catalyst rubric can assign only zero or unavailable component credit',()=>{
 const audit={proxy:true,score:0,featureValue:0,calculation:{rubricId:'catalysts-model-v5-opportunity',inputs:[
  {name:'growth-momentum:weight',value:50},{name:'growth-momentum:grade',value:0},{name:'growth-momentum:revenueGrowth',value:.3},
  {name:'backlog:weight',value:30},{name:'backlog:grade',value:'missing-zero'},{name:'backlog:backlog',value:'missing'},{name:'backlog:revenue',value:100},
  {name:'earnings-window:weight',value:20},{name:'earnings-window:grade',value:'missing-zero'},{name:'earnings-window:nextEarnings',value:'missing'},
 ]}};
 assert.equal(replayOpportunityFactor('catalysts',audit).status,'verified');
 audit.calculation.inputs.find(item=>item.name==='growth-momentum:grade').value=1;
 audit.score=.5;audit.featureValue=.05;
 assert.equal(replayOpportunityFactor('catalysts',audit).status,'invalid');
});

test('rejects changed component input, component grade, fixed weight, factor score, and feature value',()=>{
 for(const mutate of [
   audit=>{audit.calculation.inputs.find(item=>item.name==='moving-average:price').value=45;},
   audit=>{audit.calculation.inputs.find(item=>item.name==='range:grade').value+=1;},
   audit=>{audit.calculation.inputs.find(item=>item.name==='trailing-return:weight').value=20;},
   audit=>{audit.score+=1;},
   audit=>{audit.featureValue+=.1;},
 ]){
   const audit=structuredClone(trace());mutate(audit);
   assert.equal(replayOpportunityFactor('technicalTiming',audit).status,'invalid');
 }
});

test('zero-credit unavailable inputs cannot carry points and unsupported factors remain explicit',()=>{
 const audit=trace();
 audit.calculation.inputs.find(item=>item.name==='moving-average:grade').value='missing-zero';
 const replay=replayOpportunityFactor('technicalTiming',audit);
 assert.equal(replay.status,'invalid','zeroing a component without reconciling the fixed-denominator factor score must fail');
 assert.equal(replayOpportunityFactor('valuation',trace()).status,'unsupported');
});

