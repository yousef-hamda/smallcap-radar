import type {Snapshot,Provenance} from './engine';
import {commonPerShareMetricsApplicable,compatibleFinancialSources,modelEvidenceAvailable} from './financial-integrity';
import {conflictAffectsKeys} from './opportunity-conflicts';
import {hasVerifiedShareRatio} from './research';
import {evidenceTimestamp,usableEvidence} from './evidence';

/** Base case: the long-run US equity return (about 10% a year) and the
 * long-run market earnings multiple (about 15). Bear and bull move both by a
 * fixed step. v3 used 14% and 12×, which put the median profitable company at
 * 29% of its price, so the grade could not separate companies. */
export const INTRINSIC_POLICY = Object.freeze({version:'normalized-owner-cashflow-v4-market-base',years:5,bearReturn:.13,baseReturn:.10,bullReturn:.08,terminalGrowth:.02,maxGrowth:.15,minGrowth:-.10,earningsMultiples:[10,15,20]});
export type IntrinsicPolicy={readonly version:string;readonly years:number;readonly bearReturn:number;readonly baseReturn:number;readonly bullReturn:number;readonly terminalGrowth:number;readonly maxGrowth:number;readonly minGrowth:number;readonly earningsMultiples:readonly number[]};
export type IntrinsicScenario={name:'bear'|'base'|'bull';requiredReturn:number;initialGrowth:number;terminalGrowth:number;cashflowValue:number;earningsValue:number;equityValue:number;valuePerSecurity:number;upside:number;discount:number};
export type OpportunityValuationReplayContext={schemaVersion:'opportunity-valuation-replay-v1';asOf:string;horizonMonths:number;cik:number|null;issuerCommonListingCount:number|null;securityType:string|null;listingStatus:string|null;industryModel:string|null;price:number|null;marketCap:number|null;revenue:number|null;netIncome:number|null;fcf:number|null;evSales:number|null;ps:number|null;fcfYield:number|null;splitAdjusted:boolean|null;shareCountRatio:number|null;dilution:number|null;adrRatio:Snapshot['adrRatio']|null;equityCapitalizationReview:Snapshot['equityCapitalizationReview']|null;provenance:Record<string,Provenance|null>;sourceConflicts:string[];earningsConflicts:string[];annualCandidates:NonNullable<Snapshot['opportunityResearch']>['earnings']['annual'];quarterlyCandidates:NonNullable<Snapshot['opportunityResearch']>['earnings']['quarterly']};
export type OpportunityThesis={modelVersion:string;horizonMonths:number;probability:null;calibrationStatus:'unvalidated';valuation:{status:'available'|'unavailable';method:string;normalizedCashflow:number|null;normalizedEarnings:number|null;scenarios:IntrinsicScenario[];sources:Provenance[];gaps:string[];/** Aligned SEC years or the current period show no positive owner earnings: a finding, not a data gap. */nonpositiveOwnerEarnings?:boolean;assumptions:IntrinsicPolicy;replayContext?:OpportunityValuationReplayContext};sixMonthTarget:null;catalysts:Array<{id:string;date:string;title:string;status:'unreviewed';source:string}>;funding:{cash:number|null;debt:number|null;cashCurrency:string|null;debtCurrency:string|null;cashRunwayMonths:number|null;dilution:number|null};invalidation:string[];action:'research-required'|'risk-review'|'candidate-review'};
const median=(values:number[])=>{const sorted=[...values].sort((a,b)=>a-b),i=Math.floor(sorted.length/2);return sorted.length%2?sorted[i]:(sorted[i-1]+sorted[i])/2;};
const finite=(value:unknown):value is number=>typeof value==='number'&&Number.isFinite(value);
const clamp=(value:number,low:number,high:number)=>Math.min(high,Math.max(low,value));

/** Share count that three statements of one SEC report agree on; see
 * proveEquityCapitalization in sec-opportunity.ts for the rule. */
export const PROVEN_CAPITALIZATION_SOURCE='SEC cover-page share count reconciled with statement share counts';

/** A one-symbol SEC/Nasdaq directory match does not establish one economic
 * common share class: unlisted voting classes can exist. An intrinsic equity
 * ratio needs a reviewed filing disclosure (or the proven cover-page count) and an independently observed
 * capitalization whose implied share count agrees with that disclosure. */
export function hasReviewedEquityCapitalization(snapshot:Snapshot):boolean {
 const review=snapshot.equityCapitalizationReview,source=review?.source;
 if(snapshot.issuerCommonListingCount!==1||!review||review.economicCommonClassCount!==1
  ||!finite(review.totalCommonShares)||review.totalCommonShares<=0
  ||!finite(snapshot.price)||snapshot.price<=0||!finite(snapshot.marketCap)||snapshot.marketCap<=0
  ||!source||!['Reviewed SEC filing equity capitalization',PROVEN_CAPITALIZATION_SOURCE].includes(source.source)
  ||!usableEvidence(source,snapshot.asOf)||!Number.isFinite(evidenceTimestamp(source.retrievedAt))
  ||evidenceTimestamp(source.retrievedAt)>evidenceTimestamp(snapshot.asOf)
  ||!source.accession||!/^\d{10}-\d{2}-\d{6}$/.test(source.accession)
  ||(source.source!==PROVEN_CAPITALIZATION_SOURCE&&!/^[a-f0-9]{64}$/.test(source.contentHash??''))
  ||!snapshot.provenance.price||!snapshot.provenance.marketCap
  ||snapshot.provenance.price.periodEnd!==snapshot.provenance.marketCap.periodEnd
  ||snapshot.provenance.price.currency!=='USD'||snapshot.provenance.marketCap.currency!=='USD'
  ||!usableEvidence(snapshot.provenance.price,snapshot.asOf)||!usableEvidence(snapshot.provenance.marketCap,snapshot.asOf)
  ||(evidenceTimestamp(snapshot.asOf)-evidenceTimestamp(source.periodEnd))/86_400_000>(source.source===PROVEN_CAPITALIZATION_SOURCE?200:400))return false;
 try {
  const url=new URL(source.url??'');
  if(source.source===PROVEN_CAPITALIZATION_SOURCE){if(url.href!==`https://data.sec.gov/api/xbrl/companyfacts/CIK${String(snapshot.cik).padStart(10,'0')}.json`)return false;}
  else{const match=url.pathname.match(/^\/Archives\/edgar\/data\/(\d+)\/(\d{18})\/.+/);
  // Exact canonical URL also rules out credentials, ports and URL suffixes in
  // a supplied provenance link.
  if(url.href!==`https://www.sec.gov${url.pathname}`
   ||!match||Number(match[1])!==snapshot.cik
   ||match[2]!==source.accession.replaceAll('-',''))return false;}
 }catch{return false;}
 const impliedShares=snapshot.marketCap/snapshot.price;
 return Math.abs(impliedShares/review.totalCommonShares-1)<=.02;
}

/** A model estimate with explicit policy assumptions. No analyst target, vendor
 * multiple or unsupported share count is described as an observed fair value. */
/** `policy` is fixed in production; other values are for sensitivity studies. */
export function buildOpportunityThesis(snapshot:Snapshot,horizonMonths=6,policy:IntrinsicPolicy=INTRINSIC_POLICY):OpportunityThesis {
 const gaps:string[]=[];
 const periods=[...(snapshot.opportunityResearch?.earnings?.annual??[])].filter(item=>item&&typeof item.start==='string'&&typeof item.end==='string'&&item.metrics).sort((a,b)=>a.end.localeCompare(b.end)).slice(-3);
 const required=['operatingCashFlow','capitalExpenditure','stockBasedCompensation','netIncome','revenue'] as const;
 const usable=(source:Provenance|undefined)=>!!source&&modelEvidenceAvailable(source,snapshot.asOf)&&source.currency==='USD';
 if(!commonPerShareMetricsApplicable(snapshot))gaps.push('Security payoff or ADR ratio is unverified.');
 if(!hasReviewedEquityCapitalization(snapshot))gaps.push('Economic common share classes and observed capitalization scope are not reconciled to a reviewed SEC filing.');
 if(snapshot.opportunityResearch?.financialStrength?.industryModel!=='industrial-operating-company')gaps.push('A specialized or unverified industry requires a suitable independent valuation model.');
 if(!finite(snapshot.price)||snapshot.price<=0||!finite(snapshot.marketCap)||snapshot.marketCap<=0||!usable(snapshot.provenance.price)||!usable(snapshot.provenance.marketCap))gaps.push('USD price and equity capitalization are unavailable.');
 if(['price','marketCap'].some(key=>!snapshot.provenance[key]||(Date.parse(snapshot.asOf)-Date.parse(snapshot.provenance[key].periodEnd))/864e5>7))gaps.push('Price or capitalization is older than seven calendar days.');
 if(!hasVerifiedShareRatio(snapshot))gaps.push('Corporate actions and dilution are not reconciled.');
 if(conflictAffectsKeys(snapshot.sourceConflicts,['price','marketCap','revenue','netIncome','ocf','capex','fcf','shares','priorShares','shareCountRatio'])
   ||snapshot.opportunityResearch?.earnings?.conflicts?.length)gaps.push('Valuation input source conflicts remain unresolved.');
 if(periods.length!==3||periods.some((period,index)=>{
  const duration=(Date.parse(period.end)-Date.parse(period.start))/864e5;
  return duration<300||duration>400||(index>0&&Math.abs(Date.parse(period.start)-Date.parse(periods[index-1].end)-864e5)>864e5)
   ||required.some(key=>{const item=period.metrics[key];return !item||!finite(item.value)||item.unit!=='USD'||!usable(item.source)||(item.source.scope??'consolidated')!=='consolidated'||item.source.periodStart!==period.start||item.source.periodEnd!==period.end;})
   ||!compatibleFinancialSources(required.map(key=>period.metrics[key]?.source),'flow');
 }))gaps.push('Three consecutive aligned USD annual revenue, income, OCF, capex and SBC periods are required.');
 if(periods.length&&(Date.parse(snapshot.asOf)-Date.parse(periods.at(-1)!.end))/864e5>400)gaps.push('The latest fiscal year is stale.');
 const valid=!gaps.length;
 const cashflows=valid?periods.map(period=>period.metrics.operatingCashFlow!.value-Math.abs(period.metrics.capitalExpenditure!.value)-Math.max(0,period.metrics.stockBasedCompensation!.value)):[];
 const incomes=valid?periods.map(period=>period.metrics.netIncome!.value):[];
 let normalizedCashflow=valid?median(cashflows):null,normalizedEarnings=valid?median(incomes):null;
 const currentSources:Provenance[]=[];
 // Historical median earnings are not a license to ignore a demonstrated
 // current collapse. Missing interim inputs do not invalidate annual evidence.
 const quarters=[...(snapshot.opportunityResearch?.earnings?.quarterly??[])].filter(item=>item?.metrics&&item.start&&item.end).sort((a,b)=>a.end.localeCompare(b.end)).slice(-4);
 const currentPeriodValid=valid&&quarters.length===4&&quarters.at(-1)!.end>periods.at(-1)!.end
  &&(Date.parse(snapshot.asOf)-Date.parse(quarters.at(-1)!.end))/864e5<=400
  &&(Date.parse(quarters.at(-1)!.end)-Date.parse(quarters[0].start))/864e5>=330
  &&(Date.parse(quarters.at(-1)!.end)-Date.parse(quarters[0].start))/864e5<=400
  &&quarters.every((quarter,index)=>{
   const days=(Date.parse(quarter.end)-Date.parse(quarter.start))/864e5;
   return days>=55&&days<=120&&(!index||Date.parse(quarter.start)-Date.parse(quarters[index-1].end)===864e5);
  });
 const currentMetricKeysValid=(keys:Array<'operatingCashFlow'|'capitalExpenditure'|'stockBasedCompensation'|'netIncome'>)=>currentPeriodValid&&quarters.every(quarter=>
  keys.every(key=>{const metric=quarter.metrics[key];return !!metric&&finite(metric.value)&&metric.unit==='USD'&&usable(metric.source)
   &&metric.source.periodStart===quarter.start&&metric.source.periodEnd===quarter.end&&(metric.source.scope??'consolidated')==='consolidated';})
  &&compatibleFinancialSources(keys.map(key=>quarter.metrics[key]!.source),'flow'));
 const ownerKeys=['operatingCashFlow','capitalExpenditure','stockBasedCompensation'] as const;
 if(currentMetricKeysValid([...ownerKeys])){
  const recentCashflow=quarters.reduce((sum,quarter)=>sum+quarter.metrics.operatingCashFlow!.value-Math.abs(quarter.metrics.capitalExpenditure!.value)-Math.max(0,quarter.metrics.stockBasedCompensation!.value),0);
  currentSources.push(...quarters.flatMap(quarter=>ownerKeys.map(key=>quarter.metrics[key]!.source)));
  normalizedCashflow=Math.min(normalizedCashflow!,recentCashflow);
  if(recentCashflow<=0)gaps.push('Current compatible TTM owner cash flow is nonpositive; historical profitable years cannot establish a current profitable-company valuation.');
 }
 if(currentMetricKeysValid(['netIncome'])){
  const recentEarnings=quarters.reduce((sum,quarter)=>sum+quarter.metrics.netIncome!.value,0);
  currentSources.push(...quarters.map(quarter=>quarter.metrics.netIncome!.source));
  normalizedEarnings=Math.min(normalizedEarnings!,recentEarnings);
  if(recentEarnings<=0)gaps.push('Current compatible TTM earnings are nonpositive; historical profitable years cannot establish a current profitable-company valuation.');
 }
 for(const key of ['netIncome','fcf'] as const){
  const source=snapshot.provenance[key],value=snapshot[key];
  const days=source?.periodStart?(Date.parse(source.periodEnd)-Date.parse(source.periodStart))/864e5:0;
  if(valid&&finite(value)&&usable(source)&&(source!.scope??'consolidated')==='consolidated'&&days>=330&&days<=380
   &&source!.periodEnd>periods.at(-1)!.end&&(Date.parse(snapshot.asOf)-Date.parse(source!.periodEnd))/864e5<=400){
   if(key==='netIncome'){normalizedEarnings=Math.min(normalizedEarnings!,value);currentSources.push(source!);}
   // Negative FCF establishes negative owner cash flow even without SBC;
   // positive FCF cannot substitute for a sourced owner-cash-flow calculation.
   if(value<=0){currentSources.push(source!);gaps.push(`Current compatible annual/TTM ${key} is nonpositive; the historical profitable-company valuation is withheld.`);}
  }
 }
 if(valid&&(normalizedCashflow!<=0||normalizedEarnings!<=0||cashflows.some(value=>value<=0)))gaps.push('Sustained positive owner cash flow and positive normalized earnings are not established; no profitable-company DCF is assigned.');
 const nonpositiveOwnerEarnings=valid&&gaps.length>0;
 const sources=valid?[snapshot.provenance.price,snapshot.provenance.marketCap,snapshot.equityCapitalizationReview!.source,...periods.flatMap(period=>required.map(key=>period.metrics[key]!.source)),...currentSources]:[];
 let scenarios:IntrinsicScenario[]=[];
 if(!gaps.length) {
  const revenues=periods.map(period=>period.metrics.revenue!.value);
  if(revenues.some(value=>value<=0))gaps.push('Positive comparable revenue is required for the growth sensitivity.');
  else {
   const observedGrowth=Math.sqrt(revenues[2]/revenues[0])-1;
   const growth=clamp(observedGrowth,policy.minGrowth,policy.maxGrowth);
   scenarios=(['bear','base','bull'] as const).map((name,index)=>{
    const requiredReturn=[policy.bearReturn,policy.baseReturn,policy.bullReturn][index];
    const initialGrowth=index===0?Math.min(0,growth):index===1?growth:clamp(growth+.05,policy.minGrowth,policy.maxGrowth);
    const terminalGrowth=Math.min(policy.terminalGrowth,initialGrowth);
    let cashflow=normalizedCashflow!,cashflowValue=0,discountFactor=1;
    for(let year=1;year<=policy.years;year++){
     const fadedGrowth=initialGrowth+(terminalGrowth-initialGrowth)*(year-1)/(policy.years-1);
     cashflow*=1+fadedGrowth;discountFactor*=1+requiredReturn;cashflowValue+=cashflow/discountFactor;
    }
    cashflowValue+=cashflow*(1+terminalGrowth)/(requiredReturn-terminalGrowth)/discountFactor;
    // Integer-year discounting uses repeated IEEE arithmetic instead of the
    // platform-dependent pow implementation; publish currency sensitivities
    // to cents so source hashes do not encode insignificant runtime precision.
    cashflowValue=Number(cashflowValue.toFixed(2));
    const earningsValue=normalizedEarnings!*policy.earningsMultiples[index];
    // Cash flows already include debt interest. Do not add cash/subtract debt
    // again, or assume unknown senior claims are zero. Use the lower cross-check.
    const equityValue=Math.max(0,Math.min(cashflowValue,earningsValue));
    const valuePerSecurity=snapshot.price!*equityValue/snapshot.marketCap!;
    return {name,requiredReturn,initialGrowth,terminalGrowth,cashflowValue,earningsValue,equityValue,valuePerSecurity,upside:valuePerSecurity/snapshot.price!-1,discount:1-snapshot.price!/valuePerSecurity};
   }).filter(item=>Object.values(item).every(value=>typeof value!=='number'||Number.isFinite(value)));
  }
 }
 const cash=finite(snapshot.cash)?snapshot.cash:null,debt=finite(snapshot.debt)?snapshot.debt:null;
 const fcf=finite(snapshot.fcf)&&snapshot.provenance.fcf?.currency==='USD'?snapshot.fcf:null;
 const flowSource=snapshot.provenance.fcf;
 const flowDays=flowSource?.periodStart?(Date.parse(flowSource.periodEnd)-Date.parse(flowSource.periodStart))/864e5:0;
 const fundingComparable=usable(snapshot.provenance.cash)&&usable(flowSource)&&flowDays>=330&&flowDays<=380&&snapshot.provenance.cash?.periodEnd===flowSource?.periodEnd;
 const runway=fundingComparable&&cash!==null&&cash>=0&&fcf!==null&&fcf<0?cash/(-fcf)*12:null;
 const base=scenarios.find(item=>item.name==='base'),bear=scenarios.find(item=>item.name==='bear');
 const risk=snapshot.deathSpiral==='severe'||(runway!==null&&runway<12);
 const catalysts=(snapshot.opportunityResearch?.secFilings?.form8KItemIndex?.items??[]).flatMap(filing=>(filing.observations??[]).filter(item=>!!item.eventDate).map(item=>({id:`${filing.accession}:${item.id}`,date:item.eventDate!,title:item.text,status:'unreviewed' as const,source:filing.url}))).slice(0,20);
 const replayKeys=['price','marketCap','revenue','netIncome','fcf','evSales','ps','fcfYield','shareCountRatio','dilution'] as const;
 const replayContext:OpportunityValuationReplayContext={schemaVersion:'opportunity-valuation-replay-v1',asOf:snapshot.asOf,horizonMonths,cik:snapshot.cik??null,issuerCommonListingCount:snapshot.issuerCommonListingCount??null,securityType:snapshot.securityType??null,listingStatus:snapshot.listingStatus??null,industryModel:snapshot.opportunityResearch?.financialStrength?.industryModel??null,price:snapshot.price??null,marketCap:snapshot.marketCap??null,revenue:snapshot.revenue??null,netIncome:snapshot.netIncome??null,fcf:snapshot.fcf??null,evSales:snapshot.evSales??null,ps:snapshot.ps??null,fcfYield:snapshot.fcfYield??null,splitAdjusted:snapshot.splitAdjusted??null,shareCountRatio:snapshot.shareCountRatio??null,dilution:snapshot.dilution??null,adrRatio:snapshot.adrRatio??null,equityCapitalizationReview:snapshot.equityCapitalizationReview??null,provenance:Object.fromEntries(replayKeys.map(key=>[key,snapshot.provenance[key]??null])),sourceConflicts:[...(snapshot.sourceConflicts??[])],earningsConflicts:[...(snapshot.opportunityResearch?.earnings?.conflicts??[])],annualCandidates:[...(snapshot.opportunityResearch?.earnings?.annual??[])],quarterlyCandidates:[...(snapshot.opportunityResearch?.earnings?.quarterly??[])]};
 return {modelVersion:policy.version,horizonMonths,probability:null,calibrationStatus:'unvalidated',valuation:{status:scenarios.length===3?'available':'unavailable',method:'Five-year normalized owner cash-flow sensitivity cross-checked against normalized earnings; equity-value ratios use observed capitalization, not claimed fully diluted shares.',normalizedCashflow,normalizedEarnings,scenarios,sources,gaps,...(nonpositiveOwnerEarnings?{nonpositiveOwnerEarnings}:{}),assumptions:policy,replayContext},sixMonthTarget:null,catalysts,funding:{cash,debt,cashCurrency:snapshot.provenance.cash?.currency??null,debtCurrency:snapshot.provenance.debt?.currency??null,cashRunwayMonths:runway,dilution:hasVerifiedShareRatio(snapshot)&&finite(snapshot.dilution)?snapshot.dilution:null},invalidation:['Verify senior claims, restricted cash, diluted capitalization and security terms before treating modeled equity value as investable.','Invalidate the thesis if filings contradict the normalized cash flow or financing cannot cover the research horizon.','Intrinsic scenarios are not six-month price targets; no probability is calibrated.'],action:risk?'risk-review':base&&bear&&base.upside>=.5&&bear.upside>=0?'candidate-review':'research-required'};
}

/** Modeled value ÷ price, base case 60% and bear case 40%. A base value equal to
 * the price grades 6.5 of the base part; half the price grades 3; a bear value
 * at the price gives full protection. The grade is continuous: v3 gave zero to
 * every company without modeled base-case upside. */
const BASE_VALUE_CURVE=[[.2,0],[.5,3],[1,6.5],[1.5,9],[2,10]] as const;
const BEAR_VALUE_CURVE=[[.25,0],[.5,3],[1,10]] as const;
const onCurve=(curve:readonly (readonly [number,number])[],value:number)=>{
 if(value<=curve[0][0])return curve[0][1];
 for(let index=1;index<curve.length;index++){const [x1,y1]=curve[index];if(value<=x1){const [x0,y0]=curve[index-1];return y0+(y1-y0)*(value-x0)/(x1-x0);}}
 return curve[curve.length-1][1];
};
export function intrinsicValuationGrade(thesis:OpportunityThesis) {
 if(thesis.valuation.status!=='available')return null;
 const bear=thesis.valuation.scenarios[0],base=thesis.valuation.scenarios[1];
 const grade=.6*onCurve(BASE_VALUE_CURVE,1+base.upside)+.4*onCurve(BEAR_VALUE_CURVE,1+bear.upside);
 return Number.isFinite(grade)?Math.round(grade*100)/100:null;
}
