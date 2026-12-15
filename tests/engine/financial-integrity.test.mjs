import {canonicalRating} from '../../.test-build/canonical-rating.mjs';
import {peerObservation,peerContext,uniqueIssuerPeers} from '../../.test-build/opportunity-peers.mjs';
import {readSecArtifact,recordSecArtifact} from '../../.test-build/sec-artifact-cache.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {compatibleFinancialSources,alignSnapshotFinancials,commercialObservationKind,evidenceLeaves} from '../../.test-build/financial-integrity.mjs';
import {reportedBorrowings} from '../../.test-build/sec.mjs';
import {evaluateOpportunity} from '../../.test-build/opportunity-engine.mjs';
import {evaluateOpportunityDossier} from '../../.test-build/opportunity-dossier.mjs';
import {conflictAffectsKeys,modelFactorConflicts,proxyOpportunityEvidence} from '../../.test-build/opportunity-proxies.mjs';
import {OPPORTUNITY_SPEC} from '../../.test-build/opportunity-spec.mjs';
import {buildOpportunityThesis,hasReviewedEquityCapitalization,intrinsicValuationGrade} from '../../.test-build/opportunity-thesis.mjs';
import {parseFilingObservations,persistFilingDocument} from '../../.test-build/filing-observations.mjs';
import {env as runtimeEnv} from '../runtime/env.mjs';
import {derivedEvidence} from '../../.test-build/evidence.mjs';
import {reviewShareSplits} from '../../.test-build/research.mjs';
import {replayOpportunityFactor} from '../../research/opportunity-grade-replay.mjs';

const asOf='2026-10-03T12:00:00Z';
const source=(start='2026-01-01',end='2026-06-30')=>({source:'SEC fixture',url:'https://data.sec.gov/api/xbrl/companyfacts/CIK0000000001.json',periodStart:start,periodEnd:end,availableAt:'2026-08-01T00:00:00Z',retrievedAt:asOf,currency:'USD',rightsStatus:'redistribution-permitted',confidence:'high'});
const base=()=>{
 const raw={...source('2025-06-30','2026-06-30'),source:'SEC reported share ratio; corporate actions unverified'};
 const yahoo={...source(undefined,'2026-10-02'),source:'Yahoo Finance chart API · split-adjusted daily history and split events',url:'https://query1.finance.yahoo.com/v8/finance/chart/SYNTH?events=div%2Csplits',availableAt:'2026-10-02T21:00:00Z'};
 const snapshot={symbol:'SYNTH',name:'Fixture',asOf,securityType:'common',price:10,marketCap:1000,revenue:100,fcf:20,netIncome:15,cash:100,debt:30,splitAdjusted:false,shareCountRatio:1,dilution:0,provenance:{...Object.fromEntries(['revenue','fcf','netIncome'].map(k=>[k,source()]).concat(['cash','debt'].map(k=>[k,source(undefined)]))),shareCountRatio:raw,dilution:raw}};
 return reviewShareSplits(snapshot,[],'2025-06-01','2026-10-02',yahoo);
};
const factor=(s,id)=>evaluateOpportunity(s).factors.find(x=>x.id===id);

const valuationFixture=()=>{
 const s=base();s.cik=1;s.issuerCommonListingCount=1;s.marketCap=100;
 for(const key of ['price','marketCap'])s.provenance[key]={...source(),periodStart:undefined,periodEnd:'2026-10-02',availableAt:'2026-10-02T21:00:00Z'};
 s.equityCapitalizationReview={economicCommonClassCount:1,totalCommonShares:10,source:{source:'Reviewed SEC filing equity capitalization',url:'https://www.sec.gov/Archives/edgar/data/1/000000000126000001/report.htm',accession:'0000000001-26-000001',contentHash:'a'.repeat(64),tag:'One economic common class; 10 total shares',periodEnd:'2026-09-30',availableAt:'2026-10-02T00:00:00Z',retrievedAt:asOf,rightsStatus:'redistribution-permitted',confidence:'high'}};
 const annual=[2023,2024,2025].map(year=>{const start=`${year}-01-01`,end=`${year}-12-31`;return {start,end,metrics:Object.fromEntries(Object.entries({revenue:100+(year-2023)*20,netIncome:20,operatingCashFlow:30,capitalExpenditure:5,stockBasedCompensation:5}).map(([key,value])=>[key,{value,unit:'USD',source:source(start,end)}]))};});
 s.opportunityResearch={earnings:{annual,quarterly:[],conflicts:[]},financialStrength:{industryModel:'industrial-operating-company'}};return s;
};

test('a single listed symbol never proves one economic share class',()=>{
 const valid=valuationFixture();assert.equal(hasReviewedEquityCapitalization(valid),true);
 const missing=structuredClone(valid);delete missing.equityCapitalizationReview;
 assert.equal(hasReviewedEquityCapitalization(missing),false);
 assert.equal(buildOpportunityThesis(missing).valuation.status,'unavailable');
 for(const mutate of [
  s=>s.equityCapitalizationReview.economicCommonClassCount=2,
  s=>s.equityCapitalizationReview.totalCommonShares=9,
  s=>s.equityCapitalizationReview.source.url='https://data.sec.gov/api/xbrl/companyfacts/CIK0000000001.json',
  s=>s.equityCapitalizationReview.source.accession='0000000001-26-000002',
  s=>s.equityCapitalizationReview.source.contentHash=undefined,
  s=>s.equityCapitalizationReview.source.availableAt='2026-11-01T00:00:00Z',
  s=>s.provenance.marketCap.periodEnd='2026-10-01',
 ]){const s=valuationFixture();mutate(s);assert.equal(hasReviewedEquityCapitalization(s),false);assert.equal(buildOpportunityThesis(s).valuation.status,'unavailable');}
 assert.equal(buildOpportunityThesis(valid).valuation.status,'available');
});

test('intrinsic sensitivities use owner cash flow and a conservative earnings cross-check',()=>{
 const s=valuationFixture(),thesis=buildOpportunityThesis(s);
 assert.equal(thesis.valuation.status,'available');assert.equal(thesis.valuation.normalizedCashflow,20);
 assert(thesis.valuation.sources.some(source=>source.contentHash===s.equityCapitalizationReview.source.contentHash));
 assert.equal(thesis.valuation.scenarios.length,3);assert.equal(thesis.probability,null);assert.equal(thesis.sixMonthTarget,null);
 const [bear,base,bull]=thesis.valuation.scenarios;assert(bear.valuePerSecurity<=base.valuePerSecurity&&base.valuePerSecurity<=bull.valuePerSecurity);
 for(const item of thesis.valuation.scenarios){assert.equal(item.equityValue,Math.min(item.cashflowValue,item.earningsValue));assert.equal(item.upside,item.valuePerSecurity/s.price-1);assert.equal(item.discount,1-s.price/item.valuePerSecurity);}
 assert.notEqual(base.upside,base.discount);assert(intrinsicValuationGrade(thesis)>=0);
 const evaluation=evaluateOpportunity(s);assert.equal(evaluation.factors[0].calculation.rubricId,'valuation-model-v5-opportunity');assert(evaluation.factors[0].calculation.inputs.some(item=>item.name==='base:intrinsic estimate'));assert.equal(evaluation.thesis.action,'research-required');
 const proxy=proxyOpportunityEvidence(s).valuation;assert.equal(proxy.calculation.replayContext.schemaVersion,'opportunity-valuation-factor-replay-v1');assert.deepEqual(replayOpportunityFactor('valuation',{...proxy,featureValue:proxy.score/10}),{status:'verified',score:proxy.score,errors:[]},'structured replay must reproduce the unchanged production valuation score');
});

test('intrinsic valuation recognizes a break-even bear case without changing factor weights',()=>{
 const snapshot=valuationFixture(),thesis=buildOpportunityThesis(snapshot);
 assert.equal(thesis.valuation.status,'available');
 const grade=(bear,base)=>{
  const scenario=structuredClone(thesis);
  scenario.valuation.scenarios[0].upside=bear;
  scenario.valuation.scenarios[1].upside=base;
  return intrinsicValuationGrade(scenario);
 };
 assert.equal(grade(-.5,.5),2,'a 50% bear loss gets no protection credit');
 assert.equal(grade(-.25,.5),5,'partial bear protection gets partial credit');
 assert.equal(grade(0,0),0,'bear protection alone cannot make a zero-upside valuation');
 assert.equal(grade(0,.01),.12,'near-zero base upside only earns near-zero credit');
 assert.equal(grade(0,.25),3.5,'half the base-upside hurdle gives half the combined grade');
 assert.equal(grade(0,.5),8,'a break-even bear case clears the conservative required return');
 assert.equal(grade(.25,.5),8,'bear gains cannot exceed the fixed 60% component');
 assert.equal(grade(0,1),10,'full factor grade is attainable with sourced scenario economics');
 for(const bear of [-.5,-.25,0,.25]){
  const results=[0,.01,.25,.5,1].map(base=>grade(bear,base));
  assert(results.every((score,index)=>index===0||score>=results[index-1]),'more base upside cannot lower the grade');
 }
 for(const base of [0,.25,.5,1]){
  const results=[-.5,-.25,0,.25].map(bear=>grade(bear,base));
  assert(results.every((score,index)=>index===0||score>=results[index-1]),'better bear protection cannot lower the grade');
 }
 assert.equal(thesis.action,'candidate-review','the sourced fixture clears both intrinsic scenario thresholds');
 assert.equal(intrinsicValuationGrade(thesis),10);
 const evaluated=evaluateOpportunity(snapshot);
 assert.equal(evaluated.factors[0].calculation.inputs.find(input=>input.name==='intrinsic-value-sensitivity:grade').value,10);
 assert.equal(evaluated.thesis.action,'research-required','a strong valuation alone cannot bypass catalyst and financing review');
 assert.deepEqual(OPPORTUNITY_SPEC.factors.map(f=>f.weight),[25,20,15,12,10,10,5,3]);
});

test('intrinsic model withholds unsupported financial, class, currency, time and sector inputs',()=>{
 for(const mutate of [s=>s.issuerCommonListingCount=2,s=>s.securityType='warrant',s=>s.splitAdjusted=false,s=>s.opportunityResearch.financialStrength.industryModel=undefined,s=>delete s.opportunityResearch.earnings.annual[1].metrics.stockBasedCompensation,s=>s.opportunityResearch.earnings.annual[0].metrics.revenue.unit='EUR',s=>s.provenance.price.periodEnd='2026-09-01',s=>s.opportunityResearch.earnings.annual[0].metrics.operatingCashFlow.value=-5]){
  const s=valuationFixture();mutate(s);const thesis=buildOpportunityThesis(s);assert.equal(thesis.valuation.status,'unavailable');assert.equal(intrinsicValuationGrade(thesis),null);assert(thesis.valuation.gaps.length);
  assert(evaluateOpportunity(s).factors.every(f=>Number.isFinite(f.score)));
 }
 const malformed={...base(),opportunityResearch:{earnings:{annual:[{metrics:{}}]}}};assert.doesNotThrow(()=>evaluateOpportunity(malformed));
});

test('filing excerpts preserve financing and future-event facts without awarding impact points',async()=>{
 const body='<html><script>expects approval on December 1, 2026.</script><p>The company expects to launch its new product on December 15, 2026.</p><p>The credit agreement has a maturity on December 31, 2026.</p><p>The audit committee reported a material weakness in internal controls.</p></html>';
 const observations=parseFilingObservations(body,asOf);assert.equal(observations.length,3);assert(observations.some(item=>item.eventDate==='2026-12-15'));assert(observations.every(item=>item.reviewStatus==='unreviewed'&&item.scoreCredit===0));
 const input={cik:1,accession:'0000000001-26-000001',url:'https://www.sec.gov/Archives/edgar/data/1/filing.htm',filed:'2026-10-02',retrievedAt:asOf,asOf,body};
 const first=await persistFilingDocument(input),second=await persistFilingDocument(input);assert.deepEqual(first,second);assert.equal(first.contentHash.length,64);
 assert.equal((await runtimeEnv.DB.prepare('SELECT COUNT(*) AS n FROM filing_documents WHERE accession=?').bind(input.accession).first()).n,1);
 const revised=await persistFilingDocument({...input,body:body+'<p>New financing was announced.</p>'});assert.notEqual(first.contentHash,revised.contentHash);assert.equal((await runtimeEnv.DB.prepare('SELECT COUNT(*) AS n FROM filing_documents WHERE accession=?').bind(input.accession).first()).n,2);
});

test('derived provenance preserves dependencies and the most restrictive input rights',()=>{
 const result=derivedEvidence('Combined',[source(),{...source(),rightsStatus:'unknown'}],asOf,'ratio');assert.equal(result.rightsStatus,'unknown');assert.equal(result.dependencies.length,2);
 assert.equal(derivedEvidence('Combined',[source(),{...source(),rightsStatus:'restricted'}],asOf,'ratio').rightsStatus,'restricted');
});

test('financial comparisons reject mismatched duration, currency, scope and balance date',()=>{
 assert.equal(compatibleFinancialSources([source(),source()],'flow'),true);
 for(const bad of [{...source(),periodStart:'2026-04-01'},{...source(),periodEnd:'2026-03-31'},{...source(),currency:'EUR'},{...source(),scope:'segment'},{...source(),periodStart:undefined}])assert.equal(compatibleFinancialSources([source(),bad],'flow'),false);
 const cash={...source(),periodStart:undefined};assert.equal(compatibleFinancialSources([cash,cash],'balance'),true);
 assert.equal(compatibleFinancialSources([cash,{...cash,periodEnd:'2026-03-31'}],'balance'),false);
});

test('a profitable mismatched quarter cannot create a TTM margin or cash-conversion grade',()=>{
 const s=base();s.provenance.cash.periodStart=undefined;s.provenance.debt.periodStart=undefined;
 assert.ok(factor(s,'earningsQuality').score>0);
 const mismatched={...s,provenance:{...s.provenance,fcf:source('2026-04-01','2026-06-30'),netIncome:source('2026-04-01','2026-06-30')}};
 assert.equal(factor(mismatched,'earningsQuality').score,3,'only the independently comparable cash-conversion component remains');
 const badBalance={...s,provenance:{...s.provenance,debt:source(undefined,'2026-03-31')}};badBalance.provenance.debt.periodStart=undefined;
 assert.ok(factor(badBalance,'financialStrength').score<factor(s,'financialStrength').score);
});

test('contract liabilities are identified separately and cannot create positive catalyst points',()=>{
 const s={...base(),backlog:{amount:10000,expectedRecognitionBy:'2026-12-31'},provenance:{...base().provenance,backlog:{...source(undefined),tag:'ContractWithCustomerLiabilityCurrent'}}};
 assert.equal(commercialObservationKind(s),'contract-liability');assert.equal(factor(s,'catalysts').score,0);
 s.provenance.backlog.tag='RevenueRemainingPerformanceObligation';assert.equal(factor(s,'catalysts').score,0);assert.equal(factor(s,'catalysts').modelInputCoveragePct,30,'RPO is a discovery input, not a reviewed future catalyst');
 delete s.backlog.expectedRecognitionBy;assert.equal(factor(s,'catalysts').modelInputCoveragePct,0,'RPO without a conversion window is not a six-month discovery input');
});

test('unreviewed splits cannot earn alignment or dilution-protection points',()=>{
 const s=base();assert.ok(factor(s,'management').score>0);
 s.splitAdjusted=false;assert.equal(factor(s,'management').score,0);
});

test('malformed corporate-action dates cannot verify or alter a reported share ratio',()=>{
 const s=base();s.splitAdjusted=false;s.shareCountRatio=1.2;s.dilution=.2;
 const raw={...source('2025-06-30','2026-06-30'),source:'SEC reported share ratio; corporate actions unverified'};
 const yahoo={...source(undefined,'2026-10-02'),source:'Yahoo Finance chart API · split-adjusted daily history and split events',url:'https://query1.finance.yahoo.com/v8/finance/chart/SYNTH?events=div%2Csplits'};
 s.provenance.shareCountRatio=raw;s.provenance.dilution=raw;
 const invalidEvent=reviewShareSplits(s,[{date:'2026-02-30',factor:4}],'2025-06-01','2026-10-02',yahoo);
 assert.equal(invalidEvent.splitAdjusted,false);assert.equal(invalidEvent.shareCountRatio,1.2);
 const invalidCoverage=reviewShareSplits(s,[],'2025-02-30','2026-10-02',yahoo);
 assert.equal(invalidCoverage.splitAdjusted,false);assert.equal(invalidCoverage.shareCountRatio,1.2);
});

test('every security type retains eight bounded grades without inheriting common-share valuation',()=>{
 for(const securityType of ['common','adr','preferred','warrant','right','unit','fund','debt','unknown']){
  const result=evaluateOpportunity({...base(),securityType});assert.equal(result.state,'ranked');assert.equal(result.rankingEligible,true);
  assert.equal(result.factors.length,8);assert.ok(result.factors.every(f=>Number.isFinite(f.score)&&f.score>=0&&f.score<=10));
  assert.equal(result.score,Math.round(result.factors.reduce((sum,f)=>sum+Math.round(f.score*100)*f.weight,0)/10)/100);
  if(!['common','adr'].includes(securityType))assert.ok(result.factors.filter(f=>f.id!=='technicalTiming').every(f=>f.score===0));
 }
 assert.equal(OPPORTUNITY_SPEC.factors.reduce((sum,f)=>sum+f.weight,0),100);
});

const fact=(value,end='2026-06-30')=>({val:value,end,filed:'2026-08-01',form:'20-F',accn:'1-26-1'});
const concept=(value)=>({units:{USD:[fact(value)]}});
test('reported aggregate borrowing replaces rather than adds current and noncurrent components',()=>{
 const facts={'ifrs-full':{Borrowings:concept(100),BorrowingsCurrent:concept(20),BorrowingsNoncurrent:concept(80)}};
 assert.equal(reportedBorrowings(facts,asOf).val,100);assert.equal(reportedBorrowings(facts,asOf).components.length,1);
 facts['ifrs-full'].Borrowings=concept(0);assert.equal(reportedBorrowings(facts,asOf),null,'a total contradicting its parts needs reconciliation');
 facts['ifrs-full'].BorrowingsCurrent=concept(0);facts['ifrs-full'].BorrowingsNoncurrent=concept(0);
 assert.equal(reportedBorrowings(facts,asOf).val,0,'a consistent disclosed zero is preserved');
 facts['ifrs-full'].BorrowingsCurrent=concept(20);facts['ifrs-full'].BorrowingsNoncurrent=concept(80);
 delete facts['ifrs-full'].Borrowings;assert.equal(reportedBorrowings(facts,asOf).val,100);
 delete facts['ifrs-full'].BorrowingsNoncurrent;assert.equal(reportedBorrowings(facts,asOf),null,'missing noncurrent borrowing is not zero');
});

test('aligned newer quarters replace stale annual fields and preserve complete dependency lineage',()=>{
 const periods=[['2025-07-01','2025-09-30'],['2025-10-01','2025-12-31'],['2026-01-01','2026-03-31'],['2026-04-01','2026-06-30']];
 const s=base();s.revenue=999;s.provenance.revenue=source('2024-01-01','2024-12-31');
 s.opportunityResearch={earnings:{conflicts:[],annual:[],quarterly:periods.map(([start,end])=>({start,end,metrics:Object.fromEntries([['revenue',30],['netIncome',5],['operatingCashFlow',8],['capitalExpenditure',2]].map(([k,value])=>[k,{value,unit:'USD',source:source(start,end)}]))}))}};
 const aligned=alignSnapshotFinancials(s);assert.equal(aligned.revenue,120);assert.equal(aligned.netIncome,20);assert.equal(aligned.fcf,24);
 assert.equal(evidenceLeaves(aligned.provenance.revenue).length,4);assert.equal(evidenceLeaves(aligned.provenance.fcf).length,8);
 assert.deepEqual(alignSnapshotFinancials(aligned),aligned,'normalization is idempotent');assert.equal(s.revenue,999,'raw input is not mutated');
 s.opportunityResearch.earnings.quarterly[2].metrics.revenue.unit='EUR';assert.equal(alignSnapshotFinancials(s).revenue,999);
});

test('a short period mislabeled annual cannot replace compact annual financials',()=>{
 const s=base();s.revenue=999;s.provenance.revenue=source('2024-01-01','2024-12-31');
 const start='2026-01-01',end='2026-03-31';
 s.opportunityResearch={earnings:{conflicts:[],annual:[{start,end,metrics:{revenue:{value:20,unit:'USD',source:source(start,end)},netIncome:{value:2,unit:'USD',source:source(start,end)}}}],quarterly:[]}};
 const aligned=alignSnapshotFinancials(s);assert.equal(aligned.revenue,999);assert.equal(aligned.netIncome,15);
});

test('comparable peers require distinct issuers, fiscal windows and sufficient observations',()=>{
 const own=valuationFixture();own.cik=1;own.provenance.industryModel={...source(),tag:'SIC 3571: Computers'};own.opportunityResearch.earnings.annual[2].metrics.grossProfit={value:60,unit:'USD',source:source('2025-01-01','2025-12-31')};
 const observation=peerObservation(own);assert(observation);
 const peers=Array.from({length:6},(_,i)=>({...observation,symbol:'PEER'+i,cik:i+2,grossMargin:i*.1}));
 assert.equal(peerContext(own,peers.slice(0,4)).grade,null);assert(peerContext(own,peers).grade>0);
 assert.equal(uniqueIssuerPeers([...peers,peers[0]]).length,6);
 assert.equal(peerContext(own,peers.map(p=>({...p,end:'2024-12-31'}))).grade,null);
 assert.equal(peerContext(own,peers.map(p=>({...p,sic:9999}))).grade,null);
});

test('competitive-position proxy replays issuer margins, derived growth and canonical peer percentile',()=>{
 const own=valuationFixture();own.provenance.industryModel={...source(),tag:'SIC 3571: Computer equipment'};own.grossMargin=.6;own.provenance.grossMargin=source();own.operatingMarginTrend=.05;own.provenance.operatingMarginTrend=source();own.revenueGrowth=.2;own.provenance.revenueGrowth=source('2025-01-01','2025-12-31');
 for(const period of own.opportunityResearch.earnings.annual)period.metrics.grossProfit={value:period.metrics.revenue.value*.6,unit:'USD',source:period.metrics.revenue.source};
 const observation=peerObservation(own),candidates=Array.from({length:24},(_,i)=>{const peer=structuredClone(own),revenue=observation.revenue*(.3+i*.1),grossMargin=i/40,cik=i+2,url=`https://data.sec.gov/api/xbrl/companyfacts/CIK${String(cik).padStart(10,'0')}.json`;peer.symbol=`PEER${i}`;peer.cik=cik;peer.provenance.industryModel={...source(),url,tag:'SIC 3571: Computer equipment'};for(const period of peer.opportunityResearch.earnings.annual){const sourceMetric={...source(period.start,period.end),url};period.metrics.revenue={value:revenue,unit:'USD',source:sourceMetric};period.metrics.grossProfit={value:revenue*grossMargin,unit:'USD',source:sourceMetric};}return peerObservation(peer);});
 own.peerContext=peerContext(own,candidates);own.peerReplayCandidates=candidates;const model=proxyOpportunityEvidence(own).competitivePosition;
 assert.equal(model.calculation.replayContext.peerCandidateSet.candidates.length,24,'full pre-cap candidates must be retained in replay context');
 assert(model.sources.some(source=>source.url===candidates[23].sources[0].url),'non-selected candidates that affect selection are included in source-rights lineage');
 assert(model.calculation.inputs.some(item=>item.name.startsWith('peer:')&&item.name.endsWith(':gross-margin')));
 assert.deepEqual(replayOpportunityFactor('competitivePosition',{...model,featureValue:model.score/10}),{status:'verified',score:model.score,errors:[]});
 const tamper=mutate=>{const audit={...model,featureValue:model.score/10,calculation:structuredClone(model.calculation)};mutate(audit);assert.notEqual(replayOpportunityFactor('competitivePosition',audit).status,'verified');};
 const firstSelectedName=model.calculation.inputs.find(item=>item.name.startsWith('peer:')&&item.name.endsWith(':gross-margin')).name.split(':')[1];
 tamper(a=>{const index=a.calculation.replayContext.peerCandidateSet.candidates.findIndex(peer=>peer.symbol===firstSelectedName);a.calculation.replayContext.peerCandidateSet.candidates.splice(index,1);});
 tamper(a=>{a.calculation.replayContext.peerCandidateSet.candidates.find(peer=>peer.symbol===firstSelectedName).revenue*=1.5;});
 tamper(a=>{a.calculation.inputs.find(item=>item.name==='industry-peer-gross-margin:grade').value=0;});
 tamper(a=>{a.calculation.inputs.find(item=>item.name==='growth:revenueGrowth').value+=.1;});
 tamper(a=>{a.calculation.inputs.find(item=>item.name==='gross-margin:grossMargin').value+=.1;});
 tamper(a=>{a.score+=1;});
 const reordered=structuredClone(model);reordered.calculation.replayContext.peerCandidateSet.candidates.reverse();assert.deepEqual(replayOpportunityFactor('competitivePosition',{...reordered,featureValue:reordered.score/10}),{status:'verified',score:model.score,errors:[]},'selection must not depend on input row order');
 const peerEntries=model.calculation.inputs.map((item,index)=>item.name.startsWith('peer:')?index:-1).filter(index=>index>=0);assert(peerEntries.length>=2);const reorderedTrace=structuredClone(model);[reorderedTrace.calculation.inputs[peerEntries[0]],reorderedTrace.calculation.inputs[peerEntries[1]]]=[reorderedTrace.calculation.inputs[peerEntries[1]],reorderedTrace.calculation.inputs[peerEntries[0]]];assert.notEqual(replayOpportunityFactor('competitivePosition',{...reorderedTrace,featureValue:model.score/10}).status,'verified');
 const conflicting=structuredClone(own);conflicting.peerReplayCandidates=conflicting.peerReplayCandidates.slice(0,5);const alternate=structuredClone(conflicting.peerReplayCandidates[0]);alternate.symbol='ALT';alternate.replayContext.issuer.symbol='ALT';alternate.grossMargin=.99;alternate.replayContext.issuer.annual[0].metrics.grossProfit.value=alternate.revenue*.99;conflicting.peerReplayCandidates.push(alternate);conflicting.peerContext=peerContext(conflicting,conflicting.peerReplayCandidates);const conflictModel=proxyOpportunityEvidence(conflicting).competitivePosition;assert.equal(conflictModel.calculation.inputs.find(item=>item.name==='industry-peer-gross-margin:grade').value,'missing-zero');assert.deepEqual(replayOpportunityFactor('competitivePosition',{...conflictModel,featureValue:conflictModel.score/10}),{status:'verified',score:conflictModel.score,errors:[]});
 const incomplete={...own,peerReplayCandidates:undefined};const incompleteModel=proxyOpportunityEvidence(incomplete).competitivePosition;assert.equal(replayOpportunityFactor('competitivePosition',{...incompleteModel,featureValue:incompleteModel.score/10}).status,'unsupported','selected peer list alone cannot prove top-20 selection');
});
test('SEC artifacts survive module reload, validate hashes and identities, and expire without stale substitution',async()=>{
 const url='https://data.sec.gov/api/xbrl/companyfacts/CIK0000000007.json',now=Date.now(),payload={cik:7,facts:{'us-gaap':{}}};
 await recordSecArtifact(url,payload,undefined,now);
 const reloaded=await import('../../.test-build/sec-artifact-cache.mjs?restart');assert.deepEqual(await reloaded.readSecArtifact(url,now+1000),payload);
 assert.equal(await readSecArtifact(url,now+7*60*60_000),null);
 await assert.rejects(()=>recordSecArtifact(url,{cik:8}),/issuer mismatch/);
 await runtimeEnv.DB.prepare('UPDATE sec_artifact_cache SET content_hash=? WHERE url=?').bind('corrupt',url).run();assert.equal(await readSecArtifact(url,now+1000),null);
 await recordSecArtifact(url,null,'HTTP 403',now);
 const status=await runtimeEnv.DB.prepare('SELECT last_error,last_success_at FROM provider_acquisition_status WHERE url=?').bind(url).first();assert.equal(status.last_error,'HTTP 403');assert.equal(status.last_success_at,now);
});

test('intrinsic discounted currency estimates publish cents without fractional hash noise',()=>{
 const fixture=valuationFixture();fixture.opportunityResearch.earnings.annual.forEach((period,index)=>{period.metrics.operatingCashFlow.value=12345678901.23+index*111111;period.metrics.netIncome.value=9876543210.34;});
 const thesis=buildOpportunityThesis(fixture);assert.equal(thesis.valuation.status,'available');
 for(const scenario of thesis.valuation.scenarios)assert.equal(scenario.cashflowValue,Number(scenario.cashflowValue.toFixed(2)));
 assert.deepEqual(buildOpportunityThesis(structuredClone(fixture)),thesis);
});

test('browser uses canonical grades from newer rubric releases without recalculating compact cards',()=>{
 const snapshot=valuationFixture(),evaluation=evaluateOpportunity(snapshot),compact={symbol:snapshot.symbol,name:snapshot.name,asOf:snapshot.asOf,provenance:{}};
 const newer={...evaluation,hash:'future-release',evaluationHash:'future-release:stable'};
 assert.equal(canonicalRating(compact,newer),newer);
 for(const invalid of [{...newer,score:newer.score+1},{...newer,asOf:'2020-01-01'},{...newer,factors:newer.factors.slice(0,7)}])assert.throws(()=>canonicalRating(compact,invalid));
 assert.throws(()=>canonicalRating(compact,undefined));
});


test('quote changes rebuild all pricing ratios without requiring a financial dossier',()=>{
 const s=base();for(const key of ['cash','debt'])delete s.provenance[key].periodStart;for(const key of ['revenue','fcf'])s.provenance[key].periodStart='2025-07-01';
 s.provenance.marketCap={...source(undefined,'2026-10-02'),periodStart:undefined,availableAt:'2026-10-02T21:00:00Z'};
 s.ps=1;s.evSales=1;s.fcfYield=.9;
 const first=alignSnapshotFinancials(s);assert.equal(first.ps,10);assert.equal(first.evSales,9.3);assert.equal(first.fcfYield,.02);
 const next=alignSnapshotFinancials({...first,marketCap:2000});assert.equal(next.ps,20);assert.equal(next.evSales,19.3);assert.equal(next.fcfYield,.01);
 assert.deepEqual(alignSnapshotFinancials(next),next);assert.equal(next.provenance.fcfYield.dependencies[1].periodEnd,'2026-10-02');assert.equal(s.ps,1);
});

test('pricing ratios withhold incompatible currencies and invalid dependencies',()=>{
 const s=base();s.provenance.marketCap={...source(undefined,'2026-10-02'),periodStart:undefined,currency:'EUR'};
 s.ps=1;s.evSales=1;s.fcfYield=.9;
 const result=alignSnapshotFinancials(s);for(const key of ['ps','evSales','fcfYield']){assert.equal(result[key],null);assert.equal(result.provenance[key],undefined);}
 s.provenance.marketCap.currency='USD';for(const key of ['ps','evSales','fcfYield'])assert.equal(alignSnapshotFinancials(s)[key],null,'a partial-year flow cannot be treated as annual pricing');
 for(const key of ['revenue','fcf'])s.provenance[key].periodStart='2025-07-01';s.provenance.marketCap.retrievedAt='2026-10-04T12:00:00Z';assert.equal(alignSnapshotFinancials(s).ps,null);
});


test('stale technical assessments cannot suppress independently sourced current timing grades',()=>{
 const s=valuationFixture();s.ma30w=9;s.low52w=8;s.high52w=12;s.return12m=.2;for(const key of ['ma30w','low52w','high52w','return12m'])s.provenance[key]={...s.provenance.price,source:'Yahoo Finance chart API · split-adjusted daily history and split events'};
 const expected=evaluateOpportunity(s).factors.find(f=>f.id==='technicalTiming');assert(expected.score>0);
 const actual=evaluateOpportunityDossier(s,{asOf:s.asOf,technicalTimingScore:{asOf:'2026-09-30T12:00:00Z',score:9}}).factors.find(f=>f.id==='technicalTiming');assert.equal(actual.score,expected.score);assert.equal(actual.proxy,true);assert.equal(actual.complete,false);assert.deepEqual(actual.conflicts,[]);assert.match(actual.rationale,/timestamp does not match/);
 const conflict=evaluateOpportunityDossier({...s,sourceConflicts:['actual vendor-price contradiction']},{asOf:s.asOf,technicalTimingScore:{asOf:'2026-09-30T12:00:00Z',score:9}}).factors.find(f=>f.id==='technicalTiming');assert.equal(conflict.score,0);assert(conflict.conflicts.includes('actual vendor-price contradiction'));
});

test('typed source conflicts withhold only dependent model components while unknown conflicts fail closed',()=>{
 const s=base();
 for(const key of ['cash','debt'])delete s.provenance[key].periodStart;
 s.backlog={kind:'remaining-performance-obligation',amount:100,expectedRecognitionBy:'2026-12-31',currency:'USD'};
 s.provenance.backlog={...source(),periodStart:undefined};
 s.ma30w=9;s.low52w=8;s.high52w=12;s.return12m=.2;
 for(const key of ['price','ma30w','low52w','high52w','return12m'])s.provenance[key]={...source(),...(key==='price'?{}:{source:'Yahoo Finance chart API · split-adjusted daily history and split events'}),periodStart:undefined,periodEnd:'2026-10-02',availableAt:'2026-10-02T21:00:00Z'};
 const clean=proxyOpportunityEvidence(s);
 assert.equal(clean.catalysts.score,0);assert.equal(clean.catalysts.coveragePct,30);assert(clean.financialStrength.score>0);assert(clean.technicalTiming.score>0);
 const backlogConflict='backlog: 1 (frames) مقابل 2 (Company Facts) في 2026-06-30; same fiscal window/unit/scope; symmetric difference 50.000000% > 1%';
 const backlog={...s,sourceConflicts:[backlogConflict]};
 const scoped=proxyOpportunityEvidence(backlog);
 const backlogGrade=clean.catalysts.calculation.inputs.find(item=>item.name==='backlog:grade').value;
 assert.equal(scoped.catalysts.score,0);assert.equal(backlogGrade,0);assert.equal(scoped.catalysts.coveragePct,clean.catalysts.coveragePct-30,'only the backlog discovery component loses input coverage');
 assert.equal(scoped.catalysts.calculation.inputs.find(item=>item.name==='backlog:grade').value,'withheld-conflict');
 assert.equal(scoped.financialStrength.score,clean.financialStrength.score);
 assert.equal(scoped.technicalTiming.score,clean.technicalTiming.score);
 assert.deepEqual(modelFactorConflicts(backlog,'catalysts'),[backlogConflict]);
 assert.deepEqual(modelFactorConflicts(backlog,'technicalTiming'),[]);
 assert.equal(conflictAffectsKeys(backlog.sourceConflicts,['backlog']),true);
 assert.equal(conflictAffectsKeys(backlog.sourceConflicts,['cash','debt']),false);

 const debtConflict='debtTotal: 1 (frames) مقابل 2 (Company Facts) في 2026-06-30; same fiscal window/unit/scope; symmetric difference 50.000000% > 1%';
 const debt=proxyOpportunityEvidence({...s,sourceConflicts:[debtConflict]});
 assert.equal(debt.financialStrength.calculation.inputs.find(item=>item.name==='cash-debt:grade').value,'withheld-conflict');
 assert.equal(debt.financialStrength.calculation.inputs.find(item=>item.name==='fcf-margin:grade').value,clean.financialStrength.calculation.inputs.find(item=>item.name==='fcf-margin:grade').value);
 assert.equal(debt.technicalTiming.score,clean.technicalTiming.score);

 const unknown=proxyOpportunityEvidence({...s,sourceConflicts:['unstructured discrepancy']});
 assert(unknown.technicalTiming.score===0&&unknown.financialStrength.score===0);
 assert.equal(conflictAffectsKeys(['marketCap: unexplained mismatch'],['backlog']),true,'a recognizable field alone does not establish a trusted typed conflict');
});

test('scoped disagreement preserves independent final grades and intrinsic evidence while blocking a decision',()=>{
 const s=valuationFixture();s.ma30w=9;s.low52w=8;s.high52w=12;s.return12m=.2;
 for(const key of ['ma30w','low52w','high52w','return12m'])s.provenance[key]={...s.provenance.price};
 const clean=evaluateOpportunity(s);
 const conflict='backlog: 1 (frames) مقابل 2 (Company Facts) في 2026-06-30; same fiscal window/unit/scope; symmetric difference 50.000000% > 1%';
 const disagreed=evaluateOpportunity({...s,sourceConflicts:[conflict]});
 assert.equal(disagreed.factors.find(item=>item.id==='valuation').score,clean.factors.find(item=>item.id==='valuation').score);
 assert.equal(disagreed.factors.find(item=>item.id==='technicalTiming').score,clean.factors.find(item=>item.id==='technicalTiming').score);
 assert.equal(disagreed.thesis.valuation.status,'available');
 assert.equal(disagreed.sourceEligible,false);
 assert.equal(disagreed.checks.find(item=>item.id==='source-conflict').status,'UNKNOWN');
 assert.equal(disagreed.factors.length,8);
});
